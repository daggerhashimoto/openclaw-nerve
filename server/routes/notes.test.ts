/** Tests for /api/notes: callers, filters, paging, search, writes, errors, live events and privacy. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ScratchpadNote } from '../lib/scratchpad-store.js';

const NOTES_TOKEN = 'notes-token-for-tests-0123456789';
const CALLS_TOKEN = 'calls-token-for-tests-0123456789';

interface MockConfig {
  auth: boolean;
  sessionSecret: string;
  notes: { token: string };
  calls: { token: string };
}

let mockConfig: MockConfig;
let dir: string;
let app: Hono;
let events: Array<{ event: string; data: unknown }>;

const BEARER = { Authorization: `Bearer ${NOTES_TOKEN}` };
const COOKIE = { Cookie: 'nerve_session_3080=valid-session' };

async function buildApp(): Promise<Hono> {
  const verifySession = vi.fn((token: string) =>
    token === 'valid-session' ? { exp: Date.now() + 60_000, iat: Date.now() } : null);
  vi.doMock('../lib/config.js', () => ({ config: mockConfig, SESSION_COOKIE_NAME: 'nerve_session_3080' }));
  vi.doMock('../lib/session.js', () => ({ verifySession }));
  const { broadcaster } = await import('./events.js');
  events = [];
  broadcaster.on('message', ({ event, data }: { event: string; data: unknown }) => events.push({ event, data }));
  const { errorHandler } = await import('../middleware/error-handler.js');
  const { authMiddleware } = await import('../middleware/auth.js');
  const notesRoute = await import('./notes.js');
  const built = new Hono();
  built.onError(errorHandler);
  built.use('*', authMiddleware);
  built.route('/', notesRoute.default);
  return built;
}

describe('/api/notes', () => {
  beforeEach(async () => {
    vi.resetModules();
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'notes-route-'));
    process.env.NERVE_DATA_DIR = dir;
    mockConfig = { auth: true, sessionSecret: 'secret', notes: { token: NOTES_TOKEN }, calls: { token: CALLS_TOKEN } };
    app = await buildApp();
  });

  afterEach(async () => {
    vi.useRealTimers();
    delete process.env.NERVE_DATA_DIR;
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true });
  });

  function send(method: string, url: string, body?: unknown, headers: Record<string, string> = COOKIE) {
    return app.request(url, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
  }

  async function createNote(text = 'Buy milk', headers: Record<string, string> = COOKIE): Promise<ScratchpadNote> {
    const res = await send('POST', '/api/notes', { text }, headers);
    expect(res.status).toBe(201);
    return ((await res.json()) as { note: ScratchpadNote }).note;
  }

  it('lists notes pinned first, then by updatedAt, filters archived and pinned, and pages', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const alpha = '11111111-1111-4111-8111-111111111111';
    const beta = '22222222-2222-4222-8222-222222222222';
    const gamma = '33333333-3333-4333-8333-333333333333';
    const delta = '44444444-4444-4444-8444-444444444444';
    vi.setSystemTime(100_000);
    expect((await send('POST', '/api/notes', { id: alpha, text: 'alpha' })).status).toBe(201);
    vi.setSystemTime(200_000);
    expect((await send('POST', '/api/notes', { id: beta, text: 'beta' })).status).toBe(201);
    vi.setSystemTime(300_000);
    expect((await send('POST', '/api/notes', { id: gamma, text: 'gamma' })).status).toBe(201);
    vi.setSystemTime(250_000);
    expect((await send('POST', '/api/notes', { id: delta, text: 'delta' })).status).toBe(201);
    vi.setSystemTime(400_000);
    expect((await send('PATCH', `/api/notes/${beta}`, { pinned: true })).status).toBe(200);
    vi.setSystemTime(500_000);
    expect((await send('PATCH', `/api/notes/${gamma}`, { archived: true })).status).toBe(200);
    events.length = 0;

    const defaults = await send('GET', '/api/notes');
    expect(defaults.status).toBe(200);
    const body = await defaults.json() as {
      notes: ScratchpadNote[]; total: number; revision: number; limit: number; offset: number;
    };
    expect(body.notes.map((note) => note.id)).toEqual([beta, delta, alpha]);
    expect(body).toMatchObject({ total: 3, revision: 6, limit: 100, offset: 0 });
    expect(events).toEqual([]);

    const explicit = await send('GET', '/api/notes?archived=exclude');
    expect(await explicit.json()).toEqual(body);

    const all = await (await send('GET', '/api/notes?archived=include')).json() as {
      notes: ScratchpadNote[]; total: number;
    };
    expect(all.notes.map((note) => note.id)).toEqual([beta, gamma, delta, alpha]);
    expect(all.total).toBe(4);

    const only = await (await send('GET', '/api/notes?archived=only')).json() as { notes: ScratchpadNote[]; total: number };
    expect(only.notes.map((note) => note.id)).toEqual([gamma]);
    expect(only.total).toBe(1);

    const pinned = await (await send('GET', '/api/notes?pinned=true')).json() as { notes: ScratchpadNote[]; total: number };
    expect(pinned.notes.map((note) => note.id)).toEqual([beta]);
    expect(pinned.total).toBe(1);

    const unpinned = await (await send('GET', '/api/notes?pinned=false')).json() as { notes: ScratchpadNote[] };
    expect(unpinned.notes.map((note) => note.id)).toEqual([delta, alpha]);

    const unpinnedAll = await (await send('GET', '/api/notes?pinned=false&archived=include')).json() as {
      notes: ScratchpadNote[];
    };
    expect(unpinnedAll.notes.map((note) => note.id)).toEqual([gamma, delta, alpha]);

    const page = await (await send('GET', '/api/notes?limit=2&offset=1')).json() as {
      notes: ScratchpadNote[]; total: number; limit: number; offset: number;
    };
    expect(page.notes.map((note) => note.id)).toEqual([delta, alpha]);
    expect(page).toMatchObject({ total: 3, limit: 2, offset: 1 });

    const beyond = await (await send('GET', '/api/notes?offset=10')).json() as { notes: ScratchpadNote[]; total: number };
    expect(beyond.notes).toEqual([]);
    expect(beyond.total).toBe(3);
  });

  it('orders equal pinned and updatedAt by id ascending', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(50_000);
    const ids = [
      'ffffffff-ffff-4fff-8fff-ffffffffffff',
      '00000000-0000-4000-8000-000000000000',
      '77777777-7777-4777-8777-777777777777',
    ];
    for (const id of ids) expect((await send('POST', '/api/notes', { id, text: id })).status).toBe(201);
    const body = await (await send('GET', '/api/notes')).json() as { notes: ScratchpadNote[] };
    expect(body.notes.map((note) => note.id)).toEqual([...ids].sort());
  });

  it('refuses bad list parameters', async () => {
    const bad = [
      'archived=all', 'archived=', 'pinned=yes', 'limit=0', 'limit=501', 'limit=abc',
      'limit=1.5', 'limit=', 'offset=-1', 'offset=abc', 'offset=', 'offset=99999999999999999999',
    ];
    for (const qs of bad) {
      const res = await send('GET', `/api/notes?${qs}`);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'validation_error' });
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
    for (const qs of ['limit=1', 'limit=500', 'offset=0', 'offset=999999999']) {
      expect((await send('GET', `/api/notes?${qs}`)).status).toBe(200);
    }
  });

  it('requires a notes credential: the notes bearer or a session cookie, never the calls token', async () => {
    expect((await send('GET', '/api/notes', undefined, BEARER)).status).toBe(200);
    expect((await send('GET', '/api/notes', undefined, COOKIE)).status).toBe(200);
    for (const headers of [{}, { Authorization: 'Bearer wrong' }, { Authorization: `Bearer ${CALLS_TOKEN}` }]) {
      const res = await send('GET', '/api/notes', undefined, headers);
      expect(res.status).toBe(401);
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
    const wrong = await send('GET', '/api/notes', undefined, { Authorization: 'Bearer wrong' });
    expect(await wrong.json()).toEqual({ error: 'Invalid notes token', code: 'unauthorized' });
    const anonymous = await send('GET', '/api/notes', undefined, {});
    expect(await anonymous.json()).toEqual({ error: 'Authentication required' });
  });

  it('refuses bearer callers when NERVE_NOTES_TOKEN is unset', async () => {
    mockConfig.notes.token = '';
    expect((await send('GET', '/api/notes', undefined, BEARER)).status).toBe(401);
    expect((await send('POST', '/api/notes', { text: 'Operator only' }, BEARER)).status).toBe(401);
    expect((await send('GET', '/api/notes', undefined, COOKIE)).status).toBe(200);
  });

  it('creates a note with a generated id, retries idempotently and refuses a deleted id', async () => {
    const created = await send('POST', '/api/notes', { text: 'Buy milk' }, BEARER);
    expect(created.status).toBe(201);
    const body = await created.json() as { note: ScratchpadNote; revision: number };
    expect(body.note.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(body.note).toMatchObject({ text: 'Buy milk', pinned: false, archivedAt: null, version: 1 });
    expect(body.revision).toBe(1);
    expect(events).toEqual([{ event: 'scratchpad.changed', data: { revision: 1, note: body.note } }]);

    const id = randomUUID();
    const first = await send('POST', '/api/notes', { id, text: 'Explicit id' }, COOKIE);
    expect(first.status).toBe(201);
    const firstBody = await first.json() as { note: ScratchpadNote; revision: number };
    const again = await send('POST', '/api/notes', { id, text: 'Different text on a retry' }, COOKIE);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual(firstBody);
    expect(events).toHaveLength(2);
    expect(events[1]).toEqual({ event: 'scratchpad.changed', data: { revision: 2, note: firstBody.note } });

    expect((await send('DELETE', `/api/notes/${id}?version=1`, undefined, COOKIE)).status).toBe(200);
    expect(events).toHaveLength(3);
    const retry = await send('POST', '/api/notes', { id, text: 'Back?' }, COOKIE);
    expect(retry.status).toBe(410);
    expect(await retry.json()).toEqual({ error: 'deleted' });
    expect(events).toHaveLength(3);
  });

  it('refuses bodies it cannot store', async () => {
    const bad: unknown[] = [
      '{"text": "secret plan',
      {},
      { text: '   \n ' },
      { text: 'x'.repeat(20_001) },
      { text: 'ok', id: 'not-a-uuid' },
      { text: 42 },
    ];
    for (const body of bad) {
      const res = await send('POST', '/api/notes', body);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'validation_error' });
    }
    expect((await send('POST', '/api/notes', { text: 'x'.repeat(20_000) })).status).toBe(201);
  });

  it('reads one note and tells missing from deleted', async () => {
    const note = await createNote('Read me', BEARER);
    const list = await (await send('GET', '/api/notes', undefined, BEARER)).json() as { revision: number };
    const one = await send('GET', `/api/notes/${note.id}`, undefined, BEARER);
    expect(one.status).toBe(200);
    expect(await one.json()).toEqual({ note, revision: list.revision });

    const missing = await send('GET', `/api/notes/${randomUUID()}`, undefined, BEARER);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'not_found' });

    expect((await send('DELETE', `/api/notes/${note.id}?version=1`)).status).toBe(200);
    const deleted = await send('GET', `/api/notes/${note.id}`, undefined, BEARER);
    expect(deleted.status).toBe(410);
    expect(await deleted.json()).toEqual({ error: 'deleted' });
  });

  it('edits text with versions, pins, archives and reports no-ops', async () => {
    const note = await createNote('Buy milk');
    const url = `/api/notes/${note.id}`;
    events.length = 0;

    const edited = await send('PATCH', url, { text: 'Buy oat milk', version: 1 }, BEARER);
    expect(edited.status).toBe(200);
    const editBody = await edited.json() as { note: ScratchpadNote; revision: number; changed: boolean };
    expect(editBody).toMatchObject({ note: { text: 'Buy oat milk', version: 2 }, revision: 2, changed: true });
    expect(events).toEqual([{ event: 'scratchpad.changed', data: { revision: 2, note: editBody.note } }]);

    const same = await send('PATCH', url, { text: 'Buy oat milk', version: 2 });
    expect(same.status).toBe(200);
    expect(await same.json()).toMatchObject({ revision: 2, changed: false });
    expect(events).toHaveLength(1);

    const stale = await send('PATCH', url, { text: 'Buy bread', version: 1 });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: 'version_conflict', latest: editBody.note, revision: 2 });

    const pinned = await send('PATCH', url, { pinned: true });
    expect(pinned.status).toBe(200);
    expect(await pinned.json()).toMatchObject({ note: { pinned: true, version: 2 }, revision: 3, changed: true });
    expect(await (await send('PATCH', url, { pinned: true })).json()).toMatchObject({ changed: false, revision: 3 });

    const archived = await send('PATCH', url, { archived: true });
    const archivedBody = await archived.json() as { note: ScratchpadNote; revision: number; changed: boolean };
    expect(archivedBody.note.archivedAt).toEqual(expect.any(Number));
    expect(archivedBody).toMatchObject({ changed: true, revision: 4 });

    const restored = await send('PATCH', url, { archived: false });
    expect(await restored.json()).toMatchObject({ note: { archivedAt: null }, changed: true, revision: 5 });
    expect(events).toHaveLength(4);
  });

  it('refuses invalid patches and reports missing or deleted notes', async () => {
    const note = await createNote('Keeper');
    const url = `/api/notes/${note.id}`;
    const bad: unknown[] = [
      '{"pinned":',
      {},
      { text: 'No version' },
      { pinned: 'yes' },
      { text: 'x', version: 0 },
      { text: 'x'.repeat(20_001), version: 1 },
    ];
    for (const body of bad) {
      const res = await send('PATCH', url, body);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'validation_error' });
    }
    expect((await send('PATCH', `/api/notes/${randomUUID()}`, { pinned: true })).status).toBe(404);
    expect((await send('DELETE', `${url}?version=1`)).status).toBe(200);
    const deleted = await send('PATCH', url, { pinned: true });
    expect(deleted.status).toBe(410);
    expect(await deleted.json()).toEqual({ error: 'deleted' });
  });

  it('deletes only for the operator and broadcasts the deletion', async () => {
    const note = await createNote('Delete me');
    const url = `/api/notes/${note.id}`;
    events.length = 0;
    const { getScratchpadStore } = await import('../lib/scratchpad-store.js');
    const remove = vi.spyOn(getScratchpadStore(), 'remove');

    const forbidden = await send('DELETE', `${url}?version=1`, undefined, BEARER);
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toEqual({ error: 'operator_only' });
    expect(remove).not.toHaveBeenCalled();
    expect((await send('GET', url)).status).toBe(200);
    expect(events).toEqual([]);

    for (const headers of [{ Authorization: 'Bearer wrong' }, { Authorization: `Bearer ${CALLS_TOKEN}` }]) {
      expect((await send('DELETE', `${url}?version=1`, undefined, headers)).status).toBe(401);
    }
    expect(remove).not.toHaveBeenCalled();

    expect((await send('DELETE', url)).status).toBe(400);
    expect((await send('DELETE', `${url}?version=abc`)).status).toBe(400);
    expect((await send('DELETE', `${url}?version=0`)).status).toBe(400);

    const deleted = await send('DELETE', `${url}?version=1`, undefined, COOKIE);
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ ok: true });
    expect(events).toEqual([{ event: 'scratchpad.changed', data: { revision: 2, deletedId: note.id } }]);

    const again = await send('DELETE', `${url}?version=1`, undefined, COOKIE);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ ok: true });
    expect(events).toHaveLength(1);

    expect((await send('DELETE', `/api/notes/${randomUUID()}?version=1`)).status).toBe(404);
  });

  it('answers a stale delete with the newer note', async () => {
    const note = await createNote('One');
    await send('PATCH', `/api/notes/${note.id}`, { text: 'Two', version: 1 });
    const stale = await send('DELETE', `/api/notes/${note.id}?version=1`);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: 'version_conflict', latest: { text: 'Two', version: 2 } });
  });

  it('judges a bearer token on its own even when auth is off', async () => {
    mockConfig.auth = false;
    vi.resetModules();
    app = await buildApp();
    const created = await send('POST', '/api/notes', { text: 'Open note' }, {});
    expect(created.status).toBe(201);
    const note = (await created.json() as { note: ScratchpadNote }).note;

    const wrong = await send('GET', '/api/notes', undefined, { Authorization: 'Bearer wrong' });
    expect(wrong.status).toBe(401);
    expect(await wrong.json()).toEqual({ error: 'Invalid notes token', code: 'unauthorized' });
    const calls = await send('GET', '/api/notes', undefined, { Authorization: `Bearer ${CALLS_TOKEN}` });
    expect(calls.status).toBe(401);
    expect((await send('GET', '/api/notes', undefined, BEARER)).status).toBe(200);
    expect((await send('GET', '/api/notes', undefined, {})).status).toBe(200);

    const forbidden = await send('DELETE', `/api/notes/${note.id}?version=1`, undefined, BEARER);
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toEqual({ error: 'operator_only' });
    expect((await send('DELETE', `/api/notes/${note.id}?version=1`, undefined, {})).status).toBe(200);
    expect((await send('POST', '/api/notes', { text: 'Agent note' }, BEARER)).status).toBe(201);
  });

  it('sends Cache-Control: no-store on every notes response', async () => {
    const note = await createNote('Cache me');
    const responses = [
      await send('GET', '/api/notes'),
      await send('GET', '/api/notes?limit=0'),
      await send('GET', '/api/notes', undefined, {}),
      await send('GET', '/api/notes', undefined, { Authorization: 'Bearer wrong' }),
      await send('POST', '/api/notes/search', { query: 'cache' }, BEARER),
      await send('POST', '/api/notes/search', { query: '' }),
      await send('GET', `/api/notes/${note.id}`),
      await send('GET', `/api/notes/${randomUUID()}`),
      await send('POST', '/api/notes', { text: 'Another' }),
      await send('POST', '/api/notes', { text: '' }),
      await send('PATCH', `/api/notes/${note.id}`, { pinned: true }),
      await send('PATCH', `/api/notes/${note.id}`, {}),
      await send('DELETE', `/api/notes/${note.id}?version=1`, undefined, BEARER),
      await send('DELETE', `/api/notes/${note.id}?version=1`),
    ];
    for (const res of responses) expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('does not let the notes token open the scratchpad UI route', async () => {
    const { default: scratchpad } = await import('./scratchpad.js');
    app.route('/', scratchpad);
    const refused = await app.request('/api/scratchpad/notes', { headers: BEARER });
    expect(refused.status).toBe(401);
    expect(refused.headers.get('cache-control')).toBeNull();
    expect((await app.request('/api/scratchpad/notes', { headers: COOKIE })).status).toBe(200);
  });

  it('never logs note text or search words and never quotes them in errors', async () => {
    const logged = (['log', 'info', 'warn', 'error', 'debug'] as const)
      .map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    const note = await createNote('secret plan');
    expect((await send('PATCH', `/api/notes/${note.id}`, { text: 'secret plan two', version: 1 })).status).toBe(200);
    expect((await send('POST', '/api/notes', { text: 'secret plan three' }, BEARER)).status).toBe(201);
    const invalidCreate = await send('POST', '/api/notes', { id: 'not-a-uuid', text: 'secret plan bad' });
    expect(invalidCreate.status).toBe(400);
    expect(await invalidCreate.text()).not.toContain('secret');
    const invalidJson = await send('POST', '/api/notes', '{"text": "secret plan');
    expect(invalidJson.status).toBe(400);
    expect(await invalidJson.text()).not.toContain('secret');
    expect((await send('POST', '/api/notes/search', { query: 'secret' }, BEARER)).status).toBe(200);
    const invalidSearch = await send('POST', '/api/notes/search', { query: 'secret', archived: 'nope' });
    expect(invalidSearch.status).toBe(400);
    expect(await invalidSearch.text()).not.toContain('secret');
    expect((await send('POST', '/api/notes/search', '{"query": "secret', BEARER)).status).toBe(400);

    const file = path.join(dir, 'scratchpad', 'notes.json');
    const raw = await fs.readFile(file, 'utf-8');
    await fs.writeFile(file, raw.slice(0, raw.indexOf('two') + 3));
    const broken = await send('POST', '/api/notes/search', { query: 'secret' }, BEARER);
    expect(broken.status).toBe(503);
    expect(await broken.json()).toEqual({ error: 'store_unreadable' });
    expect((await send('GET', '/api/notes')).status).toBe(503);
    expect((await send('GET', `/api/notes/${note.id}`)).status).toBe(503);

    const lines = logged.flatMap((spy) => spy.mock.calls.map((call) => call.map(String).join(' ')));
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join('\n')).not.toContain('secret');
  });

  describe('POST /api/notes/search', () => {
    it('matches every term ignoring case and accents, ranks by occurrences, and filters archived', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(10_000);
      const renew = await createNote('Renew the domain registration');
      vi.setSystemTime(20_000);
      const accents = await createNote('Café résumé and crème brûlée');
      vi.setSystemTime(30_000);
      const repeated = await createNote('domain domain domain notes');
      vi.setSystemTime(40_000);
      const archived = await createNote('domain archived');
      vi.setSystemTime(50_000);
      expect((await send('PATCH', `/api/notes/${archived.id}`, { archived: true })).status).toBe(200);
      events.length = 0;

      const domain = await send('POST', '/api/notes/search', { query: 'domain' }, BEARER);
      expect(domain.status).toBe(200);
      const body = await domain.json() as {
        results: Array<{ note: ScratchpadNote; snippet: string }>; total: number; revision: number;
      };
      expect(body.results.map((result) => result.note.id)).toEqual([repeated.id, renew.id]);
      expect(body).toMatchObject({ total: 2, revision: 5 });
      expect(body.results[0].snippet).toBe('domain domain domain notes');
      expect(events).toEqual([]);

      const withArchived = await (await send('POST', '/api/notes/search', { query: 'DOMAIN', archived: 'include' }, BEARER))
        .json() as typeof body;
      expect(withArchived.results.map((result) => result.note.id)).toEqual([repeated.id, archived.id, renew.id]);
      expect(withArchived.total).toBe(3);

      const onlyArchived = await (await send('POST', '/api/notes/search', { query: 'domain', archived: 'only' }, BEARER))
        .json() as typeof body;
      expect(onlyArchived.results.map((result) => result.note.id)).toEqual([archived.id]);
      expect(onlyArchived.total).toBe(1);

      const accented = await (await send('POST', '/api/notes/search', { query: 'cafe resume' }, BEARER)).json() as typeof body;
      expect(accented.results.map((result) => result.note.id)).toEqual([accents.id]);
      expect(accented.results[0].snippet).toBe('Café résumé and crème brûlée');
      const creme = await (await send('POST', '/api/notes/search', { query: 'CRÈME' }, BEARER)).json() as typeof body;
      expect(creme.results.map((result) => result.note.id)).toEqual([accents.id]);

      const both = await (await send('POST', '/api/notes/search', { query: 'renew domain' }, BEARER)).json() as typeof body;
      expect(both.results.map((result) => result.note.id)).toEqual([renew.id]);
      expect(both.total).toBe(1);
      const split = await (await send('POST', '/api/notes/search', { query: 'renew resume' }, BEARER)).json() as typeof body;
      expect(split).toEqual({ results: [], total: 0, revision: 5 });
      const none = await (await send('POST', '/api/notes/search', { query: 'zzz' }, BEARER)).json() as typeof body;
      expect(none).toEqual({ results: [], total: 0, revision: 5 });
    });

    it('folds final sigma and sharp s, expands compatibility characters, and keeps snippets well formed', async () => {
      type SearchBody = { results: Array<{ note: ScratchpadNote; snippet: string }>; total: number };
      const search = async (query: string) =>
        (await (await send('POST', '/api/notes/search', { query }, BEARER)).json()) as SearchBody;
      const greek = await createNote('Η ΟΔΟΣ ΠΡΟΣ ΤΟ ΣΠΙΤΙ');
      const german = await createNote('Hauptstraße 5');
      const ligature = await createNote('The ﬁnal ﬁle list');
      // Each emoji is two UTF-16 units: a snippet cut through one would leave half of it.
      const astral = await createNote(`${'😀'.repeat(150)} needle ${'🎉'.repeat(150)}`);

      expect((await search('οδός')).results.map((r) => r.note.id)).toEqual([greek.id]);
      expect((await search('ΟΔΟΣ')).results.map((r) => r.note.id)).toEqual([greek.id]);
      expect((await search('HAUPTSTRASSE')).results.map((r) => r.note.id)).toEqual([german.id]);
      expect((await search('straße')).results.map((r) => r.note.id)).toEqual([german.id]);
      expect((await search('final file')).results.map((r) => r.note.id)).toEqual([ligature.id]);

      const needle = await search('needle');
      expect(needle.results.map((r) => r.note.id)).toEqual([astral.id]);
      const snippet = needle.results[0].snippet;
      expect(snippet).toContain('needle');
      expect(snippet.startsWith('…') && snippet.endsWith('…')).toBe(true);
      expect(Array.from(snippet.slice(1, -1)).length).toBeLessThanOrEqual(160);
      expect(snippet).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    });

    it('breaks occurrence ties by pin, then updatedAt, then caps the results at limit', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(1_000);
      const older = await createNote('alpha beta');
      vi.setSystemTime(2_000);
      const newer = await createNote('alpha beta');
      vi.setSystemTime(3_000);
      const pinned = await createNote('alpha beta');
      expect((await send('PATCH', `/api/notes/${pinned.id}`, { pinned: true })).status).toBe(200);
      vi.setSystemTime(4_000);
      const twice = await createNote('alpha alpha beta');

      const result = await (await send('POST', '/api/notes/search', { query: 'alpha' }, BEARER)).json() as {
        results: Array<{ note: ScratchpadNote }>; total: number;
      };
      expect(result.results.map((item) => item.note.id)).toEqual([twice.id, pinned.id, newer.id, older.id]);
      expect(result.total).toBe(4);

      const limited = await (await send('POST', '/api/notes/search', { query: 'alpha', limit: 2 }, BEARER)).json() as {
        results: Array<{ note: ScratchpadNote }>; total: number;
      };
      expect(limited.results.map((item) => item.note.id)).toEqual([twice.id, pinned.id]);
      expect(limited.total).toBe(4);
    });

    it('builds a one-line snippet of the original text centered on the first match', async () => {
      const long = `${'a'.repeat(100)}TARGET${'b'.repeat(100)}`;
      await createNote(long);
      const middle = await (await send('POST', '/api/notes/search', { query: 'target' }, BEARER)).json() as {
        results: Array<{ snippet: string }>;
      };
      expect(middle.results[0].snippet).toBe(`…${long.slice(23, 183)}…`);
      expect(middle.results[0].snippet.slice(1, -1)).toHaveLength(160);

      const startText = `START ${'z'.repeat(300)}`;
      await createNote(startText);
      const start = await (await send('POST', '/api/notes/search', { query: 'start' }, BEARER)).json() as {
        results: Array<{ snippet: string }>;
      };
      expect(start.results[0].snippet).toBe(`${startText.slice(0, 160)}…`);
      expect(start.results[0].snippet.startsWith('START ')).toBe(true);

      const endText = `${'z'.repeat(300)} FINISH`;
      await createNote(endText);
      const end = await (await send('POST', '/api/notes/search', { query: 'finish' }, BEARER)).json() as {
        results: Array<{ snippet: string }>;
      };
      expect(end.results[0].snippet).toBe(`…${endText.slice(147)}`);
      expect(end.results[0].snippet.endsWith('FINISH')).toBe(true);

      const lines = `line one\nline two\n${'x'.repeat(300)}`;
      await createNote(lines);
      const multiline = await (await send('POST', '/api/notes/search', { query: 'one' }, BEARER)).json() as {
        results: Array<{ snippet: string }>;
      };
      expect(multiline.results[0].snippet).not.toContain('\n');
      expect(multiline.results[0].snippet).toContain('line one line two ');

      const accentedText = `préface ${'é'.repeat(10)}`;
      await createNote(accentedText);
      const accented = await (await send('POST', '/api/notes/search', { query: 'preface' }, BEARER)).json() as {
        results: Array<{ snippet: string }>;
      };
      expect(accented.results[0].snippet).toBe(accentedText);

      await createNote('short note');
      const short = await (await send('POST', '/api/notes/search', { query: 'short' }, BEARER)).json() as {
        results: Array<{ snippet: string }>;
      };
      expect(short.results[0].snippet).toBe('short note');
    });

    it('refuses invalid search bodies without echoing the query', async () => {
      const bad: unknown[] = [
        {},
        { query: '' },
        { query: '   ' },
        { query: 'x'.repeat(501) },
        { query: 42 },
        { query: 'ok', archived: 'all' },
        { query: 'ok', limit: 0 },
        { query: 'ok', limit: 101 },
        { query: 'ok', limit: 2.5 },
        { query: 'ok', limit: '10' },
        '{"query": "secret',
      ];
      for (const body of bad) {
        const res = await send('POST', '/api/notes/search', body);
        expect(res.status).toBe(400);
        const text = await res.text();
        expect(JSON.parse(text)).toMatchObject({ error: 'validation_error' });
        expect(text).not.toContain('secret');
      }
      const max = await send('POST', '/api/notes/search', { query: `  ${'a'.repeat(500)}  ` });
      expect(max.status).toBe(200);
      expect(await max.json()).toMatchObject({ results: [], total: 0 });
      expect((await send('POST', '/api/notes/search', { query: 'ok', limit: 100 })).status).toBe(200);
      expect((await send('POST', '/api/notes/search', { query: 'ok', limit: 1 })).status).toBe(200);
    });
  });
});
