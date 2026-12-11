/**
 * Hermes sessions API (gateway/platforms/api_server.py:1559-1569 routes).
 *
 * - list: GET /api/sessions?limit<=200&offset (:2518; ordered by last activity, hidden excluded)
 * - get: GET /api/sessions/{id} (:2625)
 * - create: POST /api/sessions (:2572; 201 `{session}`)
 * - messages: GET /api/sessions/{id}/messages?limit<=500&order=latest&before_cursor
 *   (api_server_store.py:99-152; reads the compression lineage and answers with the live tip id)
 * - message: GET /api/sessions/{id}/messages/{message_id} (api_server_store.py:160; new in 1.0.0)
 *
 * - delete: DELETE /api/sessions/{id} (:2677; `{object, id, deleted}`; 404 for an unknown id, 409
 *   `session_active_turn` while a turn runs; the id stays fenced afterwards, see
 *   test/fixtures/runs-start-error-deleted-session.json). Here
 *   because HS-01 (sessions.delete) and HS-02 (`agent` on a throwaway session) both need it.
 *
 * The rest of the session lifecycle (patch, fork, model lock) is HS-01's; it adds those calls here.
 */
import type { HermesTransport } from './http.js';
import {
  asMessageEnvelope,
  asMessagesPage,
  asSessionEnvelope,
  asSessionList,
  type HermesMessageRow,
  type HermesMessagesPage,
  type HermesSession,
} from './types.js';

/** The most rows Hermes returns in one page (api_server_store.py:137). */
export const HERMES_PAGE_MAX = 500;
/** The most sessions Hermes lists in one call (api_server.py:2523). */
export const HERMES_SESSION_LIST_MAX = 200;

export interface SessionsApi {
  /** `source` filters by origin (`cron`, `local`, `api_server`, ...); `includeChildren` adds delegate children. */
  list(options?: { limit?: number; offset?: number; source?: string; includeChildren?: boolean }): Promise<{ sessions: HermesSession[]; hasMore: boolean }>;
  get(sessionId: string): Promise<HermesSession>;
  /**
   * `id` names the new session (api_server.py:2584-2590; 409 `session_exists` for an id in use
   * or `session_deleted` for a deleted one, :2615-2619); without it Hermes makes up
   * `api_<epoch>_<8 hex>` (:2585).
   */
  create(options?: { title?: string | null; id?: string }): Promise<HermesSession>;
  /** The newest `limit` rows before `beforeCursor` (or the tail), oldest first. */
  messages(sessionId: string, options: { limit: number; beforeCursor?: string | null }): Promise<HermesMessagesPage>;
  message(sessionId: string, messageId: number): Promise<{ sessionId: string | null; row: HermesMessageRow }>;
  /** Delete a session; true when Hermes removed a row. */
  delete(sessionId: string): Promise<boolean>;
}

export function createSessionsApi(transport: HermesTransport): SessionsApi {
  return {
    async list(options = {}) {
      const res = await transport.request({
        method: 'GET',
        path: ['api', 'sessions'],
        query: {
          limit: Math.min(Math.max(options.limit ?? 50, 1), HERMES_SESSION_LIST_MAX),
          offset: options.offset ?? 0,
          ...(options.source ? { source: options.source } : {}),
          ...(options.includeChildren ? { include_children: 'true' } : {}),
        },
      });
      return asSessionList(res.body);
    },

    async get(sessionId) {
      const res = await transport.request({ method: 'GET', path: ['api', 'sessions', sessionId] });
      return asSessionEnvelope(res.body);
    },

    async create(options = {}) {
      const body: Record<string, unknown> = {};
      if (options.id) body.id = options.id;
      if (options.title) body.title = options.title;
      const res = await transport.request({ method: 'POST', path: ['api', 'sessions'], body });
      return asSessionEnvelope(res.body);
    },

    async messages(sessionId, options) {
      const res = await transport.request({
        method: 'GET',
        path: ['api', 'sessions', sessionId, 'messages'],
        query: {
          limit: Math.min(Math.max(options.limit, 1), HERMES_PAGE_MAX),
          order: 'latest',
          ...(options.beforeCursor ? { before_cursor: options.beforeCursor } : {}),
        },
      });
      return asMessagesPage(res.body, sessionId);
    },

    async message(sessionId, messageId) {
      const res = await transport.request({
        method: 'GET',
        path: ['api', 'sessions', sessionId, 'messages', String(messageId)],
      });
      return asMessageEnvelope(res.body);
    },

    async delete(sessionId) {
      const res = await transport.request({ method: 'DELETE', path: ['api', 'sessions', sessionId] });
      return (res.body as { deleted?: unknown } | null)?.deleted === true;
    },
  };
}
