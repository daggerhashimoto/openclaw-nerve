/**
 * What changed between two reads of Hermes' session list (HS-07).
 *
 * `GET /api/sessions` (gateway/platforms/api_server.py:2518) lists sessions by last activity, up to
 * 200, without hidden, archived and delegate-child sessions (core/sessionDirectory.ts filters the
 * same way for `sessions.list`). Each row carries what tells a change apart (as captured from
 * Hermes v1.0.0 at commit 2e0157dd on 2026-12-09, test/fixtures/events-sessions-list-with-cli.json):
 *
 * - `message_count` and `tool_call_count` grow with every stored row
 *   (persistence/sqlite/conversation/_store/messages.py:310-321 `_bump_session_counters`);
 * - `last_active` is the newest of the session's activity stamp and its newest row
 *   (persistence/sqlite/conversation/_store/sql_common.py:162-173). The activity stamp also moves
 *   during a turn before any row lands, at most about once a minute
 *   (persistence/sqlite/conversation/_store/sessions.py:625-645): a turn is under way;
 * - `title` changes on a rename or when Hermes titles an untitled session; `ended_at` and
 *   `end_reason` when it ends (a CLI close, a fork, a compression rotation).
 *
 * Sessions are compared by lineage root (`_lineage_root_id`, else the id), so a compression
 * rotation is a change to one session rather than a deletion and a creation.
 */
import type { HermesSession } from '../../hermes/types.js';

export interface ListedSession {
  key: string;
  id: string;
  rootId: string;
  title: string | null;
  messages: number;
  tools: number;
  lastActive: number;
  ended: string;
  /**
   * Pinned in Hermes. Hermes appends pins its recency window missed after the window, in start order,
   * so a pin's activity stamp says nothing about where the window ends
   * (persistence/sqlite/conversation/_store/sessions.py:1436-1461).
   */
  pinned: boolean;
}

/** Sessions by lineage root. */
export type ListSnapshot = Map<string, ListedSession>;

export type ListChangeKind =
  /** In the list now, not before. */
  | 'created'
  /** Gone from the list (deleted, hidden or archived): the list is complete, or Hermes said so. */
  | 'deleted'
  /**
   * Not in a list that may be incomplete, though active after its edge: gone, or only skipped
   * (two reads of a list are two queries). Only Hermes can tell: the caller asks it.
   */
  | 'missing'
  /** Renamed, ended, or rotated to a new session id. */
  | 'patched'
  /** Rows were stored. */
  | 'rows'
  /** Only the activity stamp moved: a turn is under way, no row yet. */
  | 'active';

export interface ListChange {
  kind: ListChangeKind;
  key: string;
  rootId: string;
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** A snapshot of the listed sessions, each under the Nerve key `keyFor` gives it (null: leave it out). */
export function snapshotOf(sessions: readonly HermesSession[], keyFor: (session: HermesSession) => string | null): ListSnapshot {
  const out: ListSnapshot = new Map();
  for (const session of sessions) {
    const rootId = session._lineage_root_id || session.id;
    if (out.has(rootId)) continue;
    const key = keyFor(session);
    if (!key) continue;
    out.set(rootId, {
      key,
      id: session.id,
      rootId,
      title: typeof session.title === 'string' ? session.title : null,
      messages: count(session.message_count),
      tools: count(session.tool_call_count),
      lastActive: count(session.last_active),
      ended: `${count(session.ended_at)}|${typeof session.end_reason === 'string' ? session.end_reason : ''}`,
      pinned: session.pinned === true,
    });
  }
  return out;
}

/**
 * The changes from `before` to `after`. `complete` says `after` holds every listed session.
 *
 * Hermes' `has_more` counts only the unpinned rows of its page (gateway/platforms/api_server.py:
 * 2565-2569), while a pin inside its window takes a place of the LIMIT (sessions.py:1411-1412): a
 * list holding a pin can say it is complete and still leave sessions out. So a list with a pin is
 * taken as incomplete whatever it says. A complete list is its own proof: a session not in it has
 * left Hermes' list (`deleted`).
 *
 * On an incomplete list, a session not in it is `missing` when it was active after the window's
 * edge, and nothing otherwise (it may only have aged out). That is no proof it is gone: the list can
 * be put together from two reads (core/sessionDirectory.ts `listHermesPage`), and a session can move
 * between them. The caller asks Hermes about a missing session before it tells anyone. A session the
 * caller watches (`watched`) is missing whenever an incomplete list leaves it out, edge or not: its
 * subscribers are owed an answer, and a list holding only pins has no edge at all. The edge is
 * `oldestActive`, the oldest unpinned session the read went through (pins come after Hermes' window
 * with any stamp, sessions.py:1436-1461), or the oldest unpinned session `after` shows. A session
 * with the edge's own stamp is not judged: Hermes orders such ties by start time and id
 * (sessions.py:1411), so it may be just outside.
 */
export function diffSnapshots(
  before: ListSnapshot,
  after: ListSnapshot,
  options: { complete: boolean; oldestActive?: number | null; watched?: (key: string) => boolean },
): ListChange[] {
  const changes: ListChange[] = [];
  let oldest = Number.POSITIVE_INFINITY;
  let pinned = false;
  for (const session of after.values()) {
    if (session.pinned) pinned = true;
    else oldest = Math.min(oldest, session.lastActive);
  }
  const complete = options.complete && !pinned;
  const given = typeof options.oldestActive === 'number' && Number.isFinite(options.oldestActive) ? options.oldestActive : null;
  const edge = given ?? oldest;
  for (const [rootId, was] of before) {
    if (after.has(rootId)) continue;
    if (complete) changes.push({ kind: 'deleted', key: was.key, rootId });
    else if (was.lastActive > edge || options.watched?.(was.key) === true) changes.push({ kind: 'missing', key: was.key, rootId });
  }
  for (const [rootId, now] of after) {
    const was = before.get(rootId);
    if (!was) {
      changes.push({ kind: 'created', key: now.key, rootId });
      continue;
    }
    if (was.title !== now.title || was.ended !== now.ended || was.id !== now.id) changes.push({ kind: 'patched', key: now.key, rootId });
    if (was.messages !== now.messages || was.tools !== now.tools) changes.push({ kind: 'rows', key: now.key, rootId });
    else if (now.lastActive > was.lastActive) changes.push({ kind: 'active', key: now.key, rootId });
  }
  return changes;
}

/** The next poll interval: back to `base` after a change, else twice as long, up to `max`. */
export function nextInterval(current: number, base: number, max: number, changed: boolean): number {
  if (changed) return base;
  return Math.min(max, Math.max(base, current * 2));
}
