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
 * Compaction needs no signal of its own here (docs/sessions.md, "Compaction and rotation"): Hermes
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

// ─── What the sidecar keeps per session ──────────────────────────────────────
//
// Four tables in the state file, each bounded, kept apart so that losing one kind never costs
// another:
// - `sessions`: the choices (model, effort). Optional: past MAX_PREFS the session whose choices
//   changed longest ago loses them and runs on Hermes' defaults again.
// - `sessions-life`: what identifies and reports on a conversation made here (made by
//   sessions.create, its parent, the boundary of its current conversation, the error its latest
//   run failed with, the label the operator gave it). Never dropped silently: an entry whose
//   conversation is gone is pruned to make room (`roomForLife`, `reclaimLife`), and a create that
//   would still not fit is refused.
// - `sessions-efforts`: the effort given with one send, by run id, until that run ends. Written
//   before the run manager takes the send, so it is on disk with it; never into a full table, and
//   taken out again for a duplicate or a refused send.

/** A session's choices. */
export interface SessionChoices {
  /** The model the session's runs use, as Nerve names it: `<provider>/<model>`. */
  model?: string;
  thinkingLevel?: EffortLevel;
}

/** What identifies and reports on a conversation (see above). */
export interface SessionLife {
  /** Made with `sessions.create`: its row reports how its latest run ended. */
  created?: boolean;
  /** The session that asked for this one (`sessions.create` parentSessionKey). */
  parentSessionKey?: string;
  /**
   * The conversation's boundary in the run manager's order of sends (`SendRecord.createdAt`): the
   * newest send reserved under this key when the conversation began (a create of the key, a
   * reset). Sends at or before it belong to an earlier conversation under the same key.
   */
  fence?: number;
  /**
   * How the conversation's latest run ended, kept here as well as on the send: the send map prunes
   * settled sends (state/store.ts pruneSends), and Nerve's pollers wait for this on the row.
   */
  outcome?: RunEnd;
  /** The label the operator gave the conversation (its Hermes title, kept here so a reset can move it). */
  label?: string;
  /** The Hermes session that holds the label as its title (a reset that could not move it leaves it there). */
  labelOn?: string;
}

/** How a run ended, as a row reports it (see `runOutcome`). */
export interface RunEnd {
  runId: string;
  /** The send's place in the run manager's order of sends (`SendRecord.createdAt`). */
  at: number;
  status: 'done' | 'failed' | 'killed' | 'interrupted';
  endedAt: number;
  /** For a failed run: the error it ended with (scrubbed, cut short). */
  error?: string;
}

const END_STATUSES: ReadonlySet<string> = new Set(['done', 'failed', 'killed', 'interrupted']);

/** A run's end event as a row's status (OpenClaw's words: SessionRow `status`). */
const END_STATUS: Readonly<Record<string, RunEnd['status']>> = {
  'run.completed': 'done',
  'run.failed': 'failed',
  'run.cancelled': 'killed',
  'run.interrupted': 'interrupted',
};

/** Sessions with choices kept; the oldest set is dropped past it. */
export const MAX_PREFS = 2_000;
/** Conversations made here that are tracked; more than the session map holds (state/store.ts DEFAULT_LIMITS). */
export const MAX_LIFE = 4_000;
/** Kept free in the life table for the main conversation and entries being updated. */
const LIFE_HEADROOM = 16;
/** Efforts of single sends kept until their runs end. */
export const MAX_SEND_EFFORTS = 512;
const MAX_ERROR_CHARS = 500;
const MAX_LABEL_CHARS = 512;
const KEY_RE = /^agent:[\x21-\x7e]{1,250}$/;

/** A choices entry read back from the state file, or null when it is not one. */
export function parseChoices(value: unknown): SessionChoices | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const out: SessionChoices = {};
  if (typeof v.model === 'string' && parseModelRef(v.model)) out.model = v.model;
  const effort = parseEffort(v.thinkingLevel);
  if (effort) out.thinkingLevel = effort;
  return Object.keys(out).length > 0 ? out : null;
}

/** A life entry read back from the state file, or null when it is not one. */
export function parseLife(value: unknown): SessionLife | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const out: SessionLife = {};
  if (v.created === true) out.created = true;
  if (typeof v.parentSessionKey === 'string' && KEY_RE.test(v.parentSessionKey)) out.parentSessionKey = v.parentSessionKey;
  if (typeof v.fence === 'number' && Number.isFinite(v.fence) && v.fence > 0) out.fence = v.fence;
  const end = v.outcome as Record<string, unknown> | null | undefined;
  if (end && typeof end.runId === 'string' && end.runId.length <= 512 && typeof end.at === 'number' && Number.isFinite(end.at)
    && typeof end.status === 'string' && END_STATUSES.has(end.status) && typeof end.endedAt === 'number' && Number.isFinite(end.endedAt)) {
    out.outcome = {
      runId: end.runId, at: end.at, status: end.status as RunEnd['status'], endedAt: end.endedAt,
      ...(typeof end.error === 'string' ? { error: end.error.slice(0, MAX_ERROR_CHARS) } : {}),
    };
  }
  if (typeof v.label === 'string' && v.label.trim() && v.label.length <= MAX_LABEL_CHARS) out.label = v.label;
  if (typeof v.labelOn === 'string' && v.labelOn.length > 0 && v.labelOn.length <= 512) out.labelOn = v.labelOn;
  return Object.keys(out).length > 0 ? out : null;
}

/** A per-send effort entry read back from the state file. */
export function parseSendEffort(value: unknown): { key: string; level: EffortLevel } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const level = parseEffort(v.level);
  return typeof v.key === 'string' && KEY_RE.test(v.key) && level ? { key: v.key, level } : null;
}

interface Tables {
  choices: ExtensionTable<SessionChoices>;
  life: ExtensionTable<SessionLife>;
  efforts: ExtensionTable<{ key: string; level: EffortLevel }>;
}

const tableSets = new WeakMap<SidecarState, Tables>();

function tables(ctx: SidecarContext): Tables {
  let found = tableSets.get(ctx.state);
  if (!found) {
    found = {
      choices: ctx.state.extension<SessionChoices>('sessions', { maxEntries: MAX_PREFS, parse: parseChoices }),
      life: ctx.state.extension<SessionLife>('sessions-life', { maxEntries: MAX_LIFE, parse: parseLife }),
      efforts: ctx.state.extension<{ key: string; level: EffortLevel }>('sessions-efforts', { maxEntries: MAX_SEND_EFFORTS, parse: parseSendEffort }),
    };
    tableSets.set(ctx.state, found);
  }
  return found;
}

/** Change one entry of a table; an entry left empty is removed. */
function update<T extends object>(table: ExtensionTable<T>, key: string, change: (value: T) => T): void {
  const next = change({ ...(table.get(key) ?? {}) } as T) as Record<string, unknown>;
  for (const name of Object.keys(next)) if (next[name] === undefined) delete next[name];
  if (Object.keys(next).length === 0) table.delete(key);
  else table.set(key, next as T);
}

function updateChoices(ctx: SidecarContext, key: string, change: (value: SessionChoices) => SessionChoices): void {
  update(tables(ctx).choices, key, change);
}

/**
 * Change a conversation's life entry. A new entry is made only where there is room for it without
 * dropping another (`roomForLife`); an entry that exists is changed in place.
 */
function updateLife(ctx: SidecarContext, key: string, change: (value: SessionLife) => SessionLife): void {
  const { life } = tables(ctx);
  if (life.get(key) === null && !roomForLife(ctx, ctx.keys.isMain(key))) {
    throw new MethodError(ErrorCodes.UNAVAILABLE, 'the sidecar tracks too many conversations; delete some you no longer need', { retryable: true });
  }
  update(life, key, change);
}

/**
 * Whether a new life entry fits: entries of conversations that are gone are pruned first. The last
 * LIFE_HEADROOM places are for the main conversation.
 *
 * A key Nerve chose that has no mapping is gone (only a direct key's mapping is ever evicted,
 * state/store.ts evictSession). A direct key's mapping can be evicted while its Hermes session
 * lives, so a direct key counts as gone only once Hermes said so (a tombstone, `goneSessionId`);
 * `reclaimLife` asks Hermes about those with no mapping.
 */
function roomForLife(ctx: SidecarContext, isMain: boolean): boolean {
  const { life } = tables(ctx);
  const limit = isMain ? MAX_LIFE : MAX_LIFE - LIFE_HEADROOM;
  if (life.size < limit) return true;
  for (const key of life.keys()) {
    if (ctx.keys.isMain(key)) continue;
    const entry = ctx.state.session(key);
    if (entry?.sessionId || (ctx.keys.isDirect(key) && !entry?.goneSessionId)) continue;
    life.delete(key);
  }
  return life.size < limit;
}

/** Direct keys with no mapping that one create looks up in Hermes when the life table is full. */
export const LIFE_RECHECK = 32;

/** Where the last `reclaimLife` stopped: the next one goes on after it. */
const reclaimFrom = new WeakMap<SidecarContext, string>();

/**
 * Make room in the life table by asking Hermes about conversations under direct keys whose mapping
 * the session map evicted: one Hermes no longer has (a 404, which the directory answers as a
 * tombstone) is forgotten, one it has is mapped again and kept. At most LIFE_RECHECK a call, going
 * on from where the last call stopped (wrapping round): one Hermes has may not be mapped again
 * (a session map full of keys that are never let go keeps no direct mapping), and stays unmapped,
 * so a scan from the start each time would ask about the same ones for ever.
 */
async function reclaimLife(ctx: SidecarContext): Promise<void> {
  const { life } = tables(ctx);
  const candidates = life.keys().filter((key) => ctx.keys.isDirect(key) && !ctx.state.session(key));
  const after = reclaimFrom.get(ctx);
  const start = after === undefined ? 0 : candidates.indexOf(after) + 1;
  const unmapped = [...candidates.slice(start), ...candidates.slice(0, start)].slice(0, LIFE_RECHECK);
  for (const key of unmapped) {
    reclaimFrom.set(ctx, key);
    let entry: SessionMapEntry | null;
    try {
      entry = await ctx.directory.resolve(key);
    } catch (err) {
      // Hermes cannot answer now; another key mapping the session means it lives
      if (err instanceof HermesError) return;
      continue;
    }
    // Mapped meanwhile (a read or a send found it): it lives
    if (entry?.goneSessionId && !entry.sessionId && !ctx.state.session(key)?.sessionId) life.delete(key);
  }
}

/** Forget a conversation's choices, its life entry and the efforts of its sends (its key was deleted). */
function forgetConversation(ctx: SidecarContext, key: string): void {
  const t = tables(ctx);
  t.choices.delete(key);
  t.life.delete(key);
  for (const [runId, entry] of t.efforts.entries()) if (entry.key === key) t.efforts.delete(runId);
}

/**
 * What a run sends besides the prompt: its session's model (split) and effort, or the effort given
 * with that one send.
 */
export function runOptionsFor(choices: SessionChoices | null, sendEffort?: EffortLevel): RunOptions | null {
  const ref = choices?.model ? parseModelRef(choices.model) : null;
  const effort = sendEffort ?? choices?.thinkingLevel;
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
export function runOutcome(send: SendRecord | null, life: SessionLife | null): Record<string, unknown> {
  const fence = life?.fence;
  const current = send && (fence === undefined || send.createdAt > fence) ? send : null;
  const kept = life?.outcome && (fence === undefined || life.outcome.at > fence) ? life.outcome : null;
  // The send itself when it is the run kept or a later one; else what was kept of the latest end
  // (its send was pruned since)
  if (current && (!kept || current.createdAt >= kept.at)) return sendOutcome(current, kept);
  return kept ? endOutcome(kept) : {};
}

function endOutcome(end: RunEnd): Record<string, unknown> {
  const ended = { endedAt: end.endedAt };
  if (end.status === 'killed') return { status: 'killed', abortedLastRun: true, ...ended };
  if (end.status === 'failed') return { status: 'failed', ...ended, ...(end.error ? { lastRunError: end.error, error: end.error } : {}) };
  return { status: end.status, ...ended };
}

function sendOutcome(send: SendRecord, kept: RunEnd | null): Record<string, unknown> {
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
      // The error the run failed with, else the one the run manager kept on the send (a queued send
      // that failed before Hermes took it, runManager.ts `fail`)
      const error = (kept?.runId === send.key ? kept.error : undefined) ?? send.error ?? (send.status === 'lost' ? LOST_RUN : undefined);
      return { status: 'failed', ...ended, ...(error ? { lastRunError: error, error } : {}) };
    }
    default:
      return {};
  }
}

interface RowFacts {
  choices: SessionChoices | null;
  life: SessionLife | null;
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
  const { choices, life } = facts;
  const chosen = choices?.model ? parseModelRef(choices.model) : null;
  // Names. The main conversation is named after the agent, as an OpenClaw main row is: it has a
  // `label` only when the operator gave it one (kept here, not read back from Hermes), and Nerve
  // otherwise names it from agents.list (src/features/sessions/sessionKeys.ts getSessionDisplayLabel,
  // src/contexts/SessionContext.tsx identityName). A title Hermes made up for it (it names untitled
  // sessions itself) is not a label. Any other session is named by its Hermes title, else by the
  // label given here (a reset whose title move failed), else Nerve falls back to its preview.
  const label = isMain ? life?.label ?? null : title ?? life?.label ?? null;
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
    ...(choices?.thinkingLevel ? { thinkingLevel: choices.thinkingLevel } : {}),
    ...(typeof input === 'number' ? { inputTokens: input } : {}),
    ...(typeof output === 'number' ? { outputTokens: output } : {}),
    // No `totalTokens`: Nerve reads it as how full the context is (src/App.tsx status bar, the
    // session list, the Desk), and Hermes' counts are totals over the whole session. Hermes reports
    // no context fill, so there is none to send.
    ...(session?.source ? { channel: session.source } : {}),
    ...(life?.parentSessionKey ? { parentSessionKey: life.parentSessionKey, spawnedBy: life.parentSessionKey } : {}),
    ...(life?.created ? { createdVia: life.parentSessionKey ? 'spawn' : 'operator' } : {}),
    hasActiveRun: running,
    ...(running ? { status: 'running' } : life?.created ? runOutcome(facts.latest, life) : {}),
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
  const t = tables(ctx);
  const life = t.life.get(key);
  const latest = life?.created ? latestSends(ctx.state, new Set([key])).get(key) ?? null : null;
  return row(ctx, key, session, Date.now(), { choices: t.choices.get(key), life, latest });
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

  // A session being made here is not listed until it is bound to its key (core/sessionDirectory.ts listHermes)
  const hermesSessions = await ctx.directory.listHermes();
  // Read after the await, with the rows built in the same step: a run that ended while Hermes was
  // asked shows its outcome, not neither `running` nor an end
  const t = tables(ctx);
  const lives = new Map(t.life.entries());
  // There is no subagent tree in Hermes: a session's children are the ones made with it as parent
  if (spawnedBy && ![...lives.values()].some((l) => l.parentSessionKey === spawnedBy)) return { ts, count: 0, sessions: [] };
  const created = new Set([...lives].filter(([, l]) => l.created).map(([key]) => key));
  const latest = latestSends(ctx.state, created);
  const facts = (key: string): RowFacts => ({ choices: t.choices.get(key), life: lives.get(key) ?? null, latest: latest.get(key) ?? null });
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
// The rules, all enforced here (docs/sessions.md, "Sends and lifecycle changes"):
//
// - create, patch, reset, delete and sessions.send on one key run one at a time (`exclusive`):
//   a sessions.send that comes during a reset or a delete waits for it, then goes to what the key
//   names after it.
// - chat.send is the chat core's (methods/chat.ts) and does not wait. Its turn is the run manager's
//   from the moment it is taken (`ctx.runs.isBusy` is true from then: runManager.ts `send` claims
//   the session before its first await). So:
//   - reset stops what is going and queued when it starts, watches the key (`ResetWatch`), and
//     moves the key to the new Hermes session only at an instant when nothing is going or queued
//     and no other run showed itself since: a send taken while the reset is under way keeps the
//     conversation it was sent to, and the reset is refused, retryable, with the new session
//     removed again. No turn is ever posted to a session its key has left;
//   - delete is refused while a run goes or waits; a send taken during the delete fails NOT_FOUND
//     when Hermes has deleted the session first, and Hermes refuses the delete (409, answered
//     UNAVAILABLE) when the send's run got there first.
// - a send's outcome belongs to the conversation it was sent in: a create of a key and a reset
//   record the newest send reserved under it so far (`fence`), in the run manager's own order of
//   sends, and a row reports only sends after that.
// - a send whose POST got no answer belongs to the conversation it was posted to: when the key
//   moves to a new conversation, a resend of it under the key is refused, not sent there
//   (`retireUnanswered`).
// - a Hermes session made here has its id chosen here and is bound to one key: the list does not
//   show it while it is being made, and a key another listing gave it meanwhile is taken back
//   (core/sessionDirectory.ts `makeSession`, `bindMade`).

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

// ─── New Hermes sessions ──────────────────────────────────────────────────────
//
// Made with the directory's `makeSession` (the id chosen here, left out of `listHermes` until it is
// bound) and bound with its `bindMade` (one key per session; UNAVAILABLE when the session map would
// not keep the mapping). One that no key will use (a refused create or reset) goes to its `discard`,
// which keeps it out of the list until Hermes confirms it is removed: core/sessionDirectory.ts.

type Made = Awaited<ReturnType<SidecarContext['directory']['makeSession']>>;

/**
 * The key moved to a new conversation: a send of it whose POST got no answer stays with the
 * conversation it was posted to, which may hold it. Sent again under the key, it would go to the
 * new one (runManager.ts `send` and `post` post a resend to the key's session now), with the old
 * Idempotency-Key and another body. So its prompt is dropped and it moves to the key the old
 * conversation is listed under (`agent:<id>:direct:<old root>`, core/sessionDirectory.ts keyFor).
 * A resend under the moved key, by chat.send or sessions.send, is then refused by the run manager
 * (runManager.ts `send`, resetSinceSent), also once the send map has pruned the send: the store
 * remembers a pruned send's key with its session key for Hermes' idempotency window
 * (state/store.ts retiredSend). One pruned before the reset is not here to move; the store keeps
 * the Hermes session it was posted to, and the run manager refuses it once the key names another
 * conversation. Nerve marks such a refused message "Not sent" and the operator
 * sends it again as a new message (docs/sessions.md, "Sends and lifecycle changes").
 */
function retireUnanswered(ctx: SidecarContext, key: string, oldRoot: string | null): void {
  for (const send of ctx.state.sendsForSession(key)) {
    if (!isUnanswered(send)) continue;
    const from = oldRoot ?? send.sessionId;
    ctx.state.putSend({ ...send, pendingText: null, ...(from ? { sessionKey: ctx.keys.directKeyFor(from) } : {}) });
  }
}

/** A send whose POST got no answer: the run manager posts it again under its key (runManager.ts `send`). */
function isUnanswered(send: SendRecord): boolean {
  return send.status === 'lost' && send.hermesRunId === null && send.pendingText !== null;
}

// ─── Reset ───────────────────────────────────────────────────────────────────

/** How long a reset waits for the run it stopped to end. */
export const RESET_SETTLE_MS = 15_000;
/**
 * How long after it was asked a reset may still move its key to the new session. Nerve stops
 * waiting for an answer after 30 seconds and shows the reset as failed (src/hooks/useWebSocket.ts
 * RPC_TIMEOUT_MS, src/contexts/ChatContext.tsx `sessions.reset`), so a later reset is refused,
 * retryable, and changes nothing.
 */
export const RESET_DEADLINE_MS = 25_000;
/** The reset's limits as used (RESET_DEADLINE_MS); tests shorten them. */
export const resetLimits = { deadlineMs: RESET_DEADLINE_MS };
const RESET_POLL_MS = 25;

/**
 * A reset watching its key: a run event of a send it did not know of when it began means a send
 * was taken meanwhile, even one whose record was pruned since (state/store.ts keeps a bounded send
 * map). Every run posted ends with an end-of-run event before its session goes idle
 * (runManager.ts RunEventListener), so a send that ran and ended between two looks is seen too.
 */
interface ResetWatch {
  known: Set<string>;
  sent: boolean;
}

const watches = new WeakMap<SidecarContext, Map<string, ResetWatch>>();

function watchesOf(ctx: SidecarContext): Map<string, ResetWatch> {
  let map = watches.get(ctx);
  if (!map) {
    map = new Map();
    watches.set(ctx, map);
  }
  return map;
}

/** When a reset was asked, and whether its answer already went out as a refusal for the deadline. */
interface ResetDeadline {
  asked: number;
  expired: boolean;
}

/** The reset was asked RESET_DEADLINE_MS ago or more (or was answered so). */
function pastDeadline(deadline: ResetDeadline): boolean {
  return deadline.expired || Date.now() - deadline.asked >= resetLimits.deadlineMs;
}

/**
 * The reset's answer by its deadline at the latest: the refusal then, while the reset still waits
 * in its key's queue or for Hermes. What it goes on to do cannot bind the key any more (the checks
 * against the deadline, last in resetFence), and a session it made then is removed, so the client
 * that heard "not done" is right.
 */
function byDeadline<T>(work: Promise<T>, deadline: ResetDeadline): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      deadline.expired = true;
      reject(resetTooSlow());
    }, Math.max(0, resetLimits.deadlineMs - (Date.now() - deadline.asked)));
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}

function resetTooSlow(): MethodError {
  return new MethodError(ErrorCodes.UNAVAILABLE, 'the reset took too long and was not done; reset again', { retryable: true });
}

function sentDuringReset(): MethodError {
  return new MethodError(ErrorCodes.UNAVAILABLE, 'a message was sent while the conversation was being reset; it went to the conversation as it was. Reset again.', { retryable: true });
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

/** A send was taken under the key since the reset began. */
function sentSince(ctx: SidecarContext, key: string, mark: number, watch: ResetWatch): boolean {
  return watch.sent || lastSendOrder(ctx.state, key) > mark;
}

/**
 * The first half of a reset: stop the run going in the key and drop what is queued (each dropped
 * send ends with an `aborted` frame), then wait until the key is idle. Throws, retryable, when a
 * send is taken under the key meanwhile (it stays in the conversation it was sent to) or the run
 * does not end in time.
 */
async function quiesce(ctx: SidecarContext, key: string, mark: number, watch: ResetWatch, deadline: ResetDeadline): Promise<void> {
  if (ctx.runs.isBusy(key)) {
    // A stop Hermes did not take shows below as a run that does not end
    await ctx.runs.abort({ sessionKey: key }).catch((err: unknown) => ctx.log.warn('reset: the run going could not be stopped', { key, error: err }));
  }
  // Never past the reset's own deadline: it would be refused then anyway, and the client should
  // hear so before it stops waiting
  const settleBy = Date.now() + RESET_SETTLE_MS;
  while (ctx.runs.isBusy(key)) {
    if (sentSince(ctx, key, mark, watch)) throw sentDuringReset();
    if (detached.has(ctx)) throw new MethodError(ErrorCodes.UNAVAILABLE, 'the sidecar is shutting down', { retryable: true });
    if (pastDeadline(deadline)) throw resetTooSlow();
    if (Date.now() > settleBy) {
      throw new MethodError(ErrorCodes.UNAVAILABLE, 'the run going in this conversation did not stop in time; reset again', { retryable: true });
    }
    await pause(RESET_POLL_MS);
  }
  if (sentSince(ctx, key, mark, watch)) throw sentDuringReset();
}

/**
 * The second half of a reset, with no await in it: bind the key to the new Hermes session, if
 * nothing was sent since the reset began, nothing is going, and the reset was asked less than
 * RESET_DEADLINE_MS ago (`deadline`). Throws, retryable, otherwise; the caller then removes the new
 * session.
 */
function resetFence(ctx: SidecarContext, key: string, mark: number, watch: ResetWatch, created: HermesSession, deadline: ResetDeadline): void {
  if (ctx.runs.isBusy(key) || sentSince(ctx, key, mark, watch)) throw sentDuringReset();
  const t = tables(ctx);
  // Everything that can refuse is asked before the key moves
  if (t.life.get(key) === null && !roomForLife(ctx, ctx.keys.isMain(key))) {
    throw new MethodError(ErrorCodes.UNAVAILABLE, 'the sidecar tracks too many conversations; delete some you no longer need', { retryable: true });
  }
  if (pastDeadline(deadline)) throw resetTooSlow();
  const before = ctx.state.session(key);
  ctx.directory.bindMade(key, created);
  retireUnanswered(ctx, key, before?.lineageRootId ?? before?.sessionId ?? null);
  // Outcomes, efforts and errors of the conversation left behind do not carry over
  for (const [runId, entry] of t.efforts.entries()) if (entry.key === key) t.efforts.delete(runId);
  const fence = lastSendOrder(ctx.state, key);
  update(t.life, key, (l) => ({ ...l, fence: fence > 0 ? fence : undefined, outcome: undefined }));
}

/** The scope a client needs to read a session's transcript (chat.history's, from the manifest). */
const READ_SCOPE = methodScope('chat.history') ?? 'operator.read';

/** A connection that may read sessions: the only ones this group sends an event to. */
function mayReadSessions(conn: { scopes: ReadonlySet<string> }): boolean {
  return scopeAllows(conn.scopes, READ_SCOPE);
}

// ─── sessions.create ─────────────────────────────────────────────────────────

const CREATE_PARAMS: ReadonlySet<string> = new Set(['key', 'agentId', 'label', 'model', 'thinkingLevel', 'parentSessionKey']);

/**
 * The main conversation's Hermes session, made with `title` when it has none yet: the title is
 * part of the create, so one Hermes refuses (in use, too long) leaves nothing made or bound. A
 * session made for main meanwhile by a send (core/sessionDirectory.ts ensureForSend) is kept, and
 * the title then goes to it. Answers whether the title is on the session already.
 */
async function mainWithTitle(ctx: SidecarContext, title: string): Promise<{ entry: SessionMapEntry; titled: boolean; session: HermesSession | null }> {
  const key = ctx.keys.mainKey;
  const entry = await ctx.directory.resolve(key);
  if (entry?.sessionId) return { entry, titled: false, session: null };
  let made: Made;
  try {
    made = await ctx.directory.makeSession({ title });
  } catch (err) {
    throw refusal(ctx, err);
  }
  let bound = false;
  try {
    const since = ctx.state.session(key);
    if (since?.sessionId) {
      // A send made main's session meanwhile, and the title goes to that one: the session made
      // here lets it go first (Hermes holds a title on one session only), before it is removed
      if (made.session.title) {
        await ctx.hermes.sessions.patch(made.session.id, { title: null }).catch((err: unknown) => {
          ctx.log.warn('could not clear the title of an unused session; the title may be refused', { error: err });
        });
      }
      return { entry: since, titled: false, session: null };
    }
    ctx.directory.bindMade(key, made.session);
    bound = true;
    ctx.directory.invalidate();
    return { entry: ctx.state.session(key)!, titled: true, session: made.session };
  } finally {
    if (bound) made.done();
    else ctx.directory.discard(made.session.id, made.done);
  }
}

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
  const choose = (choices: SessionChoices): SessionChoices => ({
    ...choices,
    ...(model ? { model } : {}),
    ...(effort ? { thinkingLevel: effort } : {}),
  });
  /**
   * The label the operator gave, kept for main and for conversations made here (a reset moves it):
   * the title Hermes stored, which it may have cleaned away entirely (then there is no label).
   */
  const keepLabel = (key: string, on: HermesSession | null, sessionId: string) => {
    if (label && (ctx.keys.isMain(key) || tables(ctx).life.get(key)?.created)) {
      const stored = on?.title ?? null;
      updateLife(ctx, key, (l) => (stored ? { ...l, label: stored, labelOn: sessionId } : { ...l, label: undefined, labelOn: undefined }));
    }
  };

  return exclusive(ctx, requested ?? `new:${randomUUID()}`, async () => {
    if (requested) {
      // A key that already has a Hermes session is taken as it is; its title and choices follow the params
      let entry: SessionMapEntry | null;
      let session: HermesSession | null = null;
      let titled = false;
      if (ctx.keys.isMain(requested)) {
        ({ entry, titled, session } = label ? await mainWithTitle(ctx, label) : { entry: await ctx.directory.ensureForSend(requested), titled: false, session: null });
      } else {
        entry = await ctx.directory.resolve(requested);
      }
      if (entry?.sessionId) {
        if (label && !titled) {
          try {
            session = await ctx.hermes.sessions.patch(entry.sessionId, { title: label });
          } catch (err) {
            throw refusal(ctx, err);
          }
          ctx.directory.invalidate();
        }
        updateChoices(ctx, requested, choose);
        keepLabel(requested, session, entry.sessionId);
        session ??= await listedSession(ctx, entry.sessionId);
        return { ok: true, key: requested, sessionId: entry.sessionId, entry: rowFor(ctx, requested, session) };
      }
      // A direct key names a Hermes session: one that is gone stays gone (Hermes fences its id)
      if (entry?.goneSessionId || ctx.keys.isDirect(requested)) {
        throw invalidRequest(`${requested.slice(0, 80)} names a Hermes session that does not exist; use another key for a new conversation`);
      }
    }
    // A new conversation made here is tracked; one that cannot be is refused before Hermes makes
    // anything (with a key or without; the commit below checks again for creates that raced)
    const noRoom = () => (!requested || !tables(ctx).life.get(requested)) && !roomForLife(ctx, false);
    if (noRoom()) {
      await reclaimLife(ctx);
      if (noRoom()) {
        throw new MethodError(ErrorCodes.UNAVAILABLE, 'the sidecar tracks too many conversations; delete some you no longer need', { retryable: true });
      }
    }

    let made: Made;
    try {
      made = await ctx.directory.makeSession({ title: label ?? null });
    } catch (err) {
      throw refusal(ctx, err);
    }
    const { session } = made;
    let key: string;
    let kept = false;
    try {
      key = requested ?? ctx.keys.directKeyFor(session.id);
      ctx.directory.bindMade(key, session);
      // A new conversation: what an earlier one under this key left does not carry over, nor do
      // the outcomes of its sends, nor its sends that got no answer (a key deleted and created again)
      forgetConversation(ctx, key);
      retireUnanswered(ctx, key, null);
      const fence = lastSendOrder(ctx.state, key);
      updateLife(ctx, key, (l) => ({
        ...l, created: true, ...(fence > 0 ? { fence } : {}), ...(parent ? { parentSessionKey: parent } : {}),
        // The label is the title Hermes stored, which it may have cleaned away entirely
        ...(label && session.title ? { label: session.title, labelOn: session.id } : {}),
      }));
      kept = true;
    } catch (err) {
      // Nobody could reach the new session: it goes again
      if (ctx.state.session(requested ?? ctx.keys.directKeyFor(session.id))?.sessionId === session.id) {
        ctx.state.deleteSession(requested ?? ctx.keys.directKeyFor(session.id));
      }
      throw err;
    } finally {
      if (kept) made.done();
      else ctx.directory.discard(made.session.id, made.done);
    }
    updateChoices(ctx, key, choose);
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

  return exclusive(ctx, key, async () => {
    let entry = await ctx.directory.resolve(key);
    let session: HermesSession | null = null;
    if (!entry?.sessionId) {
      if (!ctx.keys.isMain(key)) throw notFound(key, entry);
      // A session that is not there yet is not the one expected: nothing is made for a refused patch
      if (expected) throw changed(key);
      // The main conversation's choices hold before its first send. Fields for Hermes need its
      // session: a title is made with it, so a title Hermes refuses makes nothing
      if (typeof fields.title === 'string') {
        const made = await mainWithTitle(ctx, fields.title);
        entry = made.entry;
        if (made.titled) {
          delete fields.title;
          session = made.session;
          const stored = made.session?.title ?? null;
          updateLife(ctx, key, (l) => (stored ? { ...l, label: stored, labelOn: made.session?.id } : { ...l, label: undefined, labelOn: undefined }));
        }
      } else if (Object.keys(fields).length > 0) {
        entry = await ctx.directory.ensureForSend(key);
      }
    }
    if (expected && entry?.sessionId !== expected) throw changed(key);
    if (Object.keys(fields).length > 0 && entry?.sessionId) {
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
      // The label is kept for main and conversations made here, as Hermes stored it (cleaned)
      if (fields.title !== undefined && (ctx.keys.isMain(key) || tables(ctx).life.get(key)?.created)) {
        // The title Hermes stored (it cleans a title, and may clean it away): none, no label
        const id = entry.sessionId;
        const stored = session?.title ?? null;
        updateLife(ctx, key, (l) => (stored === null
          ? { ...l, label: undefined, labelOn: undefined }
          : { ...l, label: stored, labelOn: id }));
      }
    }
    updateChoices(ctx, key, (choices) => ({
      ...choices,
      ...(model !== undefined ? { model: model ?? undefined } : {}),
      ...(effort !== undefined ? { thinkingLevel: effort ?? undefined } : {}),
    }));
    if (!session && entry?.sessionId) session = await listedSession(ctx, entry.sessionId);
    const chosen = tables(ctx).choices.get(key)?.model;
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
      forgetConversation(ctx, key);
      if (entry) ctx.directory.forget(key);
      return none;
    }
    if (expected && entry.sessionId !== expected) throw changed(key);
    if (ctx.runs.isBusy(key)) {
      throw new MethodError(ErrorCodes.UNAVAILABLE, 'a run is going in this session; stop it, then delete the session', { retryable: true });
    }
    let deleted: boolean;
    // Hermes confirmed the session is gone: it said so, or it had none (404)
    let gone: boolean;
    try {
      deleted = await ctx.hermes.sessions.delete(entry.sessionId);
      gone = deleted;
    } catch (err) {
      if (err instanceof HermesError && err.status === 404) {
        deleted = false;
        gone = true;
      } else if (err instanceof HermesError && err.status === 409 && err.code === 'session_active_turn') {
        // A turn Hermes runs for its own apps holds the session (api_server.py:2697-2699)
        throw new MethodError(ErrorCodes.UNAVAILABLE, 'Hermes is running a turn in this session; try again when it has ended', { retryable: true });
      } else {
        throw err;
      }
    }
    // A list Hermes answered before the delete never shows it again, nor maps it to a key
    if (gone) ctx.directory.noteDeleted(entry.sessionId, entry.lineageRootId);
    forgetIfStill(ctx, key, entry);
    forgetConversation(ctx, key);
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

/**
 * Move the label the operator gave a conversation to its new session. Hermes holds a title on one
 * session only, so the session that holds it lets it go first (the one just left, or an earlier one
 * a failed move left it on); when the new one does not take it, that session gets it back. The
 * label stays in the life entry either way: the row shows it, and the next reset moves it from
 * where it is. Answers the new session with its title, or null when it did not take it.
 */
async function moveLabel(ctx: SidecarContext, key: string, label: string, holder: string, created: HermesSession): Promise<HermesSession | null> {
  let cleared = false;
  try {
    let before: HermesSession | null = null;
    try {
      before = await ctx.hermes.sessions.get(holder);
    } catch (err) {
      // The session that held it is gone, and its title with it
      if (!(err instanceof HermesError && err.status === 404)) throw err;
    }
    if (before?.title === label) {
      await ctx.hermes.sessions.patch(holder, { title: null });
      cleared = true;
    }
    const moved = await ctx.hermes.sessions.patch(created.id, { title: label });
    update(tables(ctx).life, key, (l) => ({ ...l, labelOn: created.id }));
    return moved;
  } catch (err) {
    ctx.log.warn('reset: the label did not move to the new session; it stays where it was', { key, error: err });
    if (cleared) {
      await ctx.hermes.sessions.patch(holder, { title: label }).catch((again: unknown) => {
        ctx.log.warn('reset: the label could not be put back on the session that held it', { key, error: again });
      });
    }
    return null;
  }
}

/**
 * Move the label after the reset answered: up to three Hermes calls (moveLabel), which the answer
 * does not wait for (the row it answers already shows the label, from the life entry). In the key's
 * queue, so after what was asked of the key meanwhile, and only when nothing changed since: the key
 * still maps the new session and still has that label, where it was. A rename in between wins.
 */
function moveLabelLater(ctx: SidecarContext, key: string, label: string, holder: string, created: HermesSession): void {
  void exclusive(ctx, key, async () => {
    if (detached.has(ctx)) return;
    const life = tables(ctx).life.get(key);
    if (ctx.state.session(key)?.sessionId !== created.id || life?.label !== label || (life.labelOn ?? holder) !== holder) return;
    if (await moveLabel(ctx, key, label, holder, created)) ctx.directory.invalidate();
  }).catch((err: unknown) => ctx.log.warn('reset: the label did not move to the new session', { key, error: err }));
}

const reset: Handler = async (params, ctx) => {
  const deadline: ResetDeadline = { asked: Date.now(), expired: false };
  refuseUnsupported('sessions.reset', params, RESET_PARAMS);
  checkAgent(ctx, params);
  const key = ownedKey(ctx, params.key);
  const reason = optionalString(params, 'reason', { maxLength: 16 });
  if (reason !== undefined && reason !== 'new' && reason !== 'reset') throw invalidRequest('reason must be "new" or "reset"');
  const expected = optionalString(params, 'expectedSessionId', { maxLength: 512 });

  // Answered by its deadline, also while it waits in the key's queue or for Hermes
  return byDeadline(exclusive(ctx, key, async () => {
    if (pastDeadline(deadline)) throw resetTooSlow();
    const entry = await ctx.directory.resolve(key);
    if (!entry?.sessionId && !ctx.keys.isMain(key)) throw notFound(key, entry);
    if (expected && entry?.sessionId !== expected) throw changed(key);
    // A key that names its Hermes session (a direct key, a card's key rule) names that one session
    // only: the directory finds it again by its id (core/sessionDirectory.ts resolve, keyFor), so it
    // cannot move to another. Only main and conversations made here start over under their key.
    if (!ctx.keys.isMain(key) && (ctx.keys.isDirect(key) || entry?.createdBySidecar !== true)) {
      throw invalidRequest(`${key.slice(0, 80)} names one Hermes session and cannot start over under the same key; start a new chat instead`);
    }
    // What is going and queued belongs to the conversation being left: stopped and dropped. The
    // runs it knows of now are its own; any other run of the key from here on is a send taken meanwhile
    const mark = lastSendOrder(ctx.state, key);
    const watch: ResetWatch = {
      known: new Set(ctx.state.sendsForSession(key).filter((s) => !SETTLED_SEND_STATUSES.has(s.status)).map((s) => s.key)),
      sent: false,
    };
    const watching = watchesOf(ctx);
    watching.set(key, watch);
    try {
      // A reset that waited past its deadline (in the key's queue, say) stops nothing and makes
      // nothing: it would be refused at the end, and what it stopped would stay stopped
      if (pastDeadline(deadline)) throw resetTooSlow();
      await quiesce(ctx, key, mark, watch, deadline);
      if (pastDeadline(deadline)) throw resetTooSlow();
      const made = await ctx.directory.makeSession();
      let bound = false;
      try {
        resetFence(ctx, key, mark, watch, made.session, deadline);
        bound = true;
      } finally {
        if (bound) made.done();
        else ctx.directory.discard(made.session.id, made.done);
      }
      ctx.directory.invalidate();
      const created = made.session;
      const life = tables(ctx).life.get(key);
      const old = entry?.sessionId ?? null;
      const holder = life?.labelOn ?? old;
      // The reset is done: the label follows without holding up the answer
      if (holder && life?.label) moveLabelLater(ctx, key, life.label, holder, created);
      ctx.log.info('reset: new Hermes session', { key, from: old, to: created.id });
      // Every tab showing it reads history again, sees the new session id, and lets the old one go.
      // Only to connections that may read a session: the event names the conversation
      ctx.hub.broadcast('sessions.changed', { sessionKey: key, phase: 'message', reason: 'reset', ts: Date.now() }, mayReadSessions);
      return { ok: true, key, sessionId: created.id, entry: rowFor(ctx, key, created) };
    } finally {
      if (watching.get(key) === watch) watching.delete(key);
    }
  }), deadline);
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

/**
 * Whether the efforts table has room for one more without dropping another's: entries of sends
 * that ended (or were dropped from the queue) before their run's end event are cleared first.
 */
function roomForEffort(ctx: SidecarContext): boolean {
  const { efforts } = tables(ctx);
  if (efforts.size < MAX_SEND_EFFORTS) return true;
  for (const runId of efforts.keys()) {
    const send = ctx.state.send(runId);
    if (!send || SETTLED_SEND_STATUSES.has(send.status)) efforts.delete(runId);
  }
  return efforts.size < MAX_SEND_EFFORTS;
}

/**
 * Whether this send's own options go with the run it starts: a new send, or one sent again whose
 * first POST never went out. A duplicate, or a settled send pruned since, starts no run; one whose
 * first POST went out (its answer lost) is sent again as that request was, options included
 * (runManager.ts `post`, SendRecord.posted), so an effort given again changes neither its run
 * nor the session's effort.
 */
function takesOwnOptions(state: SidecarState, idempotencyKey: string): boolean {
  const existing = state.send(idempotencyKey);
  if (existing) return isUnanswered(existing) && !existing.posted;
  const retired = state.retiredSend(idempotencyKey);
  return retired === null || (retired.unanswered === true && !retired.posted);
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
    // The effort goes into the state before the run manager takes the send: the manager writes the
    // state file (the same one) before it acknowledges a queued send or posts one (runManager.ts
    // `send`, `post`), so a send and its effort are on disk together, and a send resumed after a
    // restart is posted with it. Only into room the table has: a send never pushes another's effort
    // out, and a duplicate or a refused send takes its entry back out
    const t = tables(ctx);
    const own = effort !== undefined && takesOwnOptions(ctx.state, idempotencyKey);
    if (own) {
      if (!roomForEffort(ctx)) {
        throw new MethodError(ErrorCodes.UNAVAILABLE, 'too many messages with their own effort are waiting; try again when some have run', { retryable: true });
      }
      t.efforts.set(idempotencyKey, { key, level: effort });
    }
    let taken: Awaited<ReturnType<SidecarContext['runs']['send']>>;
    try {
      taken = await ctx.runs.send({ sessionKey: key, text, idempotencyKey });
    } catch (err) {
      if (own) t.efforts.delete(idempotencyKey);
      throw err;
    }
    if (own) {
      if (taken.ack.status === 'started') updateChoices(ctx, key, (choices) => ({ ...choices, thinkingLevel: effort }));
      else t.efforts.delete(idempotencyKey);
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
    const t = tables(ctx);
    // Every run carries its session's model and effort, or the effort given with its own send:
    // /v1/runs routes on the run body only
    ctx.runs.setRunOptions((sessionKey) => {
      const posting = postingSend(ctx.state, sessionKey);
      const own = posting ? t.efforts.get(posting.key)?.level : undefined;
      return runOptionsFor(t.choices.get(sessionKey), own);
    });
    const off = ctx.runs.onEvent((run, event) => {
      // A reset watching this key learns of a send it did not know of (see ResetWatch)
      const watch = watchesOf(ctx).get(run.sessionKey);
      if (watch && !watch.known.has(run.runId)) watch.sent = true;
      // Exactly one end per run, also when it was learned by polling (runManager.ts RunEventListener)
      if (!TERMINAL_RUN_EVENTS.has(event.event)) return;
      t.efforts.delete(run.runId);
      // How a created session's run ended, for its row (Nerve's Kanban and subagent pollers wait for
      // it), kept with the conversation: its send may be pruned before a poller reads the row, and
      // before this is told (a settled send can go at once), so its place in the order comes with the
      // run (RunRef.createdAt; the send record only for a ref made without it)
      const life = t.life.get(run.sessionKey);
      const at = run.createdAt ?? ctx.state.send(run.runId)?.createdAt;
      if (!life?.created || at === undefined || (life.fence !== undefined && at <= life.fence)) return;
      if (life.outcome && life.outcome.at > at) return;
      const error = event.event === 'run.failed' && typeof event.error === 'string' && event.error.trim()
        ? ctx.scrub(event.error).slice(0, MAX_ERROR_CHARS)
        : undefined;
      t.life.set(run.sessionKey, {
        ...life,
        outcome: { runId: run.runId, at, status: END_STATUS[event.event] ?? 'failed', endedAt: Date.now(), ...(error ? { error } : {}) },
      });
    });
    return () => {
      detached.add(ctx);
      off();
      ctx.runs.setRunOptions(() => null);
    };
  },
});
