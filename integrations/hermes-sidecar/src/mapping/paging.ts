/**
 * `chat.history` paging over Hermes' count-based pages, with a UTF-8 byte budget.
 *
 * Hermes pages by row count with an opaque `before_cursor` (gateway/platforms/api_server_store.py:
 * 99-152). OpenClaw pages by `limit` and `maxBytes`, and a page always holds at least one entry
 * (src/test/sim/gatewaySim.ts historyPage). When the budget cuts a Hermes page short, the next
 * page must start right before the last entry handed out, which no Hermes cursor names. So the
 * sidecar's cursor wraps the Hermes cursor of the window it was reading (`hc`, null for the tail)
 * and the id of the oldest Hermes row already handed out from that window (`before`). Reading
 * the page before it fetches that window again and takes only the rows older than `before`.
 *
 * The budget counts what `JSON.stringify(messages)` would be: the entries, the commas between
 * them and the brackets.
 */

export interface PageCursor {
  /** The Hermes session (live tip) the cursor was made for. */
  sid: string;
  /** Hermes' `before_cursor` of the window; null for the tail window. */
  hc: string | null;
  /** The oldest row of that window already handed out; null when none was. */
  before: number | null;
  /** How many rows of the window were walked: sizes the next fetch. */
  skip: number;
}

const PREFIX = 'hs1.';
const MAX_CURSOR_LENGTH = 4096;

export function encodeCursor(cursor: PageCursor): string {
  return PREFIX + Buffer.from(JSON.stringify([cursor.sid, cursor.hc, cursor.before, cursor.skip]), 'utf8').toString('base64url');
}

/** The cursor in a client's `cursor` param, or null when it is not one of ours. */
export function decodeCursor(text: string): PageCursor | null {
  if (text.length > MAX_CURSOR_LENGTH || !text.startsWith(PREFIX)) return null;
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(text.slice(PREFIX.length), 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!Array.isArray(value) || value.length !== 4) return null;
  const [sid, hc, before, skip] = value as unknown[];
  if (typeof sid !== 'string' || sid.length === 0 || sid.length > 512) return null;
  if (hc !== null && (typeof hc !== 'string' || hc.length === 0 || hc.length > 2048)) return null;
  if (before !== null && (typeof before !== 'number' || !Number.isSafeInteger(before) || before < 1)) return null;
  if (typeof skip !== 'number' || !Number.isInteger(skip) || skip < 0 || skip > 100_000) return null;
  return { sid, hc: hc as string | null, before: before as number | null, skip };
}

export function utf8Bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/**
 * A page being filled newest-first within `limit` entries and `maxBytes`: the first entry is
 * always taken, every other only if it fits.
 */
export class PageBudget<T> {
  private readonly items: T[] = [];
  private bytes = 2; // "[" and "]"
  private readonly limit: number;
  private readonly maxBytes: number;

  constructor(limit: number, maxBytes: number) {
    this.limit = limit;
    this.maxBytes = maxBytes;
  }

  get full(): boolean {
    return this.items.length >= this.limit;
  }

  get count(): number {
    return this.items.length;
  }

  /** Take an entry of `size` bytes if it fits; false means the page is done. */
  offer(item: T, size: number): boolean {
    if (this.full) return false;
    const cost = size + (this.items.length > 0 ? 1 : 0);
    if (this.items.length > 0 && this.bytes + cost > this.maxBytes) return false;
    this.items.push(item);
    this.bytes += cost;
    return true;
  }

  /** The entries taken, oldest first. */
  oldestFirst(): T[] {
    return [...this.items].reverse();
  }
}
