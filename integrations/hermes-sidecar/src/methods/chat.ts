/**
 * The chat core: `chat.send`, `chat.history`, `chat.abort`, `chat.message.get`.
 *
 * Params follow ChatSendParams, ChatHistoryParams, ChatAbortParams and ChatMessageGetParams in
 * @openclaw/gateway-protocol 2026.12.2, as Nerve sends them (src/features/chat/operations/
 * sendMessage.ts, historyPaging.ts, oversizedRows.ts; src/contexts/ChatContext.tsx).
 */
import { bindingsFor, bindPrompts } from '../core/bindings.js';
import { readHistoryPage, type HistoryReadResult } from '../core/historyReader.js';
import { deletedSessionId, isSessionGone } from '../core/sessionDirectory.js';
import { HermesError } from '../hermes/http.js';
import { decodeCursor, type PageCursor } from '../mapping/paging.js';
import { mapRow, rowIdOf } from '../mapping/transcript.js';
import { ErrorCodes, invalidRequest, MethodError } from '../protocol/frames.js';
import { optionalInteger, optionalString, requiredString } from '../protocol/params.js';
import { defineGroup, type Handler, type SidecarContext } from './context.js';

/** OpenClaw's default page budget for chat.history (src/test/sim/gatewaySim.ts SIM_PAGE_BYTES). */
export const DEFAULT_PAGE_BYTES = 512 * 1024;
const MAX_PAGE_BYTES = 16 * 1024 * 1024;
const DEFAULT_LIMIT = 200;
/** chat.history cuts text fields to this many characters by default, as OpenClaw does (oversizedRows.ts). */
export const DEFAULT_MAX_CHARS = 8_000;
/** chat.message.get reads a row whole up to this many characters per field. */
const DEFAULT_WHOLE_CHARS = 1_000_000;
const MAX_KEY_LENGTH = 512;

const send: Handler = async (params, ctx, call) => {
  const sessionKey = ctx.keys.check(params.sessionKey);
  const idempotencyKey = requiredString(params, 'idempotencyKey', { maxLength: MAX_KEY_LENGTH });
  if (typeof params.message !== 'string') throw invalidRequest('message must be a string');
  if (Array.isArray(params.attachments) && params.attachments.length > 0) {
    throw invalidRequest('attachments are not supported by the Hermes sidecar yet; send the text without files');
  }
  if (params.message.trim().length === 0) throw invalidRequest('message is required');
  const { ack, begin } = await ctx.runs.send({ sessionKey, text: params.message, idempotencyKey });
  if (begin) call.afterResponse(begin);
  return ack;
};

interface HistoryQuery {
  sessionKey: string;
  limit: number;
  maxBytes: number;
  maxChars: number;
  cursor: PageCursor | null;
}

/**
 * The run going in a session as the answer reports it. Sampled when the answer is built, after
 * the transcript was read, as OpenClaw does: a run that ended during the read is reported over.
 */
function runInfo(ctx: SidecarContext, sessionKey: string): Record<string, unknown> {
  const running = ctx.runs.isBusy(sessionKey);
  const snapshot = ctx.runs.snapshot(sessionKey);
  return {
    sessionInfo: { hasActiveRun: running, ...(running ? { status: 'running' } : {}) },
    ...(snapshot ? { inFlightRun: snapshot } : {}),
  };
}

/**
 * An empty conversation. When Hermes deleted the session the key had, the answer names a session
 * id of its own (`hermes-deleted:<id>`): a tab still holding the old transcript sees another
 * conversation and lets it go, as after a reset (src/features/chat/operations/historyPaging.ts
 * absorbTail).
 */
function emptyHistory(ctx: SidecarContext, query: HistoryQuery, goneSessionId: string | null): Record<string, unknown> {
  return {
    sessionKey: query.sessionKey,
    ...(goneSessionId ? { sessionId: deletedSessionId(goneSessionId) } : {}),
    messages: [],
    ...(query.cursor ? (goneSessionId ? { windowReset: true } : {}) : { hasMore: false }),
    ...runInfo(ctx, query.sessionKey),
  };
}

/** The answer as the history hooks leave it (context.ts HistoryAnswerHook). */
function hooked(ctx: SidecarContext, query: HistoryQuery, answer: Record<string, unknown>): Record<string, unknown> {
  let out = answer;
  for (const hook of ctx.hooks.history) {
    const changed = hook(out, { sessionKey: query.sessionKey, cursorRead: query.cursor !== null });
    if (changed) out = changed;
  }
  return out;
}

/**
 * Remember that the conversation under a direct key was deleted. A hashed key cannot be traced back
 * to the session id, so without this a second tab reading it would get an empty answer with no
 * session id and keep the old transcript; a plain-id key would cost a lookup in Hermes on every
 * later read. Hermes never gives a deleted id out again (its ids stay fenced), so the tombstone
 * stays true. Main keeps its own. Bounded like every direct mapping: it can be evicted.
 */
function rememberGone(ctx: SidecarContext, sessionKey: string, goneSessionId: string): void {
  if (!ctx.keys.isDirect(sessionKey) || ctx.state.session(sessionKey)) return;
  ctx.state.putSession({
    key: sessionKey, sessionId: null, lineageRootId: null, hermesSessionKey: null, createdBySidecar: false,
    lastBoundRowId: 0, updatedAt: Date.now(), goneSessionId,
  });
}

/** The key moved to another Hermes session during the read, and again during the read after it. */
function keptMoving(): MethodError {
  return new MethodError(ErrorCodes.UNAVAILABLE, 'the conversation moved to another Hermes session while it was read; read it again', { retryable: true });
}

async function readHistory(ctx: SidecarContext, query: HistoryQuery, again = false): Promise<Record<string, unknown>> {
  const { sessionKey, cursor } = query;
  const entry = ctx.keys.owns(sessionKey) ? await ctx.directory.resolve(sessionKey) : null;
  if (!entry?.sessionId) return emptyHistory(ctx, query, entry?.goneSessionId ?? null);
  const startedOn = entry.sessionId;
  const lineage = entry.lineageRootId;
  /**
   * The key still names the conversation the read began on (a newer live tip of it included). A key
   * with no stored mapping (a direct key the full map did not take, or one evicted since) still
   * names its session by its slug: it has not moved. A stored mapping without a session (main's
   * tombstone) or with another one has.
   */
  const stillOn = (): boolean => {
    const now = ctx.state.session(sessionKey);
    if (!now) return true;
    if (!now.sessionId) return false;
    return now.sessionId === startedOn || (lineage !== null && now.lineageRootId === lineage);
  };

  let page: HistoryReadResult;
  try {
    page = await readHistoryPage(ctx.hermes.sessions, {
      sessionId: startedOn,
      limit: query.limit,
      maxBytes: query.maxBytes,
      maxChars: query.maxChars,
      cursor,
      bindingsFor: (rows, page) => {
        // Rows of a session the key has left are never bound to its sends (a send in the session it
        // moved to can have the same words); the read is done again below
        if (stillOn()) bindPrompts(ctx.state, sessionKey, rows, { complete: page?.complete === true });
        return bindingsFor(ctx.state, sessionKey);
      },
    });
  } catch (err) {
    // Deleted in Hermes (its own app, its CLI): the conversation is empty now, as a reset one is.
    // Unless the key moved to another session while the read was out: then read that one.
    if (!isSessionGone(err)) throw err;
    if (ctx.directory.forget(sessionKey, startedOn)) {
      rememberGone(ctx, sessionKey, startedOn);
      return emptyHistory(ctx, query, startedOn);
    }
    if (again) throw keptMoving();
    return readHistory(ctx, query, true);
  }
  // The key moved to another session while the read was out (a send replaced a deleted one): the
  // answer belongs to the old one, so read the current one instead, once
  if (!stillOn()) {
    if (again) throw keptMoving();
    return readHistory(ctx, query, true);
  }
  ctx.directory.noteSessionId(sessionKey, page.sessionId, startedOn);
  const tail = !cursor || page.windowReset;
  return {
    sessionKey,
    sessionId: page.sessionId,
    messages: page.entries,
    ...(page.olderCursor ? { olderCursor: page.olderCursor } : {}),
    // Only a tail read says whether there is more; a cursor page says it by its cursor
    ...(tail ? { hasMore: page.olderCursor !== null } : {}),
    ...(page.windowReset ? { windowReset: true } : {}),
    ...runInfo(ctx, sessionKey),
  };
}

const history: Handler = async (params, ctx) => {
  const sessionKey = ctx.keys.check(params.sessionKey);
  const limit = optionalInteger(params, 'limit', { min: 1, max: 1000 }) ?? DEFAULT_LIMIT;
  const maxBytes = Math.min(optionalInteger(params, 'maxBytes', { min: 1 }) ?? DEFAULT_PAGE_BYTES, MAX_PAGE_BYTES);
  const maxChars = optionalInteger(params, 'maxChars', { min: 1, max: 500_000 }) ?? DEFAULT_MAX_CHARS;
  const rawCursor = optionalString(params, 'cursor', { maxLength: 4096 });
  const cursor = rawCursor ? decodeCursor(rawCursor) : null;
  if (rawCursor && !cursor) throw invalidRequest('cursor is not valid');
  const query = { sessionKey, limit, maxBytes, maxChars, cursor };
  // After a restart a run's earlier text comes back from Hermes' replay: until it has, the answer
  // would show less of the run than a tab already saw
  if (!(await ctx.runs.restored(sessionKey))) {
    throw new MethodError(ErrorCodes.UNAVAILABLE, 'the run in this conversation is still being restored after a restart; read it again', { retryable: true });
  }
  return hooked(ctx, query, await readHistory(ctx, query));
};

const abort: Handler = async (params, ctx) => {
  const sessionKey = ctx.keys.check(params.sessionKey);
  const runId = optionalString(params, 'runId', { maxLength: MAX_KEY_LENGTH });
  return ctx.runs.abort({ sessionKey, runId });
};

const messageGet: Handler = async (params, ctx) => {
  const sessionKey = ctx.keys.check(params.sessionKey);
  const messageId = requiredString(params, 'messageId', { maxLength: 64 });
  const maxChars = optionalInteger(params, 'maxChars', { min: 1, max: 8_000_000 }) ?? DEFAULT_WHOLE_CHARS;
  const notFound = { ok: false, unavailableReason: 'not_found' };
  const rowId = rowIdOf(messageId);
  if (rowId === null) return notFound;
  const entry = ctx.keys.owns(sessionKey) ? await ctx.directory.resolve(sessionKey) : null;
  if (!entry?.sessionId) return notFound;
  let found;
  try {
    found = await ctx.hermes.sessions.message(entry.sessionId, rowId);
  } catch (err) {
    if (err instanceof HermesError && err.status === 404) return notFound;
    throw err;
  }
  const message = mapRow(found.row, { maxChars, bindings: bindingsFor(ctx.state, sessionKey) });
  return message ? { ok: true, message } : { ok: false, unavailableReason: 'not_visible' };
};

export const group = defineGroup({
  name: 'chat',
  handlers: {
    'chat.send': send,
    'chat.history': history,
    'chat.abort': abort,
    'chat.message.get': messageGet,
  },
  // `sessions.changed` (phase `message`) is the nudge after every run end (core/runManager.ts)
  events: ['chat', 'agent', 'sessions.changed'],
});
