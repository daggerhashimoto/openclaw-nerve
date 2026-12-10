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
 *   `session_active_turn` while a turn runs, :2697; the id stays fenced afterwards, see
 *   test/fixtures/runs-start-error-deleted-session.json; the whole compression lineage goes with
 *   it, api_server_store.py:56-65). Here
 *   because HS-01 (sessions.delete) and HS-02 (`agent` on a throwaway session) both need it.
 * - patch: PATCH /api/sessions/{id} (:2633; HS-01). Only `title`, `end_reason`, `pinned`,
 *   `archived`, `hidden` and `unread` can be set (:2643); anything else is 400
 *   `unsupported_session_field` (test/fixtures/hs-01-sessions-patch-error-unsupported-field.json).
 *   A title is cleaned and held by one session only: a title in use, or one longer than 100
 *   characters, is 400 `invalid_title` (persistence/conversation/sessions.py:134, :260-276;
 *   hs-01-sessions-patch-error-title-conflict.json). `title: null` clears it.
 *
 * Not here: fork (`POST /api/sessions/{id}/fork`, :2728) and the model lock (`POST
 * /api/sessions/{id}/model`, :3210). Nerve never forks, and the sidecar does not lock a model in
 * Hermes: `/v1/runs` ignores a lock (api_server_runs.py:843-846 routes on the run body only), a
 * lock cannot be lifted again through the API (:1880-1885 refuses one without a model), and a
 * confirmed one turns off Hermes' fallback chain for Hermes' own apps (:2177-2179). The model goes
 * in every run body instead (methods/sessions.ts).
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
  /** Change a session's metadata; answers with the session as it is now. */
  patch(sessionId: string, fields: HermesSessionPatch): Promise<HermesSession>;
}

/** What PATCH /api/sessions/{id} can set (api_server.py:2643). */
export interface HermesSessionPatch {
  title?: string | null;
  pinned?: boolean;
  archived?: boolean;
  unread?: boolean;
  hidden?: boolean;
  end_reason?: string;
}

/** The longest title Hermes keeps (persistence/conversation/sessions.py:134 MAX_TITLE_LENGTH). */
export const HERMES_TITLE_MAX = 100;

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

    async patch(sessionId, fields) {
      const body: Record<string, unknown> = {};
      for (const name of ['title', 'pinned', 'archived', 'unread', 'hidden', 'end_reason'] as const) {
        if (fields[name] !== undefined) body[name] = fields[name];
      }
      const res = await transport.request({ method: 'PATCH', path: ['api', 'sessions', sessionId], body });
      return asSessionEnvelope(res.body);
    },
  };
}
