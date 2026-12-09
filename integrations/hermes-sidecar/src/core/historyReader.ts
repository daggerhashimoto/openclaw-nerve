/**
 * One `chat.history` page read from Hermes: the newest entries before a cursor that fit `limit`
 * and the byte budget, walking back through as many Hermes pages as that takes (bounded), with
 * the cursor to the page before them. See mapping/paging.ts for the cursor.
 *
 * A cursor that no longer fits the conversation (another session id, a row it names is gone, or
 * Hermes refuses its cursor) gets a fresh tail with `windowReset`, which Nerve takes as "the
 * conversation changed under a cursor read" (src/types.ts ChatHistoryResponse).
 */
import { HermesError } from '../hermes/http.js';
import { HERMES_PAGE_MAX, type SessionsApi } from '../hermes/sessions.js';
import type { HermesMessageRow, HermesMessagesPage } from '../hermes/types.js';
import { encodeCursor, PageBudget, utf8Bytes, type PageCursor } from '../mapping/paging.js';
import { mapRow, type Bindings, type TranscriptEntry } from '../mapping/transcript.js';

export interface HistoryReadInput {
  sessionId: string;
  limit: number;
  maxBytes: number;
  maxChars: number;
  cursor: PageCursor | null;
  /** Called with each page of rows read: binds what it can and returns the bindings to map with. */
  bindingsFor(rows: readonly HermesMessageRow[]): Bindings;
}

export interface HistoryReadResult {
  /** The Hermes session (live tip) the rows came from. */
  sessionId: string;
  entries: TranscriptEntry[];
  /** The cursor to the page before these entries; null at the start of the conversation. */
  olderCursor: string | null;
  windowReset: boolean;
}

/** Hermes pages one read may walk once it has an entry; more only to find a first entry. */
const SOFT_FETCHES = 4;
const HARD_FETCHES = 12;
/** Extra rows fetched with the tail, for rows appended since the cursor was made. */
const TAIL_MARGIN = 50;

export async function readHistoryPage(sessions: SessionsApi, input: HistoryReadInput): Promise<HistoryReadResult> {
  const reset = async (): Promise<HistoryReadResult> => ({ ...(await readHistoryPage(sessions, { ...input, cursor: null })), windowReset: true });
  const { cursor } = input;
  if (cursor && cursor.sid !== input.sessionId) return reset();

  const budget = new PageBudget<TranscriptEntry>(input.limit, input.maxBytes);
  let hc = cursor?.hc ?? null;
  let before = cursor?.before ?? null;
  let skip = cursor?.skip ?? 0;
  let resolvedId = input.sessionId;
  let fetches = 0;

  const fetch = async (limit: number): Promise<HermesMessagesPage | null> => {
    fetches += 1;
    try {
      return await sessions.messages(input.sessionId, { limit, beforeCursor: hc });
    } catch (err) {
      // Hermes refuses a cursor it cannot read (api_server_store.py:84 invalid_pagination)
      if (hc !== null && err instanceof HermesError && err.status === 400) return null;
      throw err;
    }
  };

  const done = (next: PageCursor | null): HistoryReadResult => ({
    sessionId: resolvedId,
    entries: budget.oldestFirst(),
    olderCursor: next ? encodeCursor(next) : null,
    windowReset: false,
  });

  for (;;) {
    const need = input.limit - budget.count;
    const margin = hc === null && before !== null ? TAIL_MARGIN : 8;
    let fetchLimit = Math.min(HERMES_PAGE_MAX, skip + need + margin);
    let page = await fetch(fetchLimit);
    if (!page) return reset();
    if (cursor && fetches === 1 && page.sessionId !== cursor.sid) return reset();
    resolvedId = page.sessionId;

    let rows = page.rows;
    if (before !== null) {
      let at = rows.findIndex((row) => row.id === before);
      if (at < 0 && fetchLimit < HERMES_PAGE_MAX && page.nextCursor !== null) {
        fetchLimit = HERMES_PAGE_MAX;
        page = await fetch(fetchLimit);
        if (!page) return reset();
        rows = page.rows;
        at = rows.findIndex((row) => row.id === before);
      }
      if (at < 0) return reset();
      rows = rows.slice(0, at);
    }
    const above = page.rows.length - rows.length;
    const bindings = input.bindingsFor(page.rows);

    let walked = 0;
    let oldest: number | null = before;
    for (let i = rows.length - 1; i >= 0; i--) {
      const entry = mapRow(rows[i], { maxChars: input.maxChars, bindings });
      if (entry && !budget.offer(entry, utf8Bytes(entry))) {
        return done({ sid: resolvedId, hc, before: oldest, skip: above + walked });
      }
      oldest = rows[i].id;
      walked += 1;
    }

    // The window is walked to its oldest row
    if (page.nextCursor === null) return done(null);
    hc = page.nextCursor;
    before = null;
    skip = 0;
    const enough = budget.full || fetches >= SOFT_FETCHES;
    if ((enough && budget.count > 0) || fetches >= HARD_FETCHES) {
      return done({ sid: resolvedId, hc, before: null, skip: 0 });
    }
  }
}
