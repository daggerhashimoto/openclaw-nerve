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
 * - `sessions.reset` starts a new Hermes session under the same key (main, or a key made with
 *   `sessions.create`). The old one is kept in Hermes and shows in the list under its own key. Nerve
 *   sees another `sessionId` in `chat.history` and drops what it holds
 *   (src/features/chat/operations/historyPaging.ts absorbTail); a cursor from before gets `windowReset`.
 * - How sends and these changes meet on one key is decided in one place: "Sends and lifecycle
 *   changes on one key" below.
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
import { TERMINAL_RUN_EVENTS, type HermesSession } from '../hermes/types.js';
import { parseModelRef } from '../mapping/models.js';
import { methodScope } from '../manifest.js';
import { ErrorCodes, invalidRequest, MethodError } from '../protocol/frames.js';
import { scopeAllows } from '../protocol/scopes.js';
import { optionalBoolean, optionalInteger, optionalString } from '../protocol/params.js';
import { SETTLED_SEND_STATUSES, type ExtensionTable, type SendRecord, type SessionMapEntry, type SidecarState } from '../state/store.js';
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
  /**
   * The conversation's boundary in the run manager's order of sends (`SendRecord.createdAt`): the
   * newest send reserved under this key when the conversation began (a create of the key, a
   * reset). Sends at or before it belong to an earlier conversation under the same key.
   */
  fence?: number;
  /** The error the latest failed run ended with (scrubbed, cut short). */
  failure?: { runId: string; error: string };
  /** Efforts given with single sends (`sessions.send` thinking), by run id, until each run ends. */
  efforts?: Array<[string, EffortLevel]>;
}

/** Sessions with choices kept; the oldest set is dropped past it. */
export const MAX_PREFS = 2_000;
/** Per-send efforts kept per session: more than a session's queue and the run going (runManager.ts maxQueuedPerSession). */
export const MAX_SEND_EFFORTS = 16;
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
  if (typeof v.fence === 'number' && Number.isFinite(v.fence) && v.fence > 0) out.fence = v.fence;
  const failure = v.failure as { runId?: unknown; error?: unknown } | null | undefined;
  if (failure && typeof failure.runId === 'string' && failure.runId.length <= 512 && typeof failure.error === 'string') {
    out.failure = { runId: failure.runId, error: failure.error.slice(0, MAX_ERROR_CHARS) };
  }
  if (Array.isArray(v.efforts)) {
    const efforts: Array<[string, EffortLevel]> = [];
    for (const item of v.efforts.slice(-MAX_SEND_EFFORTS)) {
      const level = Array.isArray(item) && typeof item[0] === 'string' && item[0].length <= 512 ? parseEffort(item[1]) : null;
      if (level) efforts.push([item[0] as string, level]);
    }
    if (efforts.length > 0) out.efforts = efforts;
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

/**
 * What a run sends besides the prompt: its session's model (split) and effort, or the effort given
 * with that one send.
 */
export function runOptionsFor(prefs: SessionPrefs | null, sendEffort?: EffortLevel): RunOptions | null {
  const ref = prefs?.model ? parseModelRef(prefs.model) : null;
  const effort = sendEffort ?? prefs?.thinkingLevel;
  if (!ref && !effort) return null;
  return {
    ...(ref ? { model: ref.model, provider: ref.provider } : {}),
    ...(effort ? { modelOptions: modelOptionsFor(effort) } : {}),
  };
}

/**
 * The send of a session being posted to Hermes now: the run manager writes a send as `posting`
 * before it asks for the run options and posts (core/runManager.ts `post`), and posts one send per
 * session at a time. Null when none is.
 */
function postingSend(state: SidecarState, sessionKey: string): SendRecord | null {
  let found: SendRecord | null = null;
  for (const send of state.sendsForSession(sessionKey)) {
    if (send.status === 'posting' && (!found || send.createdAt > found.createdAt)) found = send;
  }
  return found;
}

/** The newest send reserved under a key, in the run manager's order (`createdAt`); 0 for none. */
export function lastSendOrder(state: SidecarState, sessionKey: string): number {
  let newest = 0;
  for (const send of state.sendsForSession(sessionKey)) newest = Math.max(newest, send.createdAt);
  return newest;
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
 * while a run goes (the row says `running`), and nothing for a send of an earlier conversation
 * under the key (before a reset, or before the key was deleted and created again).
 */
export function runOutcome(send: SendRecord | null, prefs: SessionPrefs | null): Record<string, unknown> {
  if (!send || (prefs?.fence !== undefined && send.createdAt <= prefs.fence)) return {};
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
  // Names. The main conversation is named after the agent, as an OpenClaw main row is: it has a
  // `label` only when the operator gave it one, and Nerve otherwise names it from agents.list
  // (src/features/sessions/sessionKeys.ts getSessionDisplayLabel, src/contexts/SessionContext.tsx
  // identityName). A title Hermes made up for it (an auxiliary call names untitled sessions) is not
  // a label. Any other session is named by its Hermes title, else Nerve falls back to its preview.
  const label = isMain ? (prefs?.titled ? title : null) : title;
  // Nerve neither names nor shows a main row by `displayName` (it sorts and searches by it); an
  // untitled main keeps the chat core's 'Hermes' there (test/gateway/sessions.test.ts expects it)
  const displayName = title ?? (isMain ? 'Hermes' : session?.preview?.slice(0, 80) || null);
  return {
    key,
    sessionKey: key,
    agentId: ctx.agentId,
    kind: 'direct',
    ...(label ? { label } : {}),
    ...(displayName ? { displayName } : {}),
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
    // No `totalTokens`: Nerve reads it as how full the context is (src/App.tsx status bar, the
    // session list, the Desk), and Hermes' counts are totals over the whole session. Hermes reports
    // no context fill, so there is none to send.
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

  const hermesSessions = await ctx.directory.listHermes();
  // Read after the await, with the rows built in the same step: a run that ended while Hermes was
  // asked shows its outcome, not neither `running` nor an end
  const choices = new Map(prefsTable(ctx).entries());
  // There is no subagent tree in Hermes: a session's children are the ones made with it as parent
  if (spawnedBy && ![...choices.values()].some((p) => p.parentSessionKey === spawnedBy)) return { ts, count: 0, sessions: [] };
  const created = new Set([...choices].filter(([, p]) => p.created).map(([key]) => key));
  const latest = latestSends(ctx.state, created);
  const facts = (key: string): RowFacts => ({ prefs: choices.get(key) ?? null, latest: latest.get(key) ?? null });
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

// ─── Sends and lifecycle changes on one key ──────────────────────────────────
//
// The rules, all enforced here (docs/hs-01.md, "Sends and lifecycle changes"):
//
// - create, patch, reset, delete and sessions.send on one key run one at a time (`exclusive`):
//   a sessions.send that comes during a reset or a delete waits for it, then goes to what the key
//   names after it.
// - chat.send is the chat core's (methods/chat.ts) and does not wait. Its turn is the run manager's
//   from the moment it is taken (`ctx.runs.isBusy` is true from then: runManager.ts `send` claims
//   the session before its first await). So:
//   - reset (`resetFence`) stops what is going and queued when it starts, and moves the key to the
//     new Hermes session only at an instant when nothing is: a send taken while the reset is under
//     way keeps the conversation it was sent to, and the reset is refused, retryable, with the new
//     session removed again. No turn is ever posted to a session its key has left;
//   - delete is refused while a run goes or waits; a send taken during the delete fails NOT_FOUND
//     when Hermes has deleted the session first, and Hermes refuses the delete (409, answered
//     UNAVAILABLE) when the send's run got there first.
// - a send's outcome belongs to the conversation it was sent in: a create of a key and a reset
//   record the newest send reserved under it so far (`fence`), in the run manager's own order of
//   sends, and a row reports only sends after that.

const queues = new WeakMap<SidecarContext, Map<string, Promise<void>>>();
/** Contexts whose group was detached (shutdown): a reset waiting for a run to end stops waiting. */
const detached = new WeakSet<SidecarContext>();

/** Run `work` after the create, patch, reset, delete or sessions.send already under way for the same key. The map holds only keys with work pending. */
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

/** How long a reset waits for the run it stopped to end. */
export const RESET_SETTLE_MS = 15_000;
const RESET_POLL_MS = 25;

function sentDuringReset(): MethodError {
  return new MethodError(ErrorCodes.UNAVAILABLE, 'a message was sent while the conversation was being reset; it went to the conversation as it was. Reset again.', { retryable: true });
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

/**
 * The first half of a reset: stop the run going in the key and drop what is queued (each dropped
 * send ends with an `aborted` frame), then wait until the key is idle. Throws, retryable, when a
 * send is reserved under the key meanwhile (it stays in the conversation it was sent to) or the
 * run does not end in time.
 */
async function quiesce(ctx: SidecarContext, key: string, mark: number): Promise<void> {
  if (ctx.runs.isBusy(key)) {
    // A stop Hermes did not take shows below as a run that does not end
    await ctx.runs.abort({ sessionKey: key }).catch((err: unknown) => ctx.log.warn('reset: the run going could not be stopped', { key, error: err }));
  }
  const deadline = Date.now() + RESET_SETTLE_MS;
  while (ctx.runs.isBusy(key)) {
    if (lastSendOrder(ctx.state, key) > mark) throw sentDuringReset();
    if (detached.has(ctx)) throw new MethodError(ErrorCodes.UNAVAILABLE, 'the sidecar is shutting down', { retryable: true });
    if (Date.now() > deadline) {
      throw new MethodError(ErrorCodes.UNAVAILABLE, 'the run going in this conversation did not stop in time; reset again', { retryable: true });
    }
    await pause(RESET_POLL_MS);
  }
  // A send taken and finished between two looks: it went to the conversation as it was
  if (lastSendOrder(ctx.state, key) > mark) throw sentDuringReset();
}

/**
 * The second half of a reset, with no await in it: map the key to the new Hermes session, if
 * nothing was sent since `mark` and nothing is going. Throws, retryable, otherwise, and when the
 * session map would not keep the new mapping (state/store.ts `putSession` skips a direct key when
 * the map is full); the caller then removes the new session.
 */
function resetFence(ctx: SidecarContext, key: string, mark: number, created: HermesSession): void {
  if (ctx.runs.isBusy(key) || lastSendOrder(ctx.state, key) > mark) throw sentDuringReset();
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
  if (ctx.state.session(key)?.sessionId !== created.id) {
    throw new MethodError(ErrorCodes.UNAVAILABLE, 'the sidecar\'s session map is full; remove sessions you no longer need, then reset again', { retryable: true });
  }
  // Outcomes, queued efforts and errors of the conversation left behind do not carry over
  if (prefsTable(ctx).get(key)) {
    updatePrefs(ctx, key, (p) => ({ ...p, fence: lastSendOrder(ctx.state, key) || undefined, failure: undefined, efforts: undefined }));
  }
}

/** The scope a client needs to read a session's transcript (chat.history's, from the manifest). */
const READ_SCOPE = methodScope('chat.history') ?? 'operator.read';

/** A connection that may read sessions: the only ones this group sends an event to. */
function mayReadSessions(conn: { scopes: ReadonlySet<string> }): boolean {
  return scopeAllows(conn.scopes, READ_SCOPE);
}

/** Remove a Hermes session the sidecar made and will not use (a reset or create that was refused). */
async function discard(ctx: SidecarContext, sessionId: string): Promise<void> {
  await ctx.hermes.sessions.delete(sessionId).catch((err: unknown) => {
    ctx.log.warn('could not remove an unused Hermes session', { sessionId, error: err });
  });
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
      // A mapping the map would not keep leaves nobody able to reach the new session (state/store.ts putSession)
      if (requested && ctx.state.session(requested)?.sessionId !== session.id) {
        throw new MethodError(ErrorCodes.UNAVAILABLE, 'the sidecar\'s session map is full; remove sessions you no longer need', { retryable: true });
      }
    } catch (err) {
      // The map is full: nobody could reach the new session, so it goes again
      await discard(ctx, session.id);
      throw err;
    }
    // A new conversation: choices left by an earlier one under this key do not carry over, nor do
    // the outcomes of its sends (a key deleted and created again)
    prefsTable(ctx).delete(key);
    const fence = lastSendOrder(ctx.state, key);
    updatePrefs(ctx, key, (prefs) => choose({ ...prefs, created: true, ...(fence > 0 ? { fence } : {}), ...(parent ? { parentSessionKey: parent } : {}) }));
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
      // A session that is not there yet is not the one expected: nothing is made for a refused patch
      if (expected) throw changed(key);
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
          forgetIfStill(ctx, key, entry);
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
    forgetIfStill(ctx, key, entry);
    prefsTable(ctx).delete(key);
    ctx.log.info('deleted Hermes session', { key, sessionId: entry.sessionId, deleted });
    return { ...none, deleted };
  });
};

/**
 * Forget the mapping of a session Hermes no longer has, when the key still names it: its id, or a
 * later id of its compression lineage (a read noted a rotation meanwhile; Hermes deletes a lineage
 * whole, api_server_store.py:56).
 */
function forgetIfStill(ctx: SidecarContext, key: string, entry: SessionMapEntry): void {
  const now = ctx.state.session(key);
  if (!now?.sessionId) return;
  if (now.sessionId === entry.sessionId || (entry.lineageRootId !== null && now.lineageRootId === entry.lineageRootId)) ctx.directory.forget(key);
}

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
    // A key that names its Hermes session (a direct key, a card's key rule) names that one session
    // only: the directory finds it again by its id (core/sessionDirectory.ts resolve, keyFor), so it
    // cannot move to another. Only main and conversations made here start over under their key.
    if (!ctx.keys.isMain(key) && (ctx.keys.isDirect(key) || entry?.createdBySidecar !== true)) {
      throw invalidRequest(`${key.slice(0, 80)} names one Hermes session and cannot start over under the same key; start a new chat instead`);
    }
    // What is going and queued belongs to the conversation being left: stopped and dropped
    const mark = lastSendOrder(ctx.state, key);
    await quiesce(ctx, key, mark);

    const created = await ctx.hermes.sessions.create({});
    try {
      resetFence(ctx, key, mark, created);
    } catch (err) {
      await discard(ctx, created.id);
      throw err;
    }
    ctx.directory.invalidate();
    const prefs = prefsTable(ctx).get(key);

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
    // Every tab showing it reads history again, sees the new session id, and lets the old one go.
    // Only to connections that may read a session: the event names the conversation
    ctx.hub.broadcast('sessions.changed', { sessionKey: key, phase: 'message', reason: 'reset', ts: Date.now() }, mayReadSessions);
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

/** Whether a send under this idempotency key starts a run rather than answering as a duplicate (runManager.ts `send`). */
function startsRun(state: SidecarState, idempotencyKey: string): boolean {
  const existing = state.send(idempotencyKey);
  return !existing || (existing.status === 'lost' && existing.hermesRunId === null && existing.pendingText !== null);
}

function waiting(state: SidecarState, runId: string): boolean {
  const send = state.send(runId);
  return send !== null && !SETTLED_SEND_STATUSES.has(send.status);
}

/** Keep the effort given with one send for its run; entries of sends that ended are dropped on the way. */
function setSendEffort(ctx: SidecarContext, key: string, runId: string, level: EffortLevel): void {
  updatePrefs(ctx, key, (p) => {
    const kept = (p.efforts ?? []).filter(([id]) => id !== runId && waiting(ctx.state, id));
    return { ...p, efforts: [...kept, [runId, level] as [string, EffortLevel]].slice(-MAX_SEND_EFFORTS) };
  });
}

function dropSendEffort(ctx: SidecarContext, key: string, runId: string): void {
  const prefs = prefsTable(ctx).get(key);
  if (!prefs?.efforts?.some(([id]) => id === runId)) return;
  updatePrefs(ctx, key, (p) => {
    const kept = (p.efforts ?? []).filter(([id]) => id !== runId);
    return { ...p, efforts: kept.length > 0 ? kept : undefined };
  });
}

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
  // The effort goes with this send's run (queued or not), and is the session's from then on, once
  // the send was taken as a new one (Nerve sends one only with a new child session's first task)
  const effort = effortOf(params, 'thinking') ?? undefined;
  const idempotencyKey = optionalString(params, 'idempotencyKey', { maxLength: 512 }) ?? randomUUID();
  const text = params.message;
  // After a reset or delete of the key already under way, never in the middle of one
  return exclusive(ctx, key, async () => {
    if (!ctx.keys.isMain(key)) {
      // Only the main conversation gets a Hermes session made on send (core/sessionDirectory.ts)
      const entry = await ctx.directory.resolve(key);
      if (!entry?.sessionId) throw notFound(key, entry);
    }
    // Known before the run manager posts (it may post before it answers): a duplicate or a refused
    // send leaves the session's choices as they were
    const own = effort !== undefined && startsRun(ctx.state, idempotencyKey);
    if (own) setSendEffort(ctx, key, idempotencyKey, effort);
    let taken: Awaited<ReturnType<SidecarContext['runs']['send']>>;
    try {
      taken = await ctx.runs.send({ sessionKey: key, text, idempotencyKey });
    } catch (err) {
      if (own) dropSendEffort(ctx, key, idempotencyKey);
      throw err;
    }
    if (own) {
      if (taken.ack.status === 'started') updatePrefs(ctx, key, (prefs) => ({ ...prefs, thinkingLevel: effort }));
      else dropSendEffort(ctx, key, idempotencyKey);
    }
    if (taken.begin) call.afterResponse(taken.begin);
    return taken.ack;
  });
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
    // Every run carries its session's model and effort, or the effort given with its own send:
    // /v1/runs routes on the run body only
    ctx.runs.setRunOptions((sessionKey) => {
      const prefs = table.get(sessionKey);
      const posting = prefs?.efforts ? postingSend(ctx.state, sessionKey) : null;
      const own = posting ? prefs?.efforts?.find(([id]) => id === posting.key)?.[1] : undefined;
      return runOptionsFor(prefs, own);
    });
    const off = ctx.runs.onEvent((run, event) => {
      // Exactly one end per run, also when it was learned by polling (runManager.ts RunEventListener)
      if (!TERMINAL_RUN_EVENTS.has(event.event)) return;
      const prefs = table.get(run.sessionKey);
      if (!prefs) return;
      let next: SessionPrefs = prefs;
      if (prefs.efforts?.some(([id]) => id === run.runId)) {
        const kept = prefs.efforts.filter(([id]) => id !== run.runId);
        next = { ...next, efforts: kept.length > 0 ? kept : undefined };
      }
      // The error a created session's run failed with, for its row (Nerve's Kanban card shows it)
      if (event.event === 'run.failed' && prefs.created && typeof event.error === 'string' && event.error.trim()) {
        next = { ...next, failure: { runId: run.runId, error: ctx.scrub(event.error).slice(0, MAX_ERROR_CHARS) } };
      }
      if (next !== prefs) updatePrefs(ctx, run.sessionKey, () => next);
    });
    return () => {
      detached.add(ctx);
      off();
      ctx.runs.setRunOptions(() => null);
    };
  },
});
