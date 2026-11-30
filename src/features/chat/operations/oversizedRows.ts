/**
 * Rows chat.history replaced with a placeholder. The gateway bounds each page, and an oversized
 * entry comes back as a reference: its text is `[chat.history omitted: message too large]`, and
 * it keeps the entry's own transcript id. `chat.message.get` reads one entry whole, as the Control
 * UI does. Without this the row shows the placeholder, and the images the entry held (the likely
 * reason it was too large) never show.
 *
 * Only the placeholder is recovered. Rows flagged `truncated` with the reason `display-cap` (long tool
 * output) are common and ordinary, and are left alone.
 */
import type { ChatMessage } from '@/types';
import { extractText } from '@/utils/helpers';

type RpcFn = (method: string, params: Record<string, unknown>) => Promise<unknown>;

/** The most rows one history read recovers: each recovery is a full-size read of an oversized entry. */
const MAX_RECOVERED_ROWS = 8;
/** Recovered entries kept for later reads of the same session, which would otherwise fetch them again. */
const CACHE_LIMIT = 24;
/** How long an entry the gateway could not return is left alone before it is asked for again. */
const MISS_TTL_MS = 2 * 60_000;

const PLACEHOLDER = '[chat.history omitted: message too large]';

const recovered = new Map<string, ChatMessage>();
const misses = new Map<string, number>();

function isPlaceholder(message: ChatMessage): boolean {
  return extractText(message).trim() === PLACEHOLDER;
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
  // The placeholder again, or the gateway says it is unavailable: the reference is all there is
  return entry && !isPlaceholder(entry) ? entry : null;
}

/** The recovered entry in the reference's place: the reference's transcript metadata (id, position, run) wins, so the row is the same row. */
function inPlaceOf(reference: ChatMessage, entry: ChatMessage): ChatMessage {
  return {
    ...entry,
    __openclaw: { ...entry.__openclaw, ...reference.__openclaw, truncated: undefined, reason: undefined },
  };
}

async function recover(
  rpc: RpcFn,
  sessionKey: string,
  sessionId: string | undefined,
  reference: ChatMessage,
): Promise<ChatMessage> {
  const messageId = reference.__openclaw!.id!;
  const cacheKey = `${sessionKey}\u0000${messageId}`;
  const cached = recovered.get(cacheKey);
  if (cached) return inPlaceOf(reference, cached);
  const missedAt = misses.get(cacheKey);
  if (missedAt !== undefined && Date.now() - missedAt < MISS_TTL_MS) return reference;
  try {
    const entry = entryOf(await rpc('chat.message.get', { sessionKey, messageId, ...(sessionId ? { sessionId } : {}) }));
    if (entry) {
      recovered.set(cacheKey, entry);
      if (recovered.size > CACHE_LIMIT) recovered.delete(recovered.keys().next().value as string);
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
 * through chat.message.get. A row that cannot be read stays as the gateway sent it.
 */
export async function withWholeRows(
  rpc: RpcFn,
  sessionKey: string,
  sessionId: string | undefined,
  messages: ChatMessage[],
): Promise<ChatMessage[]> {
  const wanted = new Set<ChatMessage>();
  for (let i = messages.length - 1; i >= 0 && wanted.size < MAX_RECOVERED_ROWS; i--) {
    if (messages[i].__openclaw?.id && isPlaceholder(messages[i])) wanted.add(messages[i]);
  }
  if (wanted.size === 0) return messages;
  const whole = new Map<ChatMessage, ChatMessage>(await Promise.all(
    [...wanted].map(async (reference) => [reference, await recover(rpc, sessionKey, sessionId, reference)] as const),
  ));
  return messages.map((message) => whole.get(message) ?? message);
}

/** Forget recovered entries (tests). */
export function clearRecoveredRows(): void {
  recovered.clear();
  misses.clear();
}
