/**
 * `sessions_history`: a session's transcript, read as OpenClaw 2026.12.2's tool reads it
 * (`createSessionsHistoryTool`): `chat.history` through `ctx.invoke`, then
 *
 * - tool results left out unless `includeTools` (calls stay); `conversationOnly` also takes out
 *   tool-call blocks and empty thinking;
 * - every visible text field cut at `maxChars` (4000 by default), by `chat.history` itself;
 * - `details`, `usage` and `cost` taken off each message;
 * - the whole result kept within 80 KiB: a window that does not fit is read again with a smaller
 *   `limit` (`droppedMessages`), and a single message that still does not fit is replaced by a
 *   placeholder.
 *
 * Nerve reads `messages` (server/routes/kanban.ts readPrimaryChildMessages, `limit: 3`) for the
 * reply that ended a child's run: the last assistant message, marked `__openclaw.runTerminal` (the
 * chat core marks the reply that ended a run it started) or stopped with `stopReason: 'stop'`
 * (Hermes writes `finish_reason: "stop"` on a turn's last reply, test/fixtures/messages-default.json,
 * and mapping/transcript.ts maps it).
 *
 * Not supported, refused by name: `offset`, `messageId` and `sessionId` (the sidecar pages by
 * cursor only), and `pendingBefore` (the sidecar keeps no pending-input rows).
 */
import { MAX_SESSION_KEY_LENGTH } from '../mapping/sessionKeys.js';
import type { ToolHandler } from './invoke.js';
import { booleanArg, integerArg, jsonResult, refuseArgs, shown, stringArg, targetKey } from './results.js';

/** OpenClaw's SESSIONS_HISTORY_MAX_BYTES: the whole result, as JSON. */
export const HISTORY_MAX_BYTES = 81_920;
/** OpenClaw's SESSIONS_HISTORY_TEXT_MAX_CHARS: a visible text field, unless `maxChars` says otherwise. */
export const HISTORY_TEXT_MAX_CHARS = 4_000;
/** The window read when no `limit` is given, and the most `chat.history` reads. */
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1_000;
const MAX_CURSOR_LENGTH = 4_096;
/** Reads one call makes before it settles for placeholders (each read at most halves the window). */
const MAX_READS = 12;

export const OMITTED_TEXT = '[sessions_history omitted: message too large]';

type Message = Record<string, unknown>;

function isRecord(value: unknown): value is Message {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** OpenClaw's stripToolMessages: tool results go, the calls stay in the assistant messages. */
export function withoutToolResults(messages: readonly unknown[]): unknown[] {
  return messages.filter((message) => !isRecord(message) || (message.role !== 'toolResult' && message.role !== 'tool'));
}

function emptyThinking(block: Message): boolean {
  if (block.type !== 'thinking') return false;
  const text = typeof block.thinking === 'string' ? block.thinking : typeof block.text === 'string' ? block.text : '';
  return text.trim() === '';
}

/**
 * One message as the tool returns it: without `details`, `usage` and `cost`, and for
 * `conversationOnly` without tool-call blocks and empty thinking. `truncated` says whether a text
 * field was cut (`__openclaw.truncated`, set where `chat.history` cut it).
 */
export function cleanMessage(message: unknown, options: { conversationOnly: boolean }): { message: unknown; truncated: boolean } {
  if (!isRecord(message)) return { message, truncated: false };
  const out: Message = { ...message };
  delete out.details;
  delete out.usage;
  delete out.cost;
  if (options.conversationOnly && Array.isArray(out.content)) {
    out.content = out.content.filter((block) => !isRecord(block) || (block.type !== 'toolCall' && !emptyThinking(block)));
  }
  const meta = isRecord(out.__openclaw) ? out.__openclaw : null;
  return { message: out, truncated: meta?.truncated === true };
}

/**
 * A message too big to show, as a placeholder. Besides OpenClaw's fields it keeps what says a run
 * ended on this message (`stopReason`, `__openclaw.runId`, `__openclaw.runTerminal`): Nerve's Kanban
 * poller reads them to tell a finished run from one still going (server/routes/kanban.ts
 * endsWithFinalReply), and a run whose last reply is long must still read as finished.
 */
export function placeholder(message: unknown): Message {
  const m = isRecord(message) ? message : {};
  const meta = isRecord(m.__openclaw) ? m.__openclaw : {};
  const kept = (value: unknown, max: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= max;
  return {
    role: typeof m.role === 'string' ? m.role : 'assistant',
    ...(typeof m.timestamp === 'number' ? { timestamp: m.timestamp } : {}),
    content: OMITTED_TEXT,
    ...(kept(m.stopReason, 64) ? { stopReason: m.stopReason } : {}),
    __openclaw: {
      ...(kept(meta.id, 128) ? { id: meta.id } : {}),
      ...(kept(meta.runId, 512) ? { runId: meta.runId } : {}),
      ...(meta.runTerminal === true ? { runTerminal: true } : {}),
      truncated: true,
      reason: 'oversized',
    },
  };
}

/** Sets `bytes` to the size of the whole result as JSON, `bytes` included (OpenClaw's measureHistoryPayload). */
export function measure(details: Message): number {
  details.bytes = 0;
  const base = Buffer.byteLength(JSON.stringify(details), 'utf8') - 1;
  let bytes = base + 1;
  while (bytes !== base + String(bytes).length) bytes = base + String(bytes).length;
  details.bytes = bytes;
  return bytes;
}

export const sessionsHistory: ToolHandler = async (args, ctx, call) => {
  refuseArgs('sessions_history', args, ['offset', 'messageId', 'sessionId', 'pendingBefore']);
  const requested = stringArg(args, 'sessionKey', { maxLength: MAX_SESSION_KEY_LENGTH, required: true })!;
  let limit = integerArg(args, 'limit', { min: 1, max: MAX_LIMIT }) ?? DEFAULT_LIMIT;
  const maxChars = integerArg(args, 'maxChars', { min: 1, max: 64_000 }) ?? HISTORY_TEXT_MAX_CHARS;
  const conversationOnly = booleanArg(args, 'conversationOnly') === true;
  const includeTools = !conversationOnly && booleanArg(args, 'includeTools') === true;
  const cursor = stringArg(args, 'cursor', { maxLength: MAX_CURSOR_LENGTH });
  const key = targetKey(ctx, requested, call.sessionKey);
  // One sidecar fronts one agent: another agent's session is not one it can read
  if (!ctx.keys.owns(key)) {
    return jsonResult({ status: 'error', error: `Session not found: ${shown(key)} (use the full sessionKey from sessions_list)` });
  }

  let first: number | null = null;
  for (let read = 1; ; read += 1) {
    const answer = await ctx.invoke('chat.history', { sessionKey: key, limit, maxChars, ...(cursor ? { cursor } : {}) }) as Message | null;
    const all = Array.isArray(answer?.messages) ? answer.messages : [];
    const kept = includeTools ? all : withoutToolResults(all);
    const cleaned = kept.map((message) => cleanMessage(message, { conversationOnly }));
    first ??= kept.length;
    const dropped = kept.length < first;
    const contentTruncated = cleaned.some((c) => c.truncated);
    const olderCursor = typeof answer?.olderCursor === 'string' ? answer.olderCursor : undefined;
    // A tail read says whether older messages exist; a cursor read says it by its next cursor
    const hasMore = cursor ? Boolean(olderCursor) : answer?.hasMore === true;
    const details: Message = {
      sessionKey: key,
      messages: cleaned.map((c) => c.message),
      truncated: dropped || contentTruncated,
      droppedMessages: dropped,
      contentTruncated,
      contentRedacted: false,
      bytes: 0,
      ...(answer?.windowReset === true ? { windowReset: true } : {}),
      hasMore,
      ...(olderCursor ? { olderCursor } : {}),
    };
    const bytes = measure(details);
    if (bytes <= HISTORY_MAX_BYTES) return jsonResult(details);
    if (limit > 1 && all.length > 0 && read < MAX_READS) {
      // As OpenClaw does: half the window at most, or as many as the budget should hold
      limit = Math.max(1, Math.min(Math.floor(limit / 2), Math.floor((all.length * HISTORY_MAX_BYTES) / bytes)));
      continue;
    }
    details.messages = kept.map(placeholder);
    details.truncated = true;
    details.droppedMessages = true;
    details.contentTruncated = true;
    if (measure(details) <= HISTORY_MAX_BYTES) return jsonResult(details);
    return jsonResult({ status: 'error', error: 'Session history metadata exceeds the 80 KiB result limit.' });
  }
};
