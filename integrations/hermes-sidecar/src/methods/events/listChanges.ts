/**
 * What changed between two reads of Hermes' session list (HS-07).
 *
 * `GET /api/sessions` (gateway/platforms/api_server.py:2518) lists sessions by last activity, up to
 * 200, without hidden, archived and delegate-child sessions (core/sessionDirectory.ts filters the
 * same way for `sessions.list`). Each row carries what tells a change apart (as captured from
 * Hermes v1.0.0 at commit 2e0157dd on 2026-12-09, test/fixtures/hs-07-sessions-list-with-cli.json):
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
}

/** Sessions by lineage root. */
export type ListSnapshot = Map<string, ListedSession>;

export type ListChangeKind =
  /** In the list now, not before. */
  | 'created'
  /** Gone from the list (deleted, hidden or archived) while newer sessions stay listed. */
  | 'deleted'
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
    });
  }
  return out;
}

/**
 * The changes from `before` to `after`. `complete` says `after` holds every listed session (Hermes
 * answered `has_more: false`). When it does not, a session that left the list but was older than
 * the window the read went through may only have dropped out of it, so it is not reported.
 *
 * The window's edge is `oldestActive`: the `last_active` of the oldest session Hermes sent, hidden
 * and left-out ones included (core/sessionDirectory.ts `listHermesPage`). Its activity stamp only
 * grows, so a session at or after that edge that is not in `after` is not in Hermes' list at all.
 * Without it, the oldest session `after` shows stands in, which can only miss a notice. An
 * incomplete list with no edge says nothing about any session.
 */
export function diffSnapshots(
  before: ListSnapshot,
  after: ListSnapshot,
  options: { complete: boolean; oldestActive?: number | null },
): ListChange[] {
  const changes: ListChange[] = [];
  let oldest = Number.POSITIVE_INFINITY;
  for (const session of after.values()) oldest = Math.min(oldest, session.lastActive);
  const edge = typeof options.oldestActive === 'number' && Number.isFinite(options.oldestActive) ? options.oldestActive : oldest;
  for (const [rootId, was] of before) {
    if (after.has(rootId)) continue;
    if (options.complete || (Number.isFinite(edge) && was.lastActive >= edge)) changes.push({ kind: 'deleted', key: was.key, rootId });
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
