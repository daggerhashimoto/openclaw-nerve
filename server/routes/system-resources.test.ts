/** Tests for GET /api/system/resources: who may read it, what it returns, and how often. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { HistoryPoint, ResourcesSnapshot, ResourcesSummary } from '../lib/system-resources/types.js';

const TOKEN = 'calls-token-for-tests-0123456789';
const COOKIE = { Cookie: 'nerve_session_3080=valid-session' };

const SNAPSHOT: ResourcesSnapshot = {
  platform: 'linux',
  sampledAt: 1_800_000_000_000,
  intervalMs: 2000,
  historyWindowMs: 900_000,
  cpu: { percent: 23, perCore: [20, 26], cores: 2, model: 'Test CPU', load: [0.1, 0.2, 0.3], iowait: 1, steal: 0 },
  memory: null,
  disks: null,
  network: null,
  processes: null,
  host: { hostname: 'h', os: 'Test OS', kernel: 'k', uptimeSeconds: 10, nodeVersion: 'v22.0.0', temperatures: null },
};
const SUMMARY: ResourcesSummary = { sampledAt: SNAPSHOT.sampledAt, cpuPercent: 23, memoryPercent: 61, disk: { mount: '/', percent: 48 } };
const HISTORY: HistoryPoint[] = [1, 2, 3].map((n) => ({ t: 1_800_000_000_000 + n * 2000, cpu: n, mem: n, rx: n, tx: n }));

let authEnabled = true;

async function buildApp() {
  const read = vi.fn(async () => ({ snapshot: SNAPSHOT, summary: SUMMARY, history: HISTORY }));
  vi.doMock('../lib/config.js', () => ({
    config: { auth: authEnabled, sessionSecret: 'secret', calls: { token: TOKEN } },
    SESSION_COOKIE_NAME: 'nerve_session_3080',
  }));
  vi.doMock('../lib/session.js', () => ({
    verifySession: (token: string) => (token === 'valid-session' ? { exp: Date.now() + 60_000, iat: Date.now() } : null),
  }));
  vi.doMock('../lib/system-resources/shared-sampler.js', () => ({ getSharedSampler: () => ({ read }) }));

  const { authMiddleware } = await import('../middleware/auth.js');
  const route = await import('./system-resources.js');
  const app = new Hono();
  // The limiter tells clients apart by address, which a test request does not have.
  app.use('*', async (c, next) => { c.set('rateLimitClientId' as never, 'test-client' as never); await next(); });
  app.use('*', authMiddleware);
  app.route('/', route.default);
  return { app, read };
}

describe('GET /api/system/resources', () => {
  beforeEach(() => {
    vi.resetModules();
    authEnabled = true;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('who may read it', () => {
    it('needs the operator session when auth is on', async () => {
      const { app, read } = await buildApp();
      expect((await app.request('/api/system/resources')).status).toBe(401);
      expect((await app.request('/api/system/resources', { headers: { Cookie: 'nerve_session_3080=forged' } })).status).toBe(401);
      expect((await app.request('/api/system/resources?view=summary')).status).toBe(401);
      expect(read).not.toHaveBeenCalled();
    });

    it('is closed to an agent holding the calls token', async () => {
      const { app, read } = await buildApp();
      const res = await app.request('/api/system/resources', { headers: { Authorization: `Bearer ${TOKEN}` } });
      expect(res.status).toBe(401);
      expect((await app.request('/api/system/resources?view=summary', { headers: { Authorization: `Bearer ${TOKEN}` } })).status).toBe(401);
      expect(read).not.toHaveBeenCalled();
    });

    it('serves the signed-in operator', async () => {
      const { app } = await buildApp();
      expect((await app.request('/api/system/resources', { headers: COOKIE })).status).toBe(200);
    });

    it('serves local callers when auth is off, like every other route', async () => {
      authEnabled = false;
      const { app } = await buildApp();
      expect((await app.request('/api/system/resources')).status).toBe(200);
    });
  });

  describe('what it returns', () => {
    it('returns the full snapshot with the history and is never cached', async () => {
      const { app, read } = await buildApp();
      const res = await app.request('/api/system/resources', { headers: COOKIE });
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      const body = await res.json() as ResourcesSnapshot & { history: HistoryPoint[] };
      expect(body.cpu!.percent).toBe(23);
      expect(body.host.nodeVersion).toBe('v22.0.0');
      expect(body.history).toEqual(HISTORY);
      expect(read).toHaveBeenCalledWith({ detail: true });
    });

    it('sends only the points newer than ?since', async () => {
      const { app } = await buildApp();
      const since = HISTORY[1]!.t;
      const body = await (await app.request(`/api/system/resources?since=${since}`, { headers: COOKIE })).json() as { history: HistoryPoint[] };
      expect(body.history).toEqual([HISTORY[2]]);
      const all = await (await app.request('/api/system/resources?since=nonsense', { headers: COOKIE })).json() as { history: HistoryPoint[] };
      expect(all.history).toHaveLength(3);
    });

    it('answers ?view=summary with three numbers and does not ask for the process table', async () => {
      const { app, read } = await buildApp();
      const body = await (await app.request('/api/system/resources?view=summary', { headers: COOKIE })).json();
      expect(body).toEqual(SUMMARY);
      expect(read).toHaveBeenCalledWith({ detail: false });
    });
  });

  it('limits how often one client may ask', async () => {
    const { app } = await buildApp();
    let last = 200;
    let allowed = 0;
    for (let i = 0; i < 200; i++) {
      const res = await app.request('/api/system/resources?view=summary', { headers: COOKIE });
      last = res.status;
      if (res.status === 200) allowed++;
    }
    expect(last).toBe(429);
    // Room for several tabs polling every two seconds, but not unbounded.
    expect(allowed).toBeGreaterThanOrEqual(120);
    expect(allowed).toBeLessThan(200);
  });
});
