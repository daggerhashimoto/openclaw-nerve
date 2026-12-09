/**
 * The chat core: `chat.send`, `chat.history`, `chat.abort`, `chat.message.get`.
 *
 * Params follow ChatSendParams, ChatHistoryParams, ChatAbortParams and ChatMessageGetParams in
 * @openclaw/gateway-protocol 2026.12.2, as Nerve sends them (src/features/chat/operations/
 * sendMessage.ts, historyPaging.ts, oversizedRows.ts; src/contexts/ChatContext.tsx).
 */
import { bindingsFor, bindPrompts } from '../core/bindings.js';
import { readHistoryPage, type HistoryReadResult } from '../core/historyReader.js';
import { isSessionGone } from '../core/sessionDirectory.js';
import { HermesError } from '../hermes/http.js';
import { decodeCursor } from '../mapping/paging.js';
import { mapRow, rowIdOf } from '../mapping/transcript.js';
import { invalidRequest } from '../protocol/frames.js';
import { optionalInteger, optionalString, requiredString } from '../protocol/params.js';
import { defineGroup, type Handler } from './context.js';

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

const history: Handler = async (params, ctx) => {
  const sessionKey = ctx.keys.check(params.sessionKey);
  const limit = optionalInteger(params, 'limit', { min: 1, max: 1000 }) ?? DEFAULT_LIMIT;
  const maxBytes = Math.min(optionalInteger(params, 'maxBytes', { min: 1 }) ?? DEFAULT_PAGE_BYTES, MAX_PAGE_BYTES);
  const maxChars = optionalInteger(params, 'maxChars', { min: 1, max: 500_000 }) ?? DEFAULT_MAX_CHARS;
  const rawCursor = optionalString(params, 'cursor', { maxLength: 4096 });
  const cursor = rawCursor ? decodeCursor(rawCursor) : null;
  if (rawCursor && !cursor) throw invalidRequest('cursor is not valid');

  const running = ctx.runs.isBusy(sessionKey);
  const snapshot = ctx.runs.snapshot(sessionKey);
  const runInfo = {
    sessionInfo: { hasActiveRun: running, ...(running ? { status: 'running' } : {}) },
    ...(snapshot ? { inFlightRun: snapshot } : {}),
  };
  const entry = ctx.keys.owns(sessionKey) ? await ctx.directory.resolve(sessionKey) : null;
  if (!entry?.sessionId) {
    return { sessionKey, messages: [], ...(cursor ? {} : { hasMore: false }), ...runInfo };
  }

  let page: HistoryReadResult;
  try {
    page = await readHistoryPage(ctx.hermes.sessions, {
      sessionId: entry.sessionId,
      limit,
      maxBytes,
      maxChars,
      cursor,
      bindingsFor: (rows) => {
        bindPrompts(ctx.state, sessionKey, rows);
        return bindingsFor(ctx.state, sessionKey);
      },
    });
  } catch (err) {
    // Deleted in Hermes (its own app, its CLI): the conversation is empty now, as a reset one is
    if (!isSessionGone(err)) throw err;
    ctx.directory.forget(sessionKey);
    return { sessionKey, messages: [], ...(cursor ? { windowReset: true } : {}), hasMore: false, ...runInfo };
  }
  ctx.directory.noteSessionId(sessionKey, page.sessionId);
  const tail = !cursor || page.windowReset;
  return {
    sessionKey,
    sessionId: page.sessionId,
    messages: page.entries,
    ...(page.olderCursor ? { olderCursor: page.olderCursor } : {}),
    // Only a tail read says whether there is more; a cursor page says it by its cursor
    ...(tail ? { hasMore: page.olderCursor !== null } : {}),
    ...(page.windowReset ? { windowReset: true } : {}),
    ...runInfo,
  };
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
