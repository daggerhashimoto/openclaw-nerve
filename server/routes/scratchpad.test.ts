/** Tests for /api/scratchpad/notes: status codes, live events, and note text staying out of the logs. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ScratchpadNote } from '../lib/scratchpad-store.js';

describe('scratchpad routes', () => {
  let dir: string;
  let app: Hono;
  let events: Array<{ event: string; data: unknown }>;

  beforeEach(async () => {
    vi.resetModules();
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'scratchpad-route-'));
    process.env.NERVE_DATA_DIR = dir;
    const { broadcaster } = await import('./events.js');
    events = [];
    broadcaster.on('message', ({ event, data }: { event: string; data: unknown }) => events.push({ event, data }));
    const { errorHandler } = await import('../middleware/error-handler.js');
    app = new Hono();
    app.onError(errorHandler);
    app.route('/', (await import('./scratchpad.js')).default);
  });

  afterEach(async () => {
    delete process.env.NERVE_DATA_DIR;
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true });
  });

  function send(method: string, url: string, body?: unknown) {
    return app.request(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  }

  async function create(text = 'Buy milk'): Promise<ScratchpadNote> {
    const res = await send('POST', '/api/scratchpad/notes', { id: randomUUID(), text });
    expect(res.status).toBe(201);
    return ((await res.json()) as { note: ScratchpadNote }).note;
  }

  function failDirectorySyncOnce() {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { open } = fs;
    const sync = vi.fn().mockRejectedValueOnce(Object.assign(new Error('I/O failure'), { code: 'EIO' }))
      .mockResolvedValue(undefined);
    vi.spyOn(fs, 'open').mockImplementation(async (name, flags, mode) => {
      if (name !== path.join(dir, 'scratchpad')) return open(name, flags, mode);
      return { sync, close: async () => {} } as unknown as fs.FileHandle;
    });
  }

  it('creates once, broadcasts once, and answers a retry with the same note', async () => {
    const input = { id: randomUUID(), text: 'Buy milk', createdAt: 1_000 };
    const first = await send('POST', '/api/scratchpad/notes', input);
    const again = await send('POST', '/api/scratchpad/notes', input);
    expect([first.status, again.status]).toEqual([201, 200]);
    const body = await first.json() as { note: ScratchpadNote };
    expect(await again.json()).toEqual(body);
    expect(events).toEqual([{ event: 'scratchpad.changed', data: { revision: 1, note: body.note } }]);
    expect(await (await app.request('/api/scratchpad/notes')).json()).toEqual({ notes: [body.note], revision: 1 });
  });

  it('acknowledges and broadcasts a committed create even when marker removal needs a retry', async () => {
    const cleanup = vi.spyOn(fs, 'rm').mockRejectedValueOnce(new Error('busy'));
    const note = await create();
    expect(events).toEqual([{ event: 'scratchpad.changed', data: { revision: 1, note } }]);
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(await fs.readdir(path.join(dir, 'scratchpad'))).toEqual(['notes.json']);
  });

  it.each(['POST', 'PATCH', 'DELETE'])('broadcasts a %s once on retry after a failed directory sync', async (method) => {
    const id = method === 'POST' ? randomUUID() : (await create()).id;
    const notes = '/api/scratchpad/notes';
    const url = method === 'POST' ? notes : `${notes}/${id}${method === 'DELETE' ? '?version=1' : ''}`;
    const body = method === 'POST' ? { id, text: 'First' } : method === 'PATCH' ? { text: 'Edit', version: 1 } : undefined;
    events.length = 0;
    failDirectorySyncOnce();
    expect((await send(method, url, body)).status).toBe(500);
    expect(events).toEqual([]);
    const retry = await send(method, url, body);
    expect(retry.status).toBe(200);
    const result = await retry.json() as { note?: ScratchpadNote; changed?: boolean };
    if (method === 'PATCH') expect(result.changed).toBe(false);
    const data = method === 'DELETE' ? { revision: 2, deletedId: id } : { revision: method === 'POST' ? 1 : 2, note: result.note };
    expect(events).toEqual([{ event: 'scratchpad.changed', data }]);
    expect((await send(method, url, body)).status).toBe(200);
    expect(events).toHaveLength(1);
  });

  it('broadcasts the pending note, not the unrelated note in the next no-op request', async () => {
    const existing = await create();
    const pending = { id: randomUUID(), text: 'Pending' };
    failDirectorySyncOnce();
    expect((await send('POST', '/api/scratchpad/notes', pending)).status).toBe(500);
    expect((await send('PATCH', `/api/scratchpad/notes/${existing.id}`, { pinned: false })).status).toBe(200);
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ event: 'scratchpad.changed', data: { revision: 2, note: pending } });
  });

  it('broadcasts a missed change on the next successful read without repeating it on retry', async () => {
    const pending = { id: randomUUID(), text: 'Pending' };
    failDirectorySyncOnce();
    expect((await send('POST', '/api/scratchpad/notes', pending)).status).toBe(500);
    expect((await app.request('/api/scratchpad/notes')).status).toBe(200);
    expect(events[0]).toMatchObject({ event: 'scratchpad.changed', data: { revision: 1, note: pending } });
    expect((await send('POST', '/api/scratchpad/notes', pending)).status).toBe(200);
    expect(events).toHaveLength(1);
  });

  it('refuses a body it cannot store', async () => {
    const id = randomUUID();
    const bad = [
      '{"text": "secret plan',
      { id: 'not-a-uuid', text: 'x' },
      { id, text: '  \n ' },
      { id, text: 'x'.repeat(20_001) },
      { id, text: 'x', createdAt: 'yesterday' },
    ];
    for (const body of bad) expect((await send('POST', '/api/scratchpad/notes', body)).status).toBe(400);
    const note = await create();
    for (const body of [{}, { text: 'No version' }, { pinned: 'yes' }]) {
      expect((await send('PATCH', `/api/scratchpad/notes/${note.id}`, body)).status).toBe(400);
    }
    expect((await send('DELETE', `/api/scratchpad/notes/${note.id}`)).status).toBe(400);
  });

  it('answers a stale edit and a stale delete with the newer note', async () => {
    const note = await create();
    await send('PATCH', `/api/scratchpad/notes/${note.id}`, { text: 'Buy oat milk', version: 1 });
    for (const res of [
      await send('PATCH', `/api/scratchpad/notes/${note.id}`, { text: 'Buy bread', version: 1 }),
      await send('DELETE', `/api/scratchpad/notes/${note.id}?version=1`),
    ]) {
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: 'version_conflict', latest: { text: 'Buy oat milk', version: 2 } });
    }
  });

  it('distinguishes a PATCH that changed the note from one that only reports the file revision', async () => {
    const note = await create();
    const url = `/api/scratchpad/notes/${note.id}`;
    expect(await (await send('PATCH', url, { pinned: true })).json()).toMatchObject({ changed: true, revision: 2 });
    await create('Another note');
    expect(await (await send('PATCH', url, { pinned: true })).json()).toMatchObject({ changed: false, revision: 3 });
    expect(events).toHaveLength(3);
  });

  it('pins, archives, restores and deletes, and broadcasts each change', async () => {
    const note = await create();
    const url = `/api/scratchpad/notes/${note.id}`;
    await send('PATCH', url, { pinned: true });
    await send('PATCH', url, { pinned: true });
    await send('PATCH', url, { archived: true });
    await send('PATCH', url, { archived: false });
    expect((await send('DELETE', `${url}?version=1`)).status).toBe(200);
    expect((await send('DELETE', `${url}?version=1`)).status).toBe(200);
    expect(events.map(({ data }) => (data as { revision: number }).revision)).toEqual([1, 2, 3, 4, 5]);
    expect(events.at(-1)!.data).toEqual({ revision: 5, deletedId: note.id });
    expect((await send('PATCH', url, { pinned: true })).status).toBe(410);
    expect((await send('POST', '/api/scratchpad/notes', { id: note.id, text: 'Back?' })).status).toBe(410);
    expect((await send('PATCH', `/api/scratchpad/notes/${randomUUID()}`, { pinned: true })).status).toBe(404);
  });

  it('never writes note text to the server log, not even for a broken file', async () => {
    const logged = (['log', 'info', 'warn', 'error', 'debug'] as const)
      .map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    const note = await create('secret plan');
    await send('PATCH', `/api/scratchpad/notes/${note.id}`, { text: 'secret plan two', version: 9 });
    await send('POST', '/api/scratchpad/notes', '{"text": "secret plan');
    const file = path.join(dir, 'scratchpad', 'notes.json');
    const raw = await fs.readFile(file, 'utf-8');
    await fs.writeFile(file, raw.slice(0, raw.indexOf('plan') + 4));
    const res = await app.request('/api/scratchpad/notes');
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'store_unreadable' });
    const lines = logged.flatMap((spy) => spy.mock.calls.map((call) => call.map(String).join(' ')));
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join('\n')).not.toContain('secret');
  });
});
