/**
 * Rows chat.history cut short, and how they are read whole. `chat.message.get` reads one entry
 * whole, as the Control UI does, and the row keeps the entry's own transcript id.
 *
 * - A placeholder. The gateway bounds each page, and an oversized entry comes back as a reference:
 *   its text is `[chat.history omitted: message too large]`. Without a read the row shows the
 *   placeholder, and the images the entry held (the likely reason it was too large) never show.
 *   The newest few are read whole with every history read.
 * - A message whose words were cut. chat.history cuts every text field to `maxChars` (8000 by
 *   default), ends it with `...(truncated)...`, and flags the entry `truncated` with the reason
 *   `display-cap` and no `truncatedField`. Its row shows the start with "Show more" (see
 *   `withCutShort` in loadHistory), and the reader asks for the rest (`readWholeMessage`). A message
 *   read whole stays whole on later reads of the session: they hand back the cut copy again.
 *
 * Rows flagged `display-cap` for tool output (`truncatedField` `activity` or `details`) are common
 * and ordinary, and are left alone: the tool row shows a summary of them anyway.
 */
import type { ChatMessage } from '@/types';
import { extractText } from '@/utils/helpers';

type RpcFn = (method: string, params: Record<string, unknown>) => Promise<unknown>;

/** The most rows one history read recovers: each recovery is a full-size read of an oversized entry. */
const MAX_RECOVERED_ROWS = 8;
/** Recovered entries kept for later reads of the same session, which would otherwise fetch them again. */
const CACHE_LIMIT = 24;
/** Messages the reader asked to read whole, kept so later reads of the session show them whole too. */
const EXPANDED_LIMIT = 64;
/** How long an entry the gateway could not return is left alone before it is asked for again. */
const MISS_TTL_MS = 2 * 60_000;

const PLACEHOLDER = '[chat.history omitted: message too large]';
/** What chat.history puts at the end of a text field it cut to `maxChars`. */
export const CUT_MARKER = '...(truncated)...';

const recovered = new Map<string, ChatMessage>();
const misses = new Map<string, number>();
const expanded = new Map<string, ChatMessage>();

function isPlaceholder(message: ChatMessage): boolean {
  return extractText(message).trim() === PLACEHOLDER;
}

/** The words of a message: its text, its string content, and its text blocks. Tool blocks are not words. */
function proseOf(message: ChatMessage): string[] {
  const prose: string[] = [];
  if (typeof message.content === 'string') prose.push(message.content);
  else if (Array.isArray(message.content)) {
    for (const block of message.content) {
      if (block?.type === 'text' && typeof block.text === 'string') prose.push(block.text);
    }
  }
  if (typeof message.text === 'string') prose.push(message.text);
  return prose;
}

/** Rows whose words are read: replies, prompts, and `custom` rows (a subagent's completion report). */
const PROSE_ROLES = new Set(['assistant', 'user', 'custom']);

/** A reply, prompt or report whose words chat.history cut, not one whose tool output it cut. */
export function isCutShort(message: ChatMessage): boolean {
  const meta = message.__openclaw;
  if (!meta?.id || !meta.truncated || meta.truncatedField !== undefined) return false;
  if (meta.reason !== undefined && meta.reason !== 'display-cap') return false;
  if (!PROSE_ROLES.has(message.role)) return false;
  return proseOf(message).some((text) => text.trimEnd().endsWith(CUT_MARKER));
}

function isEntry(value: unknown): value is ChatMessage {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.role === 'string' && (typeof entry.content === 'string' || Array.isArray(entry.content));
}

/** The entry in a `chat.message.get` answer: wrapped in `message`, or the entry itself. */
function entryOf(answer: unknown): ChatMessage | null {
  if (!answer || typeof answer !== 'object') return null;
  const wrapped = (answer as { message?: unknown }).message;
  const entry = isEntry(wrapped) ? wrapped : isEntry(answer) ? answer : null;
  // The placeholder again, cut again, or the gateway says it is unavailable: the reference is all there is
  return entry && !isPlaceholder(entry) && !isCutShort(entry) ? entry : null;
}

/** The recovered entry in the reference's place: the reference's transcript metadata (id, position, run) wins, so the row is the same row. */
function inPlaceOf(reference: ChatMessage, entry: ChatMessage): ChatMessage {
  return {
    ...entry,
    __openclaw: { ...entry.__openclaw, ...reference.__openclaw, truncated: undefined, reason: undefined, truncatedField: undefined },
  };
}

function keyOf(sessionKey: string, sessionId: string | undefined, reference: ChatMessage): string {
  return `${sessionKey}\u0000${sessionId ?? ''}\u0000${reference.__openclaw!.id!}`;
}

function remember(cache: Map<string, ChatMessage>, key: string, entry: ChatMessage, limit: number): void {
  cache.delete(key);
  cache.set(key, entry);
  if (cache.size > limit) cache.delete(cache.keys().next().value as string);
}

async function recover(
  rpc: RpcFn,
  sessionKey: string,
  sessionId: string | undefined,
  reference: ChatMessage,
): Promise<ChatMessage> {
  const messageId = reference.__openclaw!.id!;
  const cacheKey = keyOf(sessionKey, sessionId, reference);
  const cached = recovered.get(cacheKey);
  if (cached) return inPlaceOf(reference, cached);
  const missedAt = misses.get(cacheKey);
  if (missedAt !== undefined && Date.now() - missedAt < MISS_TTL_MS) return reference;
  try {
    const entry = entryOf(await rpc('chat.message.get', { sessionKey, messageId, ...(sessionId ? { sessionId } : {}) }));
    if (entry) {
      remember(recovered, cacheKey, entry, CACHE_LIMIT);
      return inPlaceOf(reference, entry);
    }
  } catch {
    // An older gateway has no such method, or the entry is gone
  }
  // The reference stays; do not ask again on every read
  misses.set(cacheKey, Date.now());
  if (misses.size > CACHE_LIMIT * 4) misses.delete(misses.keys().next().value as string);
  return reference;
}

/**
 * `messages` from a chat.history read, with each placeholder row (the newest few) read whole
 * through chat.message.get, and each cut message the reader already read whole put back whole.
 * A row that cannot be read stays as the gateway sent it.
 */
export async function withWholeRows(
  rpc: RpcFn,
  sessionKey: string,
  sessionId: string | undefined,
  messages: ChatMessage[],
): Promise<ChatMessage[]> {
  const wanted = new Set<ChatMessage>();
  let reread = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message.__openclaw?.id) continue;
    if (wanted.size < MAX_RECOVERED_ROWS && isPlaceholder(message)) wanted.add(message);
    else if (!reread && isCutShort(message) && expanded.has(keyOf(sessionKey, sessionId, message))) reread = true;
  }
  if (wanted.size === 0 && !reread) return messages;
  const whole = new Map<ChatMessage, ChatMessage>(await Promise.all(
    [...wanted].map(async (reference) => [reference, await recover(rpc, sessionKey, sessionId, reference)] as const),
  ));
  return messages.map((message) => {
    const recoveredRow = whole.get(message);
    if (recoveredRow) return recoveredRow;
    const read = isCutShort(message) ? expanded.get(keyOf(sessionKey, sessionId, message)) : undefined;
    return read ? inPlaceOf(message, read) : message;
  });
}

/**
 * Read a cut message whole, when the reader asks for the rest of it. The entry in its place, with
 * the reference's transcript metadata; later history reads of the session put it back whole. Throws
 * when the gateway cannot give it whole, so the reader can be told and ask again.
 */
export async function readWholeMessage(
  rpc: RpcFn,
  sessionKey: string,
  sessionId: string | undefined,
  reference: ChatMessage,
): Promise<ChatMessage> {
  const messageId = reference.__openclaw?.id;
  if (!messageId) throw new Error('This message has no transcript id');
  const cacheKey = keyOf(sessionKey, sessionId, reference);
  const cached = expanded.get(cacheKey);
  if (cached) return inPlaceOf(reference, cached);
  const answer = await rpc('chat.message.get', { sessionKey, messageId, ...(sessionId ? { sessionId } : {}) });
  const entry = entryOf(answer);
  if (!entry) {
    const reason = (answer as { unavailableReason?: unknown } | null)?.unavailableReason;
    throw new Error(typeof reason === 'string' ? `The gateway could not return it (${reason.replace(/_/g, ' ')})` : 'The gateway could not return it');
  }
  remember(expanded, cacheKey, entry, EXPANDED_LIMIT);
  return inPlaceOf(reference, entry);
}

/** Forget recovered and expanded entries for a single session key (e.g. on reset). */
export function clearSessionRecoveredRows(sessionKey: string): void {
  const prefix = `${sessionKey}\u0000`;
  for (const key of recovered.keys()) {
    if (key.startsWith(prefix)) recovered.delete(key);
  }
  for (const key of misses.keys()) {
    if (key.startsWith(prefix)) misses.delete(key);
  }
  for (const key of expanded.keys()) {
    if (key.startsWith(prefix)) expanded.delete(key);
  }
}

/** Forget recovered and expanded entries (reconnect or tests). */
export function clearRecoveredRows(): void {
  recovered.clear();
  misses.clear();
  expanded.clear();
}
