/**
 * Fake Hermes sessions routes (gateway/platforms/api_server.py:1559-1569, api_server_store.py).
 *
 * Message pages follow api_server_store.py:99-152: `order=latest` gives the newest `limit` rows
 * (500 at most) before `before_cursor`, oldest first, with `pagination.next_cursor` naming the
 * oldest row returned while older rows exist; a cursor that does not decode, or belongs to another
 * lineage, is 400 `invalid_pagination`. Reads resolve a rotated id to the live tip and answer with
 * the tip's id.
 *
 * Session changes (HS-01), shaped as the captures in test/fixtures/hs-01-sessions-*.json:
 * - POST /api/sessions (api_server.py:2572) and PATCH /api/sessions/{id} (:2633) take a title
 *   only as Hermes keeps one: cleaned (whitespace runs collapsed, ends stripped), at most 100
 *   characters, and held by one session; otherwise 400 `invalid_title`
 *   (persistence/conversation/sessions.py:134, :260-276; hs-01-sessions-patch-error-title-conflict.json).
 * - PATCH sets only `title`, `end_reason`, `pinned`, `archived`, `hidden`, `unread`: another field
 *   is 400 `unsupported_session_field`, a flag that is not a boolean 400 `invalid_session_field`,
 *   `title: null` clears the title, and a pin clears `hidden` (api_server.py:2643-2672).
 * - DELETE takes the whole compression lineage with it and fences every id (api_server_store.py:56),
 *   and is 409 `session_active_turn` while a run goes in the session (api_server.py:2697-2698).
 */
import type { FakeHermes } from './server.js';
import { sendError, sendJson } from './server.js';
import type { FakeRow, FakeSession, FakeStore } from './store.js';

const PAGE_MAX = 500;
/** persistence/conversation/sessions.py:134 MAX_TITLE_LENGTH */
const TITLE_MAX = 100;
const PATCHABLE = new Set(['title', 'end_reason', 'pinned', 'archived', 'hidden', 'unread']);
const ACTIVE_RUN = new Set(['running', 'waiting_for_approval', 'stopping']);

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

/** What Hermes drops from a title (persistence/conversation/sessions.py:255-257): ASCII controls but tab, newline and return, */
function isTitleControl(code: number): boolean {
  return (code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f;
}
/** and zero-width, bidi and object-replacement characters. */
const TITLE_INVISIBLE = /[\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff\ufffc\ufff9-\ufffb]/g;

/**
 * A title as Hermes stores it, or null for none; throws the refusal's text (sessions.py:260-276).
 * Its length is Python's `len`, which counts code points: an emoji is one, not two UTF-16 units.
 */
function cleanTitle(title: unknown): string | null {
  if (title === null || title === undefined || title === '') return null;
  const visible = [...String(title)].filter((ch) => !isTitleControl(ch.codePointAt(0) ?? 0)).join('');
  const cleaned = visible.replace(TITLE_INVISIBLE, '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  const length = [...cleaned].length;
  if (length > TITLE_MAX) throw new Error(`Title too long (${length} chars, max ${TITLE_MAX})`);
  return cleaned;
}

/** The title to store, or the 400 `invalid_title` to answer with: a title is held by one lineage. */
function takeTitle(store: FakeStore, raw: unknown, owner: FakeSession | null): { title: string | null } | { error: string } {
  let title: string | null;
  try {
    title = cleanTitle(raw);
  } catch (err) {
    return { error: (err as Error).message };
  }
  const holder = title
    ? [...store.sessions.values()].find((s) => s.title === title && (!owner || s.rootId !== owner.rootId))
    : undefined;
  if (holder) return { error: `Title '${title}' is already in use by session ${holder.id}` };
  return { title };
}

/** Hermes' derived title cut (agent/title_generator.py:56 MAX_DERIVED_TITLE_CHARS). */
const DERIVED_TITLE_MAX = 48;

/**
 * Hermes' instant title for a prompt (agent/title_generator.py:368 `derive_title`): its first
 * non-empty line, whitespace collapsed, cut to 48 characters at a word boundary with "…"
 * (test/fixtures/hs-01-compression-inplace-before-get.json: "Turn 1. Here is a log excerpt for
 * reference; do…"). Hermes may replace it later with a title a model writes; the fake does not.
 */
export function deriveTitle(prompt: string): string | null {
  const first = prompt.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0) ?? '';
  let line = first.split(/\s+/).filter(Boolean).join(' ');
  if ([...line].length > DERIVED_TITLE_MAX) {
    const cut = [...line].slice(0, DERIVED_TITLE_MAX).join('');
    const space = cut.lastIndexOf(' ');
    line = `${(space > DERIVED_TITLE_MAX / 2 ? cut.slice(0, space) : cut).replace(/[ ,.;:—-]+$/, '')}…`;
  }
  return line || null;
}

/**
 * Hermes titles an untitled session itself once it has a turn (a derived title, then a model's;
 * agent/title_generator.py:789-839). The fake does it when a test turns it on:
 * `autoTitles(fake).on = true`. It is off by default because the other groups' tests take a session
 * made without a title to stay untitled. A title set through the API is never replaced, and after
 * one is cleared only a later prompt names the session again (persistence/sqlite/conversation/
 * _store/titles.py:105-106: an automatic title never outranks one a user set). A compaction is not
 * a turn: the copies it writes of earlier prompts (new ids, the same words, test/fixtures/
 * hs-01-compression-inplace-after-messages-old-id.json) do not name it. Compact with
 * `compactTracked` while this is on, so the fake knows which rows are copies; a new turn that
 * repeats an earlier prompt's words still names it.
 */
export function autoTitles(fake: FakeHermes): { on: boolean; userMark: Map<string, number>; copies: Set<number> } {
  return fake.area('session-auto-titles', () => ({ on: false, userMark: new Map<string, number>(), copies: new Set<number>() }));
}

/** `store.compactInPlace`, with the copies it writes remembered as copies (see autoTitles). */
export function compactTracked(fake: FakeHermes, sessionId: string, rewrite?: Parameters<FakeHermes['store']['compactInPlace']>[1]): FakeRow[] {
  const copies = fake.store.compactInPlace(sessionId, rewrite);
  const { copies: known } = autoTitles(fake);
  for (const row of copies) known.add(row.id);
  return copies;
}

/** A prompt row: a user row that is not a steer. */
function isPrompt(row: FakeRow): row is FakeRow & { content: string } {
  return row.role === 'user' && row.display_kind !== 'steer' && typeof row.content === 'string';
}

export function register(fake: FakeHermes): void {
  const { store } = fake;
  const titles = autoTitles(fake);
  /** Give an untitled session Hermes' own title, when that is on (see autoTitles). */
  const titled = (session: FakeSession): FakeSession => {
    if (!titles.on || session.title !== null) return session;
    const after = titles.userMark.get(session.rootId) ?? 0;
    const prompt = store.rowsOf(session.id).find((row) => isPrompt(row) && row.id > after && !titles.copies.has(row.id));
    const title = prompt ? deriveTitle(prompt.content as string) : null;
    if (!title) return session;
    // A derived title that another session holds is not taken (titles.py:121-157)
    if ([...store.sessions.values()].some((s) => s.title === title && s.rootId !== session.rootId)) return session;
    session.title = title;
    return session;
  };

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
      data: page.map((s) => sessionJson(titled(s), store.rowsOf(s.id))),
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
    const taken = takeTitle(store, body.title, null);
    if ('error' in taken) {
      sendError(res, 400, taken.error, 'invalid_title');
      return;
    }
    const session = store.createSession({
      ...(typeof body.id === 'string' ? { id: body.id } : {}),
      title: taken.title,
    });
    sendJson(res, 201, { object: 'hermes.session', session: sessionJson(session, []) });
  });

  fake.route('GET', '/api/sessions/:id', (req, res) => {
    const session = store.sessions.get(req.params.id);
    if (!session) {
      sendError(res, 404, `Session not found: ${req.params.id}`, 'session_not_found');
      return;
    }
    sendJson(res, 200, { object: 'hermes.session', session: sessionJson(titled(session), store.rowsOf(session.id)) });
  });

  // PATCH /api/sessions/{id} (api_server.py:2633; hs-01-sessions-patch-*.json)
  fake.route('PATCH', '/api/sessions/:id', (req, res) => {
    const session = store.sessions.get(req.params.id);
    if (!session) {
      sendError(res, 404, `Session not found: ${req.params.id}`, 'session_not_found');
      return;
    }
    const body = (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : null) as Record<string, unknown> | null;
    if (!body) {
      sendError(res, 400, 'Request body must be a JSON object');
      return;
    }
    const unknown = Object.keys(body).filter((name) => !PATCHABLE.has(name)).sort();
    if (unknown.length > 0) {
      sendError(res, 400, `Unsupported session fields: ${unknown.join(', ')}`, 'unsupported_session_field');
      return;
    }
    for (const flag of ['pinned', 'archived', 'hidden', 'unread']) {
      if (flag in body && typeof body[flag] !== 'boolean') {
        sendError(res, 400, `'${flag}' must be a boolean`, 'invalid_session_field');
        return;
      }
    }
    if ('title' in body) {
      const taken = takeTitle(store, body.title, session);
      if ('error' in taken) {
        sendError(res, 400, taken.error, 'invalid_title');
        return;
      }
      session.title = taken.title;
      // The user's choice stands: only a prompt after this one names the session again
      titles.userMark.set(session.rootId, store.rowsOf(session.id).reduce((max, row) => Math.max(max, row.id), 0));
    }
    if ('archived' in body) session.archived = body.archived as boolean;
    if ('hidden' in body) session.hidden = body.hidden as boolean;
    // A pin wins over hiding in the same request (api_server.py:2659-2662)
    if ('pinned' in body) {
      session.extra.pinned = body.pinned;
      if (body.pinned === true) session.hidden = false;
    }
    // `unread` is stored, but no session field reports it (api_server.py:2441-2445)
    if ('unread' in body) fake.area('session-unread', () => new Map<string, boolean>()).set(session.id, body.unread as boolean);
    if (typeof body.end_reason === 'string' && body.end_reason) {
      session.extra.end_reason = body.end_reason;
      session.extra.ended_at = Date.now() / 1000;
    }
    sendJson(res, 200, { object: 'hermes.session', session: sessionJson(session, store.rowsOf(session.id)) });
  });

  // DELETE /api/sessions/{id} (api_server.py:2677; hs-01-sessions-delete.json, hs-01-sessions-delete-error-unknown.json)
  fake.route('DELETE', '/api/sessions/:id', (req, res) => {
    const session = store.sessions.get(req.params.id);
    if (!session) {
      sendError(res, 404, `Session not found: ${req.params.id}`, 'session_not_found');
      return;
    }
    const lineage = [...store.sessions.values()].filter((s) => s.rootId === session.rootId);
    const ids = new Set(lineage.map((s) => s.id));
    if ([...store.runs.values()].some((run) => ids.has(run.sessionId) && ACTIVE_RUN.has(run.status))) {
      sendError(res, 409, `Session ${req.params.id} has a turn in progress`, 'session_active_turn');
      return;
    }
    const unread = fake.area('session-unread', () => new Map<string, boolean>());
    for (const s of lineage) {
      for (const row of store.rowsOf(s.id)) titles.copies.delete(row.id);
      store.deleteSession(s.id);
      unread.delete(s.id);
    }
    // The archived rows of an in-place compaction go with it, and with them the copies an earlier
    // compaction wrote (a later one archives them)
    for (const row of store.compacted.get(session.rootId) ?? []) titles.copies.delete(row.id);
    store.compacted.delete(session.rootId);
    titles.userMark.delete(session.rootId);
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
