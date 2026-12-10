/**
 * Sessions: the list (HS-00) and the lifecycle of a conversation (HS-01).
 *
 * - `sessions.list` holds `agent:<agentId>:main` (the default conversation, made in Hermes on its
 *   first send) and every Hermes session Hermes lists (up to 200, newest activity first, hidden,
 *   archived and delegate children left out), each under a stable key (core/sessionDirectory.ts).
 *   Each row also says which model and effort the session's runs use, and a session made with
 *   `sessions.create` says how its latest run ended (`status`, `endedAt`), which is how Nerve's
 *   server sees a Kanban or subagent run finish (server/routes/kanban.ts, server/lib/subagent-spawn.ts).
 * - `sessions.create` makes a Hermes session (POST /api/sessions) under the key Nerve chose (an
 *   `agent:<id>:subagent:<uuid>` for a Kanban run or a new chat) and maps the key to it before
 *   anything is sent to it. A key that already has a session is taken as it is (OpenClaw adopts it).
 * - `sessions.patch`: `label` is the Hermes title; `pinned`, `archived` and `unread` go to Hermes as
 *   they are; `model` and `thinkingLevel` are the sidecar's own, sent with every run. Anything else
 *   is refused by name: Hermes can carry nothing more (api_server.py:2643).
 * - `sessions.delete` deletes the Hermes session (and its compression lineage). The main
 *   conversation is never deleted, as OpenClaw refuses it.
 * - `sessions.reset` starts a new Hermes session under the same key. The old one is kept in Hermes
 *   and shows in the list under its own key. Nerve sees another `sessionId` in `chat.history` and
 *   drops what it holds (src/features/chat/operations/historyPaging.ts absorbTail); a cursor from
 *   before gets `windowReset`.
 * - `sessions.get` is `chat.history`'s entries, as OpenClaw answers it: `{messages}`.
 * - `sessions.send` is `chat.send` by session key, as OpenClaw's is.
 *
 * Per-session choices live in the state's `sessions` extension table (bounded; the oldest set is
 * dropped first). The model goes in every run body as separate `provider` and `model`, because
 * `/v1/runs` ignores a session's stored model lock (api_server_runs.py:843-846). The sidecar does
 * not write a Hermes model lock: see hermes/sessions.ts.
 *
 * Compaction needs no signal of its own here (docs/hs-01.md, "Compaction and rotation"): Hermes
 * rewrites the whole active transcript under new row ids when it compacts in place, so a tail read
 * shares no entry with what Nerve holds and Nerve replaces it, and a cursor from before gets
 * `windowReset` (core/historyReader.ts); a rotation changes the session id `chat.history` reports.
 */
import { randomUUID } from 'node:crypto';
import type { RunOptions } from '../core/runManager.js';
import { isSessionGone } from '../core/sessionDirectory.js';
import { HermesError } from '../hermes/http.js';
import type { HermesSessionPatch } from '../hermes/sessions.js';
import type { HermesSession } from '../hermes/types.js';
import { parseModelRef } from '../mapping/models.js';
import { ErrorCodes, invalidRequest, MethodError } from '../protocol/frames.js';
import { optionalBoolean, optionalInteger, optionalString } from '../protocol/params.js';
import type { ExtensionTable, SendRecord, SessionMapEntry, SidecarState } from '../state/store.js';
import { defineGroup, type Handler, type SidecarContext } from './context.js';

const DEFAULT_LIMIT = 200;

// ─── Effort ──────────────────────────────────────────────────────────────────

/**
 * The effort levels a session can ask for: Hermes' reasoning efforts (api_server.py:243
 * `_REASONING_EFFORTS`), with Nerve's `off` for Hermes' `none`. Nerve's `adaptive` has no Hermes
 * equivalent. Whether a model uses the effort is the provider's business, as on OpenClaw (Hermes
 * clamps an effort a model does not have, hermes_constants.py:1263-1266).
 */
export const EFFORT_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

const EFFORT_SET: ReadonlySet<string> = new Set(EFFORT_LEVELS);

export function parseEffort(value: unknown): EffortLevel | null {
  if (typeof value !== 'string') return null;
  const level = value.trim().toLowerCase();
  return EFFORT_SET.has(level) ? level as EffortLevel : null;
}

/**
 * The run body's `model_options` for an effort: `reasoning.enabled: false` turns reasoning off,
 * an effort Hermes knows is passed on (gateway/platforms/api_server_request_options.py:13-34; a
 * run's `model_options` reach the agent at api_server_runs.py:912 and api_server.py:2207, and the
 * session authority's admission carries them, gateway/session_api_turn.py:28-31).
 */
export function modelOptionsFor(level: EffortLevel): Record<string, unknown> {
  return level === 'off' ? { reasoning: { enabled: false } } : { reasoning: { enabled: true, effort: level } };
}

// ─── Per-session choices ─────────────────────────────────────────────────────

export interface SessionPrefs {
  /** The model the session's runs use, as Nerve names it: `<provider>/<model>`. */
  model?: string;
  thinkingLevel?: EffortLevel;
  /** The session that asked for this one (`sessions.create` parentSessionKey). */
  parentSessionKey?: string;
  /** Made with `sessions.create`: its row reports how its latest run ended. */
  created?: boolean;
  /** Nerve set the Hermes title (a label): a reset moves it to the new session. */
  titled?: boolean;
  /** Sends before this (ms) were to the conversation before a reset. */
  resetAt?: number;
  /** The error the latest failed run ended with (scrubbed, cut short). */
  failure?: { runId: string; error: string };
}

/** Sessions with choices kept; the oldest set is dropped past it. */
export const MAX_PREFS = 2_000;
const MAX_ERROR_CHARS = 500;
const KEY_RE = /^agent:[\x21-\x7e]{1,250}$/;

/** A table entry read back from the state file, or null when it is not one. */
export function parsePrefs(value: unknown): SessionPrefs | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const out: SessionPrefs = {};
  if (typeof v.model === 'string' && parseModelRef(v.model)) out.model = v.model;
  const effort = parseEffort(v.thinkingLevel);
  if (effort) out.thinkingLevel = effort;
  if (typeof v.parentSessionKey === 'string' && KEY_RE.test(v.parentSessionKey)) out.parentSessionKey = v.parentSessionKey;
  if (v.created === true) out.created = true;
  if (v.titled === true) out.titled = true;
  if (typeof v.resetAt === 'number' && Number.isFinite(v.resetAt) && v.resetAt > 0) out.resetAt = v.resetAt;
  const failure = v.failure as { runId?: unknown; error?: unknown } | null | undefined;
  if (failure && typeof failure.runId === 'string' && failure.runId.length <= 512 && typeof failure.error === 'string') {
    out.failure = { runId: failure.runId, error: failure.error.slice(0, MAX_ERROR_CHARS) };
  }
  return Object.keys(out).length > 0 ? out : null;
}

const tables = new WeakMap<SidecarState, ExtensionTable<SessionPrefs>>();

function prefsTable(ctx: SidecarContext): ExtensionTable<SessionPrefs> {
  let table = tables.get(ctx.state);
  if (!table) {
    table = ctx.state.extension<SessionPrefs>('sessions', { maxEntries: MAX_PREFS, parse: parsePrefs });
    tables.set(ctx.state, table);
  }
  return table;
}

function updatePrefs(ctx: SidecarContext, key: string, change: (prefs: SessionPrefs) => SessionPrefs): void {
  const table = prefsTable(ctx);
  const next = change({ ...table.get(key) });
  for (const name of Object.keys(next) as Array<keyof SessionPrefs>) if (next[name] === undefined) delete next[name];
  if (Object.keys(next).length === 0) table.delete(key);
  else table.set(key, next);
}

/** What a session's runs send besides the prompt: its model (split) and its effort. */
export function runOptionsFor(prefs: SessionPrefs | null): RunOptions | null {
  if (!prefs) return null;
  const ref = prefs.model ? parseModelRef(prefs.model) : null;
  if (!ref && !prefs.thinkingLevel) return null;
  return {
    ...(ref ? { model: ref.model, provider: ref.provider } : {}),
    ...(prefs.thinkingLevel ? { modelOptions: modelOptionsFor(prefs.thinkingLevel) } : {}),
  };
}

// ─── Rows ────────────────────────────────────────────────────────────────────

function ms(seconds: number | null | undefined): number | undefined {
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : undefined;
}

/** Hermes reports a model as `provider/model` or bare; Nerve wants the bare id and the provider. */
function splitModel(model: string | null | undefined): { model?: string; modelProvider?: string } {
  if (typeof model !== 'string' || !model) return {};
  const slash = model.indexOf('/');
  return slash > 0 ? { model: model.slice(slash + 1), modelProvider: model.slice(0, slash) } : { model };
}

const LOST_RUN = 'The sidecar lost contact with this run; the transcript holds what it wrote.';

/**
 * How a session's latest run ended, as OpenClaw's row says it (SessionRow `status`, `endedAt`,
 * `abortedLastRun`, `lastRunError`): what Nerve's Kanban and subagent pollers wait for. Nothing
 * while a run goes (the row says `running`), and nothing for a send from before a reset.
 */
export function runOutcome(send: SendRecord | null, prefs: SessionPrefs | null): Record<string, unknown> {
  if (!send || (prefs?.resetAt !== undefined && send.createdAt < prefs.resetAt)) return {};
  const ended = send.endedAt !== null ? { endedAt: send.endedAt } : {};
  switch (send.status) {
    case 'completed':
      return { status: 'done', ...ended };
    case 'cancelled':
      return { status: 'killed', abortedLastRun: true, ...ended };
    case 'interrupted':
      return { status: 'interrupted', ...ended };
    case 'failed':
    case 'lost': {
      const error = prefs?.failure?.runId === send.key ? prefs.failure.error : send.status === 'lost' ? LOST_RUN : undefined;
      return { status: 'failed', ...ended, ...(error ? { lastRunError: error, error } : {}) };
    }
    default:
      return {};
  }
}

interface RowFacts {
  prefs: SessionPrefs | null;
  /** The newest send of the session (only looked up for sessions made with sessions.create). */
  latest: SendRecord | null;
}

function row(ctx: SidecarContext, key: string, session: HermesSession | null, fallbackUpdatedAt: number, facts: RowFacts): Record<string, unknown> {
  const isMain = ctx.keys.isMain(key);
  const title = session?.title?.trim() || null;
  const updatedAt = ms(session?.last_active) ?? ms(session?.started_at) ?? fallbackUpdatedAt;
  const running = ctx.runs.isBusy(key);
  const input = session?.input_tokens ?? undefined;
  const output = session?.output_tokens ?? undefined;
  const { prefs } = facts;
  const chosen = prefs?.model ? parseModelRef(prefs.model) : null;
  return {
    key,
    sessionKey: key,
    agentId: ctx.agentId,
    kind: 'direct',
    label: isMain ? 'Hermes' : title ?? 'Hermes session',
    displayName: title ?? (isMain ? 'Hermes' : session?.preview?.slice(0, 80) || 'Hermes session'),
    updatedAt,
    lastActivityAt: updatedAt,
    ...(ms(session?.started_at) ? { startedAt: ms(session?.started_at) } : {}),
    ...(session ? { sessionId: session.id } : {}),
    // The model the next run uses: the one chosen in Nerve, else what Hermes recorded
    ...(chosen ? { model: chosen.model, modelProvider: chosen.provider } : splitModel(session?.model)),
    // Hermes' efforts for every model: it does not say which ones a model has. No default level
    // is known (Hermes reads it from its config per model), so Nerve shows its plain "Default".
    thinkingLevels: EFFORT_LEVELS.map((id) => ({ id, label: id })),
    thinkingOptions: [...EFFORT_LEVELS],
    ...(prefs?.thinkingLevel ? { thinkingLevel: prefs.thinkingLevel } : {}),
    ...(typeof input === 'number' ? { inputTokens: input } : {}),
    ...(typeof output === 'number' ? { outputTokens: output } : {}),
    ...(typeof input === 'number' && typeof output === 'number' ? { totalTokens: input + output } : {}),
    ...(session?.source ? { channel: session.source } : {}),
    ...(prefs?.parentSessionKey ? { parentSessionKey: prefs.parentSessionKey, spawnedBy: prefs.parentSessionKey } : {}),
    ...(prefs?.created ? { createdVia: prefs.parentSessionKey ? 'spawn' : 'operator' } : {}),
    hasActiveRun: running,
    ...(running ? { status: 'running' } : prefs?.created ? runOutcome(facts.latest, prefs) : {}),
    agentRuntime: { id: 'hermes', source: 'hermes-sidecar' },
    // The model is chosen per session (sessions.patch); the harness is always Hermes
    modelSelectionLocked: false,
    runtimeSelectionLocked: true,
  };
}

/** The newest send of each of these sessions, in one pass over the send map. */
function latestSends(state: SidecarState, keys: ReadonlySet<string>): Map<string, SendRecord> {
  const out = new Map<string, SendRecord>();
  if (keys.size === 0) return out;
  for (const send of state.allSends()) {
    if (!keys.has(send.sessionKey)) continue;
    const held = out.get(send.sessionKey);
    if (!held || send.createdAt > held.createdAt) out.set(send.sessionKey, send);
  }
  return out;
}

/** One session's row, for an answer that carries it (`entry`). */
function rowFor(ctx: SidecarContext, key: string, session: HermesSession | null): Record<string, unknown> {
  const prefs = prefsTable(ctx).get(key);
  const latest = prefs?.created ? latestSends(ctx.state, new Set([key])).get(key) ?? null : null;
  return row(ctx, key, session, Date.now(), { prefs, latest });
}

/** A Hermes session as the (briefly cached) list has it, for a row; null when the list cannot say. */
async function listedSession(ctx: SidecarContext, sessionId: string): Promise<HermesSession | null> {
  const sessions = await ctx.directory.listHermes().catch(() => [] as HermesSession[]);
  return sessions.find((s) => s.id === sessionId) ?? null;
}

const list: Handler = async (params, ctx) => {
  const ts = Date.now();
  const limit = optionalInteger(params, 'limit', { min: 1 }) ?? DEFAULT_LIMIT;
  const spawnedBy = optionalString(params, 'spawnedBy', { maxLength: 512 });
  const agentId = optionalString(params, 'agentId', { maxLength: 128 });
  const activeMinutes = optionalInteger(params, 'activeMinutes', { min: 1 });
  if (agentId && agentId !== ctx.agentId) return { ts, count: 0, sessions: [] };

  const prefs = prefsTable(ctx);
  const choices = new Map(prefs.entries());
  // There is no subagent tree in Hermes: a session's children are the ones made with it as parent
  if (spawnedBy && ![...choices.values()].some((p) => p.parentSessionKey === spawnedBy)) return { ts, count: 0, sessions: [] };
  const created = new Set([...choices].filter(([, p]) => p.created).map(([key]) => key));
  const latest = latestSends(ctx.state, created);
  const facts = (key: string): RowFacts => ({ prefs: choices.get(key) ?? null, latest: latest.get(key) ?? null });

  const hermesSessions = await ctx.directory.listHermes();
  const mainEntry = ctx.state.session(ctx.keys.mainKey);
  const mainSession = mainEntry?.sessionId
    ? hermesSessions.find((s) => s.id === mainEntry.sessionId || (s._lineage_root_id ?? s.id) === mainEntry.lineageRootId) ?? null
    : null;
  const rows = [row(ctx, ctx.keys.mainKey, mainSession, ctx.startedAt, facts(ctx.keys.mainKey))];
  for (const session of hermesSessions) {
    if (session === mainSession) continue;
    const key = ctx.directory.keyFor(session);
    if (key === ctx.keys.mainKey) continue;
    rows.push(row(ctx, key, session, ctx.startedAt, facts(key)));
  }
  const since = activeMinutes ? ts - activeMinutes * 60_000 : null;
  const sessions = rows
    .filter((r) => !spawnedBy || r.spawnedBy === spawnedBy)
    .filter((r) => since === null || (r.updatedAt as number) >= since || r.key === ctx.keys.mainKey)
    .slice(0, limit);
  return { ts, count: sessions.length, sessions };
};

// ─── Params ──────────────────────────────────────────────────────────────────

type Params = Readonly<Record<string, unknown>>;

/**
 * Refuse params a method cannot carry out on Hermes, by name. A null asks to clear a setting
 * Hermes never had, so it is let through.
 */
function refuseUnsupported(method: string, params: Params, allowed: ReadonlySet<string>): void {
  const extra = Object.keys(params).filter((name) => !allowed.has(name) && params[name] !== undefined && params[name] !== null);
  if (extra.length === 0) return;
  const names = extra.slice(0, 8).map((name) => name.slice(0, 64).replace(/[^\x20-\x7e]/g, '?')).sort();
  throw invalidRequest(`${method}: the Hermes sidecar cannot set ${names.join(', ')}${extra.length > 8 ? ', …' : ''}`);
}

function checkAgent(ctx: SidecarContext, params: Params): void {
  const agentId = optionalString(params, 'agentId', { maxLength: 128 });
  if (agentId && agentId !== ctx.agentId) throw invalidRequest(`unknown agent id: ${agentId.slice(0, 64)}`);
}

/** A session key of this agent, from a client. */
function ownedKey(ctx: SidecarContext, value: unknown, field = 'key'): string {
  const key = ctx.keys.check(value, field);
  if (!ctx.keys.owns(key)) throw invalidRequest(`session ${key.slice(0, 80)} does not belong to agent ${ctx.agentId}`);
  return key;
}

/** A label (the Hermes title): 1-512 characters as the schema says; Hermes keeps at most 100. */
function labelOf(params: Params, field: string): string | undefined {
  const value = optionalString(params, field, { maxLength: 512 });
  return value?.trim() ? value : undefined;
}

function modelOf(params: Params): string | null | undefined {
  const value = params.model;
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string' || !parseModelRef(value)) {
    throw invalidRequest('model must be a model reference, <provider>/<model>');
  }
  return value;
}

function effortOf(params: Params, field: string): EffortLevel | null | undefined {
  const value = params[field];
  if (value === undefined || value === '') return undefined;
  if (value === null) return null;
  const level = parseEffort(value);
  if (!level) {
    throw invalidRequest(`${field}: Hermes has no effort ${typeof value === 'string' ? `"${value.slice(0, 32)}"` : 'of that kind'}; it offers ${EFFORT_LEVELS.join(', ')}`);
  }
  return level;
}

// ─── Hermes answers ──────────────────────────────────────────────────────────

/** Hermes' own words for a refusal, without the sidecar's "Hermes <request> failed (<status>):" prefix. */
function hermesReason(err: HermesError): string {
  return err.message.replace(/^Hermes .*? failed \(\d{3}\): /, '');
}

/**
 * A Hermes refusal as the answer to the client: a title Hermes will not take (in use by another
 * session, or too long) is the client's to fix. Other errors are mapped as every method's are.
 */
function refusal(ctx: SidecarContext, err: unknown): unknown {
  if (err instanceof HermesError && err.kind === 'http' && err.code === 'invalid_title') {
    return invalidRequest(`Hermes refused the title: ${ctx.scrub(hermesReason(err))}`);
  }
  return err;
}

function notFound(key: string, entry: SessionMapEntry | null): MethodError {
  return new MethodError(ErrorCodes.NOT_FOUND, entry?.goneSessionId
    ? `this Hermes session was deleted: ${key.slice(0, 80)}`
    : `session not found: ${key.slice(0, 80)}`);
}

function changed(key: string): MethodError {
  return new MethodError(ErrorCodes.INVALID_REQUEST, `Session ${key.slice(0, 80)} changed. Refresh the session list.`, {
    details: { reason: 'session-changed' },
  });
}

// ─── One change at a time per session ────────────────────────────────────────

const queues = new WeakMap<SidecarContext, Map<string, Promise<void>>>();

/**
 * Run `work` after the create, patch, reset or delete already under way for the same key: a reset
 * and a delete, or two creates, never interleave. The map holds only keys with work pending.
 */
function exclusive<T>(ctx: SidecarContext, key: string, work: () => Promise<T>): Promise<T> {
  let pending = queues.get(ctx);
  if (!pending) {
    pending = new Map();
    queues.set(ctx, pending);
  }
  const map = pending;
  const before = map.get(key) ?? Promise.resolve();
  const run = before.then(work);
  const tail = run.then(() => {}, () => {});
  map.set(key, tail);
  void tail.then(() => {
    if (map.get(key) === tail) map.delete(key);
  });
  return run;
}

// ─── sessions.create ─────────────────────────────────────────────────────────

const CREATE_PARAMS: ReadonlySet<string> = new Set(['key', 'agentId', 'label', 'model', 'thinkingLevel', 'parentSessionKey']);

const create: Handler = async (params, ctx) => {
  refuseUnsupported('sessions.create', params, CREATE_PARAMS);
  checkAgent(ctx, params);
  const requested = params.key === undefined || params.key === null ? null : ownedKey(ctx, params.key);
  const label = labelOf(params, 'label');
  const model = modelOf(params) ?? undefined;
  const effort = effortOf(params, 'thinkingLevel') ?? undefined;
  const parent = params.parentSessionKey === undefined || params.parentSessionKey === null
    ? undefined
    : ownedKey(ctx, params.parentSessionKey, 'parentSessionKey');
  if (parent && requested && (parent === requested || ctx.keys.isMain(requested))) {
    throw invalidRequest('parentSessionKey cannot be the session itself or name a parent for the main conversation');
  }
  const choose = (prefs: SessionPrefs): SessionPrefs => ({
    ...prefs,
    ...(model ? { model } : {}),
    ...(effort ? { thinkingLevel: effort } : {}),
    ...(label ? { titled: true } : {}),
  });

  return exclusive(ctx, requested ?? `new:${randomUUID()}`, async () => {
    if (requested) {
      // A key that already has a Hermes session is taken as it is; its title and choices follow the params
      const entry = ctx.keys.isMain(requested)
        ? await ctx.directory.ensureForSend(requested)
        : await ctx.directory.resolve(requested);
      if (entry?.sessionId) {
        let session: HermesSession | null = null;
        if (label) {
          try {
            session = await ctx.hermes.sessions.patch(entry.sessionId, { title: label });
          } catch (err) {
            throw refusal(ctx, err);
          }
          ctx.directory.invalidate();
        }
        updatePrefs(ctx, requested, choose);
        session ??= await listedSession(ctx, entry.sessionId);
        return { ok: true, key: requested, sessionId: entry.sessionId, entry: rowFor(ctx, requested, session) };
      }
      // A direct key names a Hermes session: one that is gone stays gone (Hermes fences its id)
      if (entry?.goneSessionId || ctx.keys.isDirect(requested)) {
        throw invalidRequest(`${requested.slice(0, 80)} names a Hermes session that does not exist; use another key for a new conversation`);
      }
    }

    let session: HermesSession;
    try {
      session = await ctx.hermes.sessions.create({ title: label ?? null });
    } catch (err) {
      throw refusal(ctx, err);
    }
    let key: string;
    try {
      if (requested) {
        ctx.state.putSession({
          key: requested,
          sessionId: session.id,
          lineageRootId: session._lineage_root_id ?? session.id,
          hermesSessionKey: null,
          createdBySidecar: true,
          lastBoundRowId: 0,
          updatedAt: Date.now(),
          goneSessionId: null,
        });
        key = requested;
      } else {
        key = ctx.directory.keyFor(session);
      }
    } catch (err) {
      // The map is full: nobody could reach the new session, so it goes again
      await ctx.hermes.sessions.delete(session.id).catch(() => {});
      throw err;
    }
    // A new conversation: choices left by an earlier one under this key do not carry over
    prefsTable(ctx).delete(key);
    updatePrefs(ctx, key, (prefs) => choose({ ...prefs, created: true, ...(parent ? { parentSessionKey: parent } : {}) }));
    ctx.directory.invalidate();
    ctx.log.info('created Hermes session', { key, sessionId: session.id });
    return { ok: true, key, sessionId: session.id, entry: rowFor(ctx, key, session) };
  });
};

// ─── sessions.patch ──────────────────────────────────────────────────────────

const PATCH_PARAMS: ReadonlySet<string> = new Set([
  'key', 'agentId', 'expectedSessionId', 'label', 'model', 'thinkingLevel', 'pinned', 'archived', 'unread',
]);

const patch: Handler = async (params, ctx) => {
  refuseUnsupported('sessions.patch', params, PATCH_PARAMS);
  checkAgent(ctx, params);
  const key = ownedKey(ctx, params.key);
  const expected = optionalString(params, 'expectedSessionId', { maxLength: 512 });
  const fields: HermesSessionPatch = {};
  if (params.label === null) fields.title = null;
  else if (params.label !== undefined) {
    const label = labelOf(params, 'label');
    if (!label) throw invalidRequest('label must not be empty; send null to clear it');
    fields.title = label;
  }
  for (const flag of ['pinned', 'archived', 'unread'] as const) {
    const value = optionalBoolean(params, flag);
    if (value !== undefined) fields[flag] = value;
  }
  const model = modelOf(params);
  const effort = effortOf(params, 'thinkingLevel');
  const toHermes = Object.keys(fields).length > 0;

  return exclusive(ctx, key, async () => {
    let entry = await ctx.directory.resolve(key);
    if (!entry?.sessionId) {
      if (!ctx.keys.isMain(key)) throw notFound(key, entry);
      // The main conversation's choices hold before its first send; a title needs its session
      if (toHermes) entry = await ctx.directory.ensureForSend(key);
    }
    if (expected && entry?.sessionId !== expected) throw changed(key);
    let session: HermesSession | null = null;
    if (toHermes && entry?.sessionId) {
      try {
        session = await ctx.hermes.sessions.patch(entry.sessionId, fields);
      } catch (err) {
        if (isSessionGone(err)) {
          ctx.directory.forget(key, entry.sessionId);
          throw notFound(key, { ...entry, goneSessionId: entry.sessionId });
        }
        throw refusal(ctx, err);
      }
      ctx.directory.invalidate();
    }
    updatePrefs(ctx, key, (prefs) => ({
      ...prefs,
      ...(model !== undefined ? { model: model ?? undefined } : {}),
      ...(effort !== undefined ? { thinkingLevel: effort ?? undefined } : {}),
      ...(fields.title !== undefined ? { titled: fields.title !== null || undefined } : {}),
    }));
    if (!session && entry?.sessionId) session = await listedSession(ctx, entry.sessionId);
    const chosen = prefsTable(ctx).get(key)?.model;
    const ref = chosen ? parseModelRef(chosen) : null;
    return {
      ok: true,
      key,
      entry: rowFor(ctx, key, session),
      ...(ref ? { resolved: { modelProvider: ref.provider, model: ref.model } } : {}),
    };
  });
};

// ─── sessions.delete ─────────────────────────────────────────────────────────

const DELETE_PARAMS: ReadonlySet<string> = new Set(['key', 'agentId', 'deleteTranscript', 'expectedSessionId']);

const remove: Handler = async (params, ctx) => {
  refuseUnsupported('sessions.delete', params, DELETE_PARAMS);
  checkAgent(ctx, params);
  const key = ownedKey(ctx, params.key);
  const expected = optionalString(params, 'expectedSessionId', { maxLength: 512 });
  // Hermes has no delete that keeps the transcript (api_server_store.py:56 removes it)
  if (optionalBoolean(params, 'deleteTranscript') === false) {
    throw invalidRequest('Hermes deletes a session together with its transcript; deleteTranscript: false is not supported');
  }
  // OpenClaw's words (Nerve's src/features/sessions/sessionDeletion.ts keeps such a delete from starting)
  if (ctx.keys.isMain(key)) throw invalidRequest(`Cannot delete the main session (${key}).`);

  return exclusive(ctx, key, async () => {
    const entry = await ctx.directory.resolve(key);
    const none = { ok: true, key, deleted: false, archived: [] as string[] };
    if (!entry?.sessionId) {
      prefsTable(ctx).delete(key);
      if (entry) ctx.directory.forget(key);
      return none;
    }
    if (expected && entry.sessionId !== expected) throw changed(key);
    if (ctx.runs.isBusy(key)) {
      throw new MethodError(ErrorCodes.UNAVAILABLE, 'a run is going in this session; stop it, then delete the session', { retryable: true });
    }
    let deleted: boolean;
    try {
      deleted = await ctx.hermes.sessions.delete(entry.sessionId);
    } catch (err) {
      if (err instanceof HermesError && err.status === 404) {
        deleted = false;
      } else if (err instanceof HermesError && err.status === 409 && err.code === 'session_active_turn') {
        // A turn Hermes runs for its own apps holds the session (api_server.py:2697-2699)
        throw new MethodError(ErrorCodes.UNAVAILABLE, 'Hermes is running a turn in this session; try again when it has ended', { retryable: true });
      } else {
        throw err;
      }
    }
    ctx.directory.forget(key, entry.sessionId);
    prefsTable(ctx).delete(key);
    ctx.log.info('deleted Hermes session', { key, sessionId: entry.sessionId, deleted });
    return { ...none, deleted };
  });
};

// ─── sessions.reset ──────────────────────────────────────────────────────────

const RESET_PARAMS: ReadonlySet<string> = new Set(['key', 'agentId', 'reason', 'expectedSessionId']);

const reset: Handler = async (params, ctx) => {
  refuseUnsupported('sessions.reset', params, RESET_PARAMS);
  checkAgent(ctx, params);
  const key = ownedKey(ctx, params.key);
  const reason = optionalString(params, 'reason', { maxLength: 16 });
  if (reason !== undefined && reason !== 'new' && reason !== 'reset') throw invalidRequest('reason must be "new" or "reset"');
  const expected = optionalString(params, 'expectedSessionId', { maxLength: 512 });

  return exclusive(ctx, key, async () => {
    const entry = await ctx.directory.resolve(key);
    if (!entry?.sessionId && !ctx.keys.isMain(key)) throw notFound(key, entry);
    if (expected && entry?.sessionId !== expected) throw changed(key);
    // A run still going belongs to the conversation being left: stop it, and drop what is queued.
    // A stop Hermes did not take leaves that run in the old session; the reset goes on.
    if (ctx.runs.isBusy(key)) {
      await ctx.runs.abort({ sessionKey: key }).catch((err: unknown) => ctx.log.warn('reset: the run going could not be stopped', { key, error: err }));
    }

    const created = await ctx.hermes.sessions.create({});
    ctx.state.putSession({
      key,
      sessionId: created.id,
      lineageRootId: created._lineage_root_id ?? created.id,
      hermesSessionKey: null,
      createdBySidecar: true,
      lastBoundRowId: 0,
      updatedAt: Date.now(),
      goneSessionId: null,
    });
    ctx.directory.invalidate();
    const prefs = prefsTable(ctx).get(key);
    if (prefs?.created) updatePrefs(ctx, key, (p) => ({ ...p, resetAt: Date.now(), failure: undefined }));

    // A label Nerve gave the conversation stays with its key: Hermes holds a title on one session
    // only, so the old session lets it go first. A failure here loses the label, not the reset.
    let session: HermesSession = created;
    const old = entry?.sessionId ?? null;
    if (old && prefs?.titled) {
      try {
        const before = await ctx.hermes.sessions.get(old);
        const title = before.title?.trim();
        if (title) {
          await ctx.hermes.sessions.patch(old, { title: null });
          session = await ctx.hermes.sessions.patch(created.id, { title });
        }
      } catch (err) {
        ctx.log.warn('the reset session kept no title', { key, error: err });
      }
    }
    ctx.log.info('reset: new Hermes session', { key, from: old, to: created.id });
    // Every tab showing it reads history again, sees the new session id, and lets the old one go
    ctx.hub.broadcast('sessions.changed', { sessionKey: key, phase: 'message', reason: 'reset', ts: Date.now() });
    return { ok: true, key, sessionId: created.id, entry: rowFor(ctx, key, session) };
  });
};

// ─── sessions.get ────────────────────────────────────────────────────────────

const GET_PARAMS: ReadonlySet<string> = new Set(['key', 'sessionKey', 'agentId', 'limit', 'includeTools']);
/** OpenClaw reads 200 by default; chat.history reads 1000 at most. */
const GET_MAX_LIMIT = 1_000;
/** sessions.get reads rows whole, as OpenClaw's does, up to this many characters a field. */
const GET_MAX_CHARS = 100_000;
const GET_MAX_BYTES = 4 * 1024 * 1024;

/** The entries without tool calls and their results (`includeTools: false`). */
function withoutTools(messages: unknown[]): unknown[] {
  const out: unknown[] = [];
  for (const message of messages) {
    const m = message as { role?: unknown; content?: unknown };
    if (m.role === 'toolResult') continue;
    if (m.role === 'assistant' && Array.isArray(m.content)) {
      const content = m.content.filter((block) => (block as { type?: unknown } | null)?.type !== 'toolCall');
      if (content.length === 0) continue;
      out.push({ ...m, content });
      continue;
    }
    out.push(message);
  }
  return out;
}

const get: Handler = async (params, ctx) => {
  refuseUnsupported('sessions.get', params, GET_PARAMS);
  checkAgent(ctx, params);
  const key = ctx.keys.check(params.key ?? params.sessionKey, 'key');
  const limit = Math.min(optionalInteger(params, 'limit', { min: 1 }) ?? DEFAULT_LIMIT, GET_MAX_LIMIT);
  const includeTools = optionalBoolean(params, 'includeTools') ?? true;
  // The newest entries, read as chat.history reads them (an unknown session reads as empty)
  const answer = await ctx.invoke('chat.history', { sessionKey: key, limit, maxChars: GET_MAX_CHARS, maxBytes: GET_MAX_BYTES }) as { messages?: unknown };
  const messages = Array.isArray(answer?.messages) ? answer.messages : [];
  return { messages: includeTools ? messages : withoutTools(messages) };
};

// ─── sessions.send ───────────────────────────────────────────────────────────

const SEND_PARAMS: ReadonlySet<string> = new Set(['key', 'agentId', 'message', 'thinking', 'idempotencyKey', 'attachments']);

const send: Handler = async (params, ctx, call) => {
  refuseUnsupported('sessions.send', params, SEND_PARAMS);
  checkAgent(ctx, params);
  const key = ownedKey(ctx, params.key);
  if (typeof params.message !== 'string') throw invalidRequest('message must be a string');
  if (params.message.trim().length === 0) throw invalidRequest('message is required');
  if (params.attachments !== undefined && params.attachments !== null && !Array.isArray(params.attachments)) {
    throw invalidRequest('attachments must be a list');
  }
  if (Array.isArray(params.attachments) && params.attachments.length > 0) {
    throw invalidRequest('attachments are not supported by the Hermes sidecar yet; send the text without files');
  }
  // Hermes takes an effort per run, but the sidecar keeps it per session: this send's effort is
  // the session's from now on (Nerve sends one only with a new child session's first task)
  const effort = effortOf(params, 'thinking');
  const idempotencyKey = optionalString(params, 'idempotencyKey', { maxLength: 512 }) ?? randomUUID();
  if (!ctx.keys.isMain(key)) {
    // Only the main conversation gets a Hermes session made on send (core/sessionDirectory.ts)
    const entry = await ctx.directory.resolve(key);
    if (!entry?.sessionId) throw notFound(key, entry);
  }
  if (effort !== undefined) updatePrefs(ctx, key, (prefs) => ({ ...prefs, thinkingLevel: effort ?? undefined }));
  const { ack, begin } = await ctx.runs.send({ sessionKey: key, text: params.message, idempotencyKey });
  if (begin) call.afterResponse(begin);
  return ack;
};

// ─── The group ───────────────────────────────────────────────────────────────

export const group = defineGroup({
  name: 'sessions',
  handlers: {
    'sessions.list': list,
    'sessions.create': create,
    'sessions.patch': patch,
    'sessions.delete': remove,
    'sessions.reset': reset,
    'sessions.get': get,
    'sessions.send': send,
  },
  attach: (ctx) => {
    const table = prefsTable(ctx);
    // Every run carries its session's model and effort: /v1/runs routes on the run body only
    ctx.runs.setRunOptions((sessionKey) => runOptionsFor(table.get(sessionKey)));
    // The error a created session's run failed with, for its row (Nerve's Kanban card shows it)
    const off = ctx.runs.onEvent((run, event) => {
      if (event.event !== 'run.failed') return;
      const prefs = table.get(run.sessionKey);
      if (!prefs?.created || typeof event.error !== 'string' || !event.error.trim()) return;
      table.set(run.sessionKey, { ...prefs, failure: { runId: run.runId, error: ctx.scrub(event.error).slice(0, MAX_ERROR_CHARS) } });
    });
    return () => {
      off();
      ctx.runs.setRunOptions(() => null);
    };
  },
});
