/** Tests for the agent log route: entries from several open tabs are stored once. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

describe('agent log routes', () => {
  let dir: string;
  let logPath: string;

  beforeEach(async () => {
    vi.resetModules();
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nerve-agentlog-'));
    logPath = path.join(dir, 'agent-log.json');
    vi.doMock('../lib/config.js', () => ({
      config: { agentLogPath: logPath, agentLogMax: 5 },
    }));
    vi.doMock('../middleware/rate-limit.js', () => ({
      rateLimitGeneral: vi.fn((_c: unknown, next: () => Promise<void>) => next()),
    }));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function buildApp() {
    const mod = await import('./agent-log.js');
    const app = new Hono();
    app.route('/', mod.default);
    return app;
  }

  function post(app: Hono, body: Record<string, unknown>) {
    return app.request('/api/agentlog', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async function read(app: Hono) {
    const res = await app.request('/api/agentlog');
    return await res.json() as Array<Record<string, unknown>>;
  }

  it('appends entries and returns them', async () => {
    const app = await buildApp();
    expect((await post(app, { icon: 'x', text: 'one', ts: 1 })).status).toBe(200);
    expect((await post(app, { icon: 'x', text: 'two', ts: 2 })).status).toBe(200);
    expect((await read(app)).map((e) => e.text)).toEqual(['one', 'two']);
  });

  it('stores an event once when several tabs post it with the same key', async () => {
    const app = await buildApp();
    const entry = { icon: '✦', text: 'finished response', key: 'end|agent:main:main|run-1' };
    const results = await Promise.all([
      post(app, { ...entry, ts: 10 }),
      post(app, { ...entry, ts: 11 }),
      post(app, { ...entry, ts: 12 }),
    ]);
    for (const res of results) {
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
    }

    const log = await read(app);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ text: 'finished response', key: 'end|agent:main:main|run-1' });
  });

  it('keeps entries whose keys differ, and entries without a key', async () => {
    const app = await buildApp();
    await post(app, { icon: '🧠', text: 'thinking…', key: 'start|agent:main:main|run-1', ts: 1 });
    await post(app, { icon: '🧠', text: 'thinking…', key: 'start|agent:main:main|run-2', ts: 2 });
    await post(app, { icon: '🔗', text: 'connected to gateway', ts: 3 });
    await post(app, { icon: '🔗', text: 'connected to gateway', ts: 4 });
    expect(await read(app)).toHaveLength(4);
  });

  it('forgets a key once its entry has rolled off the file', async () => {
    const app = await buildApp();
    await post(app, { icon: 'x', text: 'first', key: 'k1', ts: 1 });
    for (let i = 0; i < 5; i++) await post(app, { icon: 'x', text: `filler ${i}`, ts: 2 + i });
    expect((await read(app)).some((e) => e.key === 'k1')).toBe(false);

    await post(app, { icon: 'x', text: 'first again', key: 'k1', ts: 20 });
    expect((await read(app)).some((e) => e.key === 'k1')).toBe(true);
  });
});
