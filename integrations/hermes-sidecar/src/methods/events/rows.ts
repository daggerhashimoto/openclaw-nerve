/**
 * Which rows of a session's head page are new since a cursor (HS-07).
 *
 * Hermes has no "rows since" query over HTTP (no push and no since-cursor; only per-run streams).
 * The sidecar reads the newest rows of a watched session instead (`order=latest`, oldest first,
 * api_server_store.py:99-152) and keeps, per session, the highest row id it has handed out.
 *
 * Row ids are integers that only grow, shared by every session (as captured from Hermes v1.0.0 at
 * commit 2e0157dd on 2026-12-09), and Hermes writes a turn's rows as it goes: the prompt before
 * the first model call (agent/turn_context.py:1205-1219 `_persist_turn_start`), and each tool
 * call and result before `tool.completed` is sent (agent/tool_executor.py:1188-1193). So the rows
 * after the cursor, in id order, are the rows stored since the last read.
 *
 * The cursor row must still be there. When it is not, the rows before it were rewritten: an
 * in-place compaction archives them and writes the active transcript again under new ids
 * (hermes_cli/config_defaults.py:668-672), a rotation moves the conversation to a new session id,
 * and an undo removes the last turn. Handing out the rewritten copies would show a turn twice, so
 * that case, and a gap larger than one read, is reported as such: the caller sends a "read again"
 * notice instead of rows.
 */
import type { HermesMessageRow } from '../../hermes/types.js';

export type HeadOutcome =
  /** Rows newer than the cursor, oldest first (maybe none), and the cursor after them. */
  | { kind: 'rows'; rows: HermesMessageRow[]; cursor: number }
  /** The rows up to the cursor changed (compaction, rotation, undo): read the transcript again. */
  | { kind: 'rewritten'; cursor: number }
  /** More new rows than one read may hand out: read the transcript again. */
  | { kind: 'overflow'; cursor: number };

/** The highest row id of a page, or `fallback` for an empty one. */
export function headOf(rows: readonly HermesMessageRow[], fallback = 0): number {
  let head = fallback;
  for (const row of rows) if (row.id > head) head = row.id;
  return head;
}

/**
 * The rows of a head page after `cursor`. `cursor` 0 means every row of the session is new (it had
 * no rows, or did not exist, when the watch began). `hasMore` is the page's `has_more`: older rows
 * exist than the page holds. At most `maxRows` rows are handed out; more is an overflow.
 */
export function rowsAfter(
  page: { rows: readonly HermesMessageRow[]; hasMore: boolean },
  cursor: number,
  maxRows: number,
): HeadOutcome {
  const rows = [...page.rows].sort((a, b) => a.id - b.id);
  const head = headOf(rows, cursor);
  if (cursor === 0) {
    // A new session: the page must hold all of it
    if (page.hasMore || rows.length > maxRows) return { kind: 'overflow', cursor: head };
    return { kind: 'rows', rows, cursor: head };
  }
  const fresh = rows.filter((row) => row.id > cursor);
  if (rows.some((row) => row.id === cursor)) {
    if (fresh.length > maxRows) return { kind: 'overflow', cursor: head };
    return { kind: 'rows', rows: fresh, cursor: head };
  }
  // The cursor row is gone although the page reaches back past it (or holds the whole session)
  if (!page.hasMore || rows.some((row) => row.id < cursor)) {
    return { kind: 'rewritten', cursor: headOf(rows, 0) };
  }
  // Every row in the page is newer and older ones exist: more new rows than one read holds
  return { kind: 'overflow', cursor: head };
}
