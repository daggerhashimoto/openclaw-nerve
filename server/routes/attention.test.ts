/** Tests for POST /api/attention/summaries, POST /api/attention/day-summary, GET /api/attention/activity, /api/attention/later and /api/attention/seen. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

describe('attention routes', () => {
  let tmpDir: string;
  let gatewayRpcCallMock: ReturnType<typeof vi.fn>;
  let idle: (() => Promise<void>) | null = null;

  beforeEach(async () => {
    vi.resetModules();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'attention-route-'));
    process.env.NERVE_DATA_DIR = tmpDir;
    gatewayRpcCallMock = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === 'chat.history') {
        return { messages: [{ role: 'user', content: `Hello from ${params.sessionKey as string}`, __openclaw: { id: 'm1' } }] };
      }
      if (method === 'agent') return { status: 'ok', result: { payloads: [{ text: 'It said hello.' }] } };
      throw new Error('unexpected');
    });
  });

  afterEach(async () => {
    await idle?.();
    idle = null;
    delete process.env.NERVE_DATA_DIR;
    delete process.env.NERVE_ATTENTION_SUMMARY_MODEL;
    vi.restoreAllMocks();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function buildApp() {
    vi.doMock('../middleware/rate-limit.js', () => ({
      rateLimitGeneral: vi.fn((_c: unknown, next: () => Promise<void>) => next()),
    }));
    vi.doMock('../lib/gateway-rpc.js', () => ({ gatewayRpcCall: gatewayRpcCallMock }));
    const mod = await import('./attention.js');
    idle = mod.whenSummariesIdle;
    const app = new Hono();
    app.route('/', mod.default);
    return app;
  }

  function post(app: Hono, body: unknown) {
    return app.request('/api/attention/summaries', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it('rejects a body without sessionKeys', async () => {
    const app = await buildApp();
    expect((await post(app, {})).status).toBe(400);
    expect((await post(app, { sessionKeys: [1] })).status).toBe(400);
  });

  it('answers pending first and ready once generated, with the env model as the override', async () => {
    process.env.NERVE_ATTENTION_SUMMARY_MODEL = 'opencode-go/deepseek-v4.1-flash';
    const app = await buildApp();
    const first = await (await post(app, { sessionKeys: ['agent:main:main'] })).json() as { summaries: Record<string, { status: string; text?: string }> };
    expect(first.summaries['agent:main:main'].status).toBe('pending');

    await vi.waitFor(async () => {
      const next = await (await post(app, { sessionKeys: ['agent:main:main'] })).json() as typeof first;
      expect(next.summaries['agent:main:main']).toMatchObject({ status: 'ready', text: 'It said hello.' });
    });

    const agentCalls = gatewayRpcCallMock.mock.calls.filter(([method]) => method === 'agent');
    expect(agentCalls).toHaveLength(1);
    expect(agentCalls[0][1]).toMatchObject({ provider: 'opencode-go', model: 'deepseek-v4.1-flash', modelRun: true, promptMode: 'none' });
    expect(agentCalls[0][3]).toEqual({ expectFinal: true });
  });

  it('dedupes keys and caps how many are answered', async () => {
    const app = await buildApp();
    // Today asks for every chat of the day in one call.
    const keys = Array.from({ length: 60 }, (_, i) => `agent:main:s${i}`);
    const res = await (await post(app, { sessionKeys: [...keys, keys[0]] })).json() as { summaries: Record<string, unknown> };
    expect(Object.keys(res.summaries)).toHaveLength(50);
  });

  describe('day summary', () => {
    const facts = {
      day: '2026-11-28',
      counts: { sessions: 2, done: 1, merged: 1, cronOk: 3, cronFailed: 0 },
      done: ['14:56 PR #458 merged (Render flow cards)'],
      chats: ['Linus, cli'],
      missing: [],
    };

    function postDay(app: Hono, body: unknown) {
      return app.request('/api/attention/day-summary', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    }

    it('rejects facts that are missing or too large', async () => {
      const app = await buildApp();
      expect((await postDay(app, {})).status).toBe(400);
      expect((await postDay(app, { facts: { ...facts, day: 'today' } })).status).toBe(400);
      expect((await postDay(app, { facts: { ...facts, done: Array.from({ length: 61 }, () => 'x') } })).status).toBe(400);
      expect((await postDay(app, { facts: { ...facts, chats: ['x'.repeat(301)] } })).status).toBe(400);
      expect((await postDay(app, { facts: { ...facts, tz: 'x'.repeat(65) } })).status).toBe(400);
      expect(gatewayRpcCallMock).not.toHaveBeenCalled();
    });

    it('preserves optional facts.tz through schema validation to isolate cross-timezone caches while still accepting requests without tz', async () => {
      const app = await buildApp();
      const emptyDone = { ...facts, done: [] };

      // Viewer A (UTC) with empty done list (so only facts.tz distinguishes timezones).
      const utcFirst = await postDay(app, { facts: { ...emptyDone, tz: '  UTC (UTC+00:00)  ' } });
      expect(utcFirst.status).toBe(200);
      await idle?.();
      const utcReady = await (await postDay(app, { facts: { ...emptyDone, tz: 'UTC (UTC+00:00)' } })).json() as { summary: { status: string; text?: string } };
      expect(utcReady.summary).toMatchObject({ status: 'ready', text: 'It said hello.' });

      // Viewer B (Istanbul) must NOT hit Viewer A's cached entry when tz is preserved.
      const istFirst = await (await postDay(app, { facts: { ...emptyDone, tz: 'Europe/Istanbul (UTC+03:00)' } })).json() as { summary: { status: string } };
      expect(istFirst.summary.status).toBe('pending');
      await idle?.();

      const agentCalls = gatewayRpcCallMock.mock.calls.filter(([method]) => method === 'agent');
      expect(agentCalls).toHaveLength(2);

      // Older clients omitting tz still validate cleanly.
      const legacy = await postDay(app, { facts });
      expect(legacy.status).toBe(200);
      await idle?.();
    });

    it('answers pending, then the text, then the cache for the same facts, with the env model', async () => {
      process.env.NERVE_ATTENTION_SUMMARY_MODEL = 'opencode-go/deepseek-v4.1-flash';
      const app = await buildApp();
      const first = await (await postDay(app, { facts })).json() as { summary: { status: string; text?: string } };
      expect(first.summary.status).toBe('pending');

      await vi.waitFor(async () => {
        const next = await (await postDay(app, { facts })).json() as typeof first;
        expect(next.summary).toMatchObject({ status: 'ready', text: 'It said hello.' });
      });
      await postDay(app, { facts });

      const agentCalls = gatewayRpcCallMock.mock.calls.filter(([method]) => method === 'agent');
      expect(agentCalls).toHaveLength(1);
      expect(agentCalls[0][1]).toMatchObject({ agentId: 'main', provider: 'opencode-go', model: 'deepseek-v4.1-flash', modelRun: true, promptMode: 'none' });
      expect(String((agentCalls[0][1] as { message: string }).message)).toContain('14:56 PR #458 merged');
      await idle?.();
      const saved = JSON.parse(await fs.readFile(path.join(tmpDir, 'attention', 'day-summary.json'), 'utf-8')) as { entries: Record<string, { text: string }> };
      expect(saved.entries['2026-11-28'].text).toBe('It said hello.');
    });

    it('answers error when the model call fails, so the client shows its facts alone', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      gatewayRpcCallMock.mockImplementation(async () => { throw new Error('gateway down'); });
      const app = await buildApp();
      expect((await (await postDay(app, { facts })).json() as { summary: { status: string } }).summary.status).toBe('pending');
      await idle?.();
      expect((await (await postDay(app, { facts })).json() as { summary: unknown }).summary).toEqual({ status: 'error' });
      warn.mockRestore();
    });
  });

  describe('activity', () => {
    const START = 1_795_000_000_000;
    const HOUR = 3_600_000;

    function getActivity(app: Hono, query: string) {
      return app.request(`/api/attention/activity${query}`);
    }

    it('rejects a missing or bad start without touching the gateway', async () => {
      const app = await buildApp();
      for (const q of ['', '?start=', '?start=abc', '?start=0', '?start=-5', '?start=Infinity']) {
        const res = await getActivity(app, q);
        expect(res.status).toBe(400);
        expect(await res.json()).toHaveProperty('error');
      }
      expect(gatewayRpcCallMock).not.toHaveBeenCalled();
    });

    it('answers per-agent hourly counts and never any content', async () => {
      gatewayRpcCallMock.mockImplementation(async (method: string, params: Record<string, unknown>) => {
        if (method === 'sessions.list') {
          return { sessions: [
            { key: 'agent:main:main', updatedAt: START + 10 },
            { key: 'agent:main:cron:1', updatedAt: START + 10 },
          ] };
        }
        if (method === 'sessions.usage.logs') {
          expect(params).toEqual({ key: 'agent:main:main', limit: 1000 });
          return { logs: [
            { timestamp: START + 1, role: 'assistant', content: 'SECRET' },
            { timestamp: START + HOUR + 1, role: 'tool', content: 'SECRET' },
            { timestamp: START + 2, role: 'user', content: 'SECRET' },
          ] };
        }
        throw new Error('unexpected');
      });
      const app = await buildApp();
      const res = await getActivity(app, `?start=${START}`);
      expect(res.status).toBe(200);
      const body = await res.json() as { agents: Array<{ agentId: string; hours: number[]; coveredFrom: number | null }> };
      expect(body.agents).toHaveLength(1);
      expect(body.agents[0]).toMatchObject({ agentId: 'main', coveredFrom: null });
      expect(body.agents[0].hours.slice(0, 3)).toEqual([1, 1, 0]);
      expect(JSON.stringify(body)).not.toContain('SECRET');
      const logCalls = gatewayRpcCallMock.mock.calls.filter(([m]) => m === 'sessions.usage.logs');
      expect(logCalls).toHaveLength(1);
      expect(logCalls[0][2]).toBe(15_000);
    });

    it('answers 502 when the session list fails', async () => {
      gatewayRpcCallMock.mockImplementation(async () => { throw new Error('gateway down'); });
      const app = await buildApp();
      const res = await getActivity(app, `?start=${START}`);
      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({ error: 'gateway down' });
    });
  });

  describe('later', () => {
    function postLater(app: Hono, body: unknown) {
      return app.request('/api/attention/later', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    }

    it('parks by time and by change, lists them, and brings one back', async () => {
      const app = await buildApp();
      const until = Date.now() + 3_600_000;
      const byTime = await postLater(app, { key: 'tasks:t1:review', wake: 'time', until });
      expect(byTime.status).toBe(200);
      expect(await byTime.json()).toMatchObject({ entry: { key: 'tasks:t1:review', wake: 'time', until } });
      expect((await postLater(app, { key: 'crons:c1:cron-failed:9', wake: 'change', stamp: 9 })).status).toBe(200);

      const listed = await (await app.request('/api/attention/later')).json() as { later: Array<{ key: string; wake: string }> };
      // Both can be parked in the same millisecond, when the list orders them by key, so the test
      // does not lean on which comes first.
      expect(listed.later.map((entry) => [entry.key, entry.wake]).sort()).toEqual([
        ['crons:c1:cron-failed:9', 'change'],
        ['tasks:t1:review', 'time'],
      ]);

      // Brought back, its entry wakes now: listed as woken, so the board reads it as back.
      const removed = await app.request(`/api/attention/later?key=${encodeURIComponent('tasks:t1:review')}`, { method: 'DELETE' });
      expect(await removed.json()).toEqual({ ok: true, removed: true });
      const after = await (await app.request('/api/attention/later')).json() as { later: Array<{ key: string; wake: string; until?: number }> };
      const woken = after.later.find((entry) => entry.key === 'tasks:t1:review');
      expect(woken).toMatchObject({ wake: 'time' });
      expect(woken!.until).toBeLessThanOrEqual(Date.now());

      // Kept in the Nerve data dir, beside the other attention files.
      await idle?.();
      const file = JSON.parse(await fs.readFile(path.join(tmpDir, 'attention', 'later.json'), 'utf-8')) as { entries: Array<{ key: string }> };
      expect(file.entries.map((entry) => entry.key).sort()).toEqual(['crons:c1:cron-failed:9', 'tasks:t1:review']);
    });

    it('rejects a time in the past, a wake it does not know, and a delete without a key', async () => {
      const app = await buildApp();
      expect((await postLater(app, { key: 'a', wake: 'time', until: Date.now() - 1 })).status).toBe(400);
      expect((await postLater(app, { key: 'a', wake: 'time' })).status).toBe(400);
      expect((await postLater(app, { key: 'a', wake: 'tomorrow' })).status).toBe(400);
      expect((await postLater(app, { wake: 'change' })).status).toBe(400);
      expect((await app.request('/api/attention/later', { method: 'DELETE' })).status).toBe(400);
    });
  });

  describe('seen', () => {
    function postSeen(app: Hono, body: unknown) {
      return app.request('/api/attention/seen', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    }
    const listSeen = async (app: Hono) => (await (await app.request('/api/attention/seen')).json() as { seen: string[] }).seen;

    it('keeps the keys marked seen, lists them oldest first, and writes them to the data dir', async () => {
      const app = await buildApp();
      expect(await listSeen(app)).toEqual([]);
      const first = await postSeen(app, { keys: ['tasks:t1:task-failed:5', 'crons:c1:cron-failed:6'] });
      expect(first.status).toBe(200);
      expect(await first.json()).toEqual({ ok: true });
      // Marked again from another device: it becomes the newest, and nothing is listed twice.
      await postSeen(app, { keys: ['tasks:t1:task-failed:5', 'tasks:t2:task-failed:7'] });
      expect(await listSeen(app)).toEqual(['crons:c1:cron-failed:6', 'tasks:t1:task-failed:5', 'tasks:t2:task-failed:7']);

      // Kept in the Nerve data dir, beside the other attention files.
      await idle?.();
      const file = JSON.parse(await fs.readFile(path.join(tmpDir, 'attention', 'seen.json'), 'utf-8')) as { keys: string[] };
      expect(file.keys).toEqual(['crons:c1:cron-failed:6', 'tasks:t1:task-failed:5', 'tasks:t2:task-failed:7']);
    });

    it('rejects a body without keys, an empty list, an empty key, and more keys than are kept', async () => {
      const app = await buildApp();
      expect((await postSeen(app, {})).status).toBe(400);
      expect((await postSeen(app, { keys: [] })).status).toBe(400);
      expect((await postSeen(app, { keys: [''] })).status).toBe(400);
      expect((await postSeen(app, { keys: ['   '] })).status).toBe(400);
      expect((await postSeen(app, { keys: [1] })).status).toBe(400);
      expect((await postSeen(app, { keys: Array.from({ length: 501 }, (_, index) => `k${index}`) })).status).toBe(400);
      expect(await listSeen(app)).toEqual([]);
    });
  });

  it('[D-48/M6 + CR#7] returns 500 with fixed non-leaking error messages and server logs when later/seen persistence fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const blocker = path.join(tmpDir, 'blocker-file');
      await fs.writeFile(blocker, 'not a directory');
      process.env.NERVE_DATA_DIR = blocker;
      const app = await buildApp();

      const laterRes = await app.request('/api/attention/later', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'tasks:t1:review', wake: 'change', stamp: 1 }),
      });
      expect(laterRes.status).toBe(500);
      const laterBody = (await laterRes.json()) as { error: string };
      expect(laterBody).toEqual({ error: 'Could not save later entry' });
      expect(laterBody.error).not.toContain(tmpDir);

      const seenRes = await app.request('/api/attention/seen', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keys: ['tasks:t1:task-failed:5'] }),
      });
      expect(seenRes.status).toBe(500);
      const seenBody = (await seenRes.json()) as { error: string };
      expect(seenBody).toEqual({ error: 'Could not save seen keys' });
      expect(seenBody.error).not.toContain(tmpDir);

      expect(errSpy).toHaveBeenCalledWith('[attention-later] could not save entry:', expect.any(Error));
      expect(errSpy).toHaveBeenCalledWith('[attention-seen] could not save keys:', expect.any(Error));

      // Also cover DELETE /api/attention/later persistence failure
      vi.resetModules();
      process.env.NERVE_DATA_DIR = tmpDir;
      const app2 = await buildApp();
      const parked = await app2.request('/api/attention/later', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'tasks:t-del:review', wake: 'change', stamp: 1 }),
      });
      expect(parked.status).toBe(200);
      const writeSpy = vi.spyOn(fsSync.promises, 'writeFile').mockRejectedValueOnce(new Error(`EACCES: ${tmpDir}/secret.tmp`));
      try {
        const delRes = await app2.request('/api/attention/later?key=tasks%3At-del%3Areview', { method: 'DELETE' });
        expect(delRes.status).toBe(500);
        const delBody = (await delRes.json()) as { error: string };
        expect(delBody).toEqual({ error: 'Could not save later entry' });
        expect(delBody.error).not.toContain(tmpDir);
        expect(errSpy).toHaveBeenCalledWith('[attention-later] could not remove entry:', expect.any(Error));
      } finally {
        writeSpy.mockRestore();
      }
    } finally {
      errSpy.mockRestore();
      warn.mockRestore();
    }
  });
});
