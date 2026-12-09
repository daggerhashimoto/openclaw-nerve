/**
 * Fake Hermes sessions routes (gateway/platforms/api_server.py:1559-1569, api_server_store.py).
 *
 * Message pages follow api_server_store.py:99-152: `order=latest` gives the newest `limit` rows
 * (500 at most) before `before_cursor`, oldest first, with `pagination.next_cursor` naming the
 * oldest row returned while older rows exist; a cursor that does not decode, or belongs to another
 * lineage, is 400 `invalid_pagination`. Reads resolve a rotated id to the live tip and answer with
 * the tip's id.
 */
import type { FakeHermes } from './server.js';
import { sendError, sendJson } from './server.js';
import type { FakeRow, FakeSession } from './store.js';

const PAGE_MAX = 500;

function sessionJson(session: FakeSession, rows: FakeRow[]): Record<string, unknown> {
  const visible = rows.filter((row) => row.role === 'user' || row.role === 'assistant');
  return {
    id: session.id,
    source: session.source,
    user_id: null,
    model: session.model,
    title: session.title,
    started_at: session.startedAt,
    ended_at: null,
    end_reason: null,
    message_count: visible.length,
    tool_call_count: rows.filter((row) => row.role === 'tool').length,
    input_tokens: session.inputTokens,
    output_tokens: session.outputTokens,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    reasoning_tokens: 0,
    estimated_cost_usd: null,
    actual_cost_usd: null,
    api_call_count: 0,
    parent_session_id: null,
    last_active: session.lastActive,
    preview: typeof visible[0]?.content === 'string' ? (visible[0].content as string).slice(0, 60) : null,
    ...(session.rootId !== session.id ? { _lineage_root_id: session.rootId } : {}),
    pinned: false,
    archived: session.archived,
    hidden: session.hidden,
    has_system_prompt: false,
    has_model_config: false,
    is_internal_child: false,
    ...session.extra,
  };
}

function encodeCursor(rootId: string, position: number): string {
  return Buffer.from(JSON.stringify([1, rootId, position]), 'utf8').toString('base64url');
}

function decodeCursor(text: string): { rootId: string; position: number } | null {
  try {
    const value = JSON.parse(Buffer.from(text, 'base64url').toString('utf8')) as unknown;
    if (!Array.isArray(value) || value[0] !== 1 || typeof value[1] !== 'string' || typeof value[2] !== 'number') return null;
    return { rootId: value[1], position: value[2] };
  } catch {
    return null;
  }
}

export function register(fake: FakeHermes): void {
  const { store } = fake;

  fake.route('GET', '/api/sessions', (req, res) => {
    const limit = Math.min(Number(req.query.get('limit') ?? 50) || 50, 200);
    const offset = Number(req.query.get('offset') ?? 0) || 0;
    // `source` filters by origin; delegate children (a `parent_session_id` in `extra`) only with include_children
    const source = req.query.get('source');
    const children = ['1', 'true', 'yes', 'on'].includes((req.query.get('include_children') ?? '').toLowerCase());
    const tips = [...store.sessions.values()]
      .filter((s) => s.rotatedTo === null && !s.hidden)
      .filter((s) => !source || s.source === source)
      .filter((s) => children || !s.extra.parent_session_id)
      .sort((a, b) => b.lastActive - a.lastActive);
    const page = tips.slice(offset, offset + limit);
    sendJson(res, 200, {
      object: 'list',
      data: page.map((s) => sessionJson(s, store.rowsOf(s.id))),
      limit,
      offset,
      has_more: tips.length > offset + limit,
    });
  });

  fake.route('POST', '/api/sessions', (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as { id?: unknown; title?: unknown };
    if (typeof body.id === 'string' && store.fenced.has(body.id)) {
      sendError(res, 409, `Session was deleted; its id cannot be reused: ${body.id}`, 'session_deleted');
      return;
    }
    if (typeof body.id === 'string' && store.sessions.has(body.id)) {
      sendError(res, 409, `Session already exists: ${body.id}`, 'session_exists');
      return;
    }
    const session = store.createSession({
      ...(typeof body.id === 'string' ? { id: body.id } : {}),
      title: typeof body.title === 'string' ? body.title : null,
    });
    sendJson(res, 201, { object: 'hermes.session', session: sessionJson(session, []) });
  });

  fake.route('GET', '/api/sessions/:id', (req, res) => {
    const session = store.sessions.get(req.params.id);
    if (!session) {
      sendError(res, 404, `Session not found: ${req.params.id}`, 'session_not_found');
      return;
    }
    sendJson(res, 200, { object: 'hermes.session', session: sessionJson(session, store.rowsOf(session.id)) });
  });

  // DELETE /api/sessions/{id} (api_server.py:2677; captures sessions-delete.json, sessions-delete-error-unknown.json)
  fake.route('DELETE', '/api/sessions/:id', (req, res) => {
    if (!store.sessions.has(req.params.id)) {
      sendError(res, 404, `Session not found: ${req.params.id}`, 'session_not_found');
      return;
    }
    store.deleteSession(req.params.id);
    sendJson(res, 200, { object: 'hermes.session.deleted', id: req.params.id, deleted: true });
  });

  fake.route('GET', '/api/sessions/:id/messages', (req, res) => {
    const tip = store.resolve(req.params.id);
    if (!tip) {
      sendError(res, 404, `Session not found: ${req.params.id}`, 'session_not_found');
      return;
    }
    const rawLimit = req.query.get('limit');
    const limit = rawLimit === null ? PAGE_MAX : Math.min(Number(rawLimit), PAGE_MAX);
    if (!Number.isInteger(limit) || limit < 0) {
      sendError(res, 400, 'limit and offset must be non-negative integers', 'invalid_pagination');
      return;
    }
    // include_compacted=true is the display view: rows an in-place compaction archived, too
    const compacted = ['1', 'true', 'yes', 'on'].includes((req.query.get('include_compacted') ?? '').toLowerCase());
    let rows = compacted
      ? [...(store.compacted.get(tip.rootId) ?? []), ...store.rowsOf(tip.id)].sort((a, b) => a.id - b.id)
      : store.rowsOf(tip.id);
    const rawCursor = req.query.get('before_cursor');
    if (rawCursor !== null) {
      const cursor = decodeCursor(rawCursor);
      if (!cursor || cursor.rootId !== tip.rootId) {
        sendError(res, 400, 'invalid before_cursor', 'invalid_pagination');
        return;
      }
      rows = rows.filter((row) => row.id < cursor.position);
    }
    const page = limit === 0 ? [] : rows.slice(-limit);
    const more = page.length > 0 && rows.length > page.length;
    sendJson(res, 200, {
      object: 'list',
      session_id: tip.id,
      data: page,
      pagination: {
        limit,
        offset: 0,
        order: 'latest',
        returned: page.length,
        has_more: more,
        next_cursor: more ? encodeCursor(tip.rootId, page[0].id) : null,
      },
    });
  });

  fake.route('GET', '/api/sessions/:id/messages/:messageId', (req, res) => {
    const tip = store.resolve(req.params.id);
    const id = Number(req.params.messageId);
    const row = tip && Number.isInteger(id) ? store.rowsOf(tip.id).find((r) => r.id === id) : undefined;
    if (!tip) {
      sendError(res, 404, `Session not found: ${req.params.id}`, 'session_not_found');
      return;
    }
    if (!row) {
      sendError(res, 404, 'Message not found', 'message_not_found');
      return;
    }
    sendJson(res, 200, { object: 'hermes.message', session_id: tip.id, data: row });
  });
}
