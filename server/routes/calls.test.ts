/** Tests for /api/calls: token vs cookie auth, policy responses, long-poll, SSE events. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

interface MockConfig {
  auth: boolean;
  sessionSecret: string;
  calls: {
    token: string;
    ringSeconds: number;
    maxPerHour: number;
    quietHours: string;
    timeZone: string;
    dataDir: string;
  };
}

const TOKEN = 'calls-token-for-tests-0123456789';
const COOKIE = { Cookie: 'nerve_session_3080=valid-session' };
const BEARER = { Authorization: `Bearer ${TOKEN}` };
const CALL = { sessionKey: 'agent:linus:main', reason: 'The deploy needs a yes or no.' };

let mockConfig: MockConfig;

async function buildApp() {
  const broadcast = vi.fn();
  const registerNativeCallNotifier = vi.fn(() => null);
  const verifySession = vi.fn((token: string) => (token === 'valid-session' ? { exp: Date.now() + 60_000, iat: Date.now() } : null));

  vi.doMock('../lib/config.js', () => ({ config: mockConfig, SESSION_COOKIE_NAME: 'nerve_session_3080' }));
  vi.doMock('../lib/session.js', () => ({ verifySession }));
  vi.doMock('./events.js', () => ({ broadcast }));
  vi.doMock('../lib/native-push/index.js', () => ({ registerNativeCallNotifier }));
  vi.doMock('../middleware/rate-limit.js', () => ({
    rateLimitGeneral: vi.fn((_c: unknown, next: () => Promise<void>) => next()),
  }));

  const { authMiddleware } = await import('../middleware/auth.js');
  const route = await import('./calls.js');
  const store = await import('../lib/call-requests.js');

  const app = new Hono();
  app.use('*', authMiddleware);
  app.route('/', route.default);
  return { app, broadcast, registerNativeCallNotifier, store };
}

function request(app: Hono, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  return app.request(path, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

describe('/api/calls', () => {
  let resetStore: (() => void) | null = null;

  beforeEach(() => {
    vi.resetModules();
    mockConfig = {
      auth: true,
      sessionSecret: 'secret',
      calls: { token: TOKEN, ringSeconds: 45, maxPerHour: 3, quietHours: 'off', timeZone: 'UTC', dataDir: '' },
    };
  });

  afterEach(() => {
    resetStore?.();
    resetStore = null;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function setup() {
    // An empty dataDir keeps the store in memory.
    const built = await buildApp();
    resetStore = built.store.resetCallRequestStore;
    return built;
  }

  it('lets an agent place a call with the calls token and broadcasts call.incoming', async () => {
    const { app, broadcast } = await setup();

    const res = await request(app, 'POST', '/api/calls', CALL, BEARER);
    expect(res.status).toBe(201);
    const body = await res.json() as { request: { id: string; state: string; agentId: string; urgency: string } };
    expect(body.request).toMatchObject({ state: 'ringing', agentId: 'linus', urgency: 'normal' });
    expect(broadcast).toHaveBeenCalledWith('call.incoming', { request: expect.objectContaining({ id: body.request.id }) });

    const read = await request(app, 'GET', `/api/calls/${body.request.id}`, undefined, BEARER);
    expect(read.status).toBe(200);

    const cancel = await request(app, 'POST', `/api/calls/${body.request.id}/cancel`, {}, BEARER);
    expect(cancel.status).toBe(200);
    expect(broadcast).toHaveBeenLastCalledWith('call.updated', { request: expect.objectContaining({ state: 'cancelled' }) });
  });

  it('hands the call-request store to native push so agent calls ring the Android app', async () => {
    const { registerNativeCallNotifier, store } = await setup();

    expect(registerNativeCallNotifier).toHaveBeenCalledTimes(1);
    expect(registerNativeCallNotifier).toHaveBeenCalledWith(store.addCallRequestNotifier);
  });

  it('rejects a wrong or missing credential', async () => {
    const { app } = await setup();
    expect((await request(app, 'POST', '/api/calls', CALL)).status).toBe(401);
    expect((await request(app, 'POST', '/api/calls', CALL, { Authorization: 'Bearer nope' })).status).toBe(401);
    expect((await request(app, 'POST', '/api/calls', CALL, { Cookie: 'nerve_session_3080=forged' })).status).toBe(401);
    // A calls token never opens other API routes.
    expect((await request(app, 'GET', '/api/voice-call/catalog', undefined, BEARER)).status).toBe(401);
  });

  it('keeps answer, decline and the missed list operator-only', async () => {
    const { app } = await setup();
    const created = await (await request(app, 'POST', '/api/calls', CALL, BEARER)).json() as { request: { id: string } };
    const id = created.request.id;

    expect((await request(app, 'GET', '/api/calls', undefined, BEARER)).status).toBe(403);
    expect((await request(app, 'POST', `/api/calls/${id}/answer`, {}, BEARER)).status).toBe(403);
    expect((await request(app, 'POST', `/api/calls/${id}/decline`, {}, BEARER)).status).toBe(403);
    expect((await request(app, 'POST', '/api/calls/seen', {}, BEARER)).status).toBe(403);

    const list = await request(app, 'GET', '/api/calls', undefined, COOKIE);
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({ active: { id }, missed: [], unseenMissed: 0 });

    const answered = await request(app, 'POST', `/api/calls/${id}/answer`, {}, COOKIE);
    expect(answered.status).toBe(200);
    expect(await answered.json()).toMatchObject({ request: { id, state: 'answered' } });

    const again = await request(app, 'POST', `/api/calls/${id}/decline`, {}, COOKIE);
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ code: 'not_ringing', request: { state: 'answered' } });
  });

  it('judges a bearer token on its own even when auth is off', async () => {
    mockConfig.auth = false;
    const { app } = await setup();
    expect((await request(app, 'POST', '/api/calls', CALL, { Authorization: 'Bearer wrong' })).status).toBe(401);
    expect((await request(app, 'POST', '/api/calls', CALL)).status).toBe(201);
  });

  it('refuses token callers when NERVE_CALLS_TOKEN is unset', async () => {
    mockConfig.calls.token = '';
    const { app } = await setup();
    expect((await request(app, 'POST', '/api/calls', CALL, { Authorization: 'Bearer anything' })).status).toBe(401);
    expect((await request(app, 'POST', '/api/calls', CALL, COOKIE)).status).toBe(201);
  });

  it('validates the request body', async () => {
    const { app } = await setup();
    const bare = await request(app, 'POST', '/api/calls', { ...CALL, sessionKey: 'main' }, BEARER);
    expect(bare.status).toBe(400);
    const mismatch = await request(app, 'POST', '/api/calls', { ...CALL, agentId: 'tess' }, BEARER);
    expect(mismatch.status).toBe(400);
    const empty = await request(app, 'POST', '/api/calls', { ...CALL, reason: '   ' }, BEARER);
    expect(empty.status).toBe(400);
    const badUrgency = await request(app, 'POST', '/api/calls', { ...CALL, urgency: 'panic' }, BEARER);
    expect(badUrgency.status).toBe(400);
    expect((await request(app, 'GET', '/api/calls/not-an-id', undefined, BEARER)).status).toBe(400);
    expect((await request(app, 'GET', '/api/calls/call_doesnotexist', undefined, BEARER)).status).toBe(404);
  });

  it('maps busy, quiet hours and rate limits to 409 and 429', async () => {
    const { app } = await setup();
    const first = await (await request(app, 'POST', '/api/calls', CALL, BEARER)).json() as { request: { id: string } };

    const busy = await request(app, 'POST', '/api/calls', { ...CALL, sessionKey: 'agent:tess:main' }, BEARER);
    expect(busy.status).toBe(409);
    expect(await busy.json()).toMatchObject({ code: 'busy', active: { id: first.request.id, agentId: 'linus' } });

    await request(app, 'POST', `/api/calls/${first.request.id}/decline`, {}, COOKIE);
    for (let i = 0; i < 2; i += 1) {
      const next = await (await request(app, 'POST', '/api/calls', CALL, BEARER)).json() as { request: { id: string } };
      await request(app, 'POST', `/api/calls/${next.request.id}/cancel`, {}, BEARER);
    }
    const limited = await request(app, 'POST', '/api/calls', CALL, BEARER);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toMatch(/^\d+$/);
    expect(await limited.json()).toMatchObject({ code: 'rate_limited' });
  });

  it('refuses normal calls during quiet hours', async () => {
    // The window ends at 23:59, so pin the clock inside it.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-15T12:00:00Z'));
    mockConfig.calls.quietHours = '00:00-23:59';
    const { app } = await setup();
    const quiet = await request(app, 'POST', '/api/calls', CALL, BEARER);
    expect(quiet.status).toBe(409);
    expect(await quiet.json()).toMatchObject({ code: 'quiet_hours' });
    const critical = await request(app, 'POST', '/api/calls', { ...CALL, urgency: 'critical' }, BEARER);
    expect(critical.status).toBe(201);
  });

  it('records which operator client answered or declined', async () => {
    const { app } = await setup();
    const first = await (await request(app, 'POST', '/api/calls', CALL, BEARER)).json() as { request: { id: string } };
    const answered = await request(app, 'POST', `/api/calls/${first.request.id}/answer`, { clientId: 'op_abcdef123456' }, COOKIE);
    expect(answered.status).toBe(200);
    expect(await answered.json()).toMatchObject({ request: { state: 'answered', resolvedBy: 'op_abcdef123456' } });
    // A retry from the same window sees its own answer on the 409.
    const retried = await request(app, 'POST', `/api/calls/${first.request.id}/answer`, { clientId: 'op_abcdef123456' }, COOKIE);
    expect(retried.status).toBe(409);
    expect(await retried.json()).toMatchObject({ code: 'not_ringing', request: { resolvedBy: 'op_abcdef123456' } });

    const second = await (await request(app, 'POST', '/api/calls', CALL, BEARER)).json() as { request: { id: string } };
    const declined = await request(app, 'POST', `/api/calls/${second.request.id}/decline`, { clientId: 'not valid!' }, COOKIE);
    expect(declined.status).toBe(200);
    const body = await declined.json() as { request: { state: string; resolvedBy?: string } };
    expect(body.request.state).toBe('declined');
    expect(body.request.resolvedBy).toBeUndefined();
  });

  it('long-polls a ringing request until the operator answers', async () => {
    const { app } = await setup();
    const created = await (await request(app, 'POST', '/api/calls', CALL, BEARER)).json() as { request: { id: string } };
    const id = created.request.id;

    const polling = request(app, 'GET', `/api/calls/${id}?waitMs=30000`, undefined, BEARER);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await request(app, 'POST', `/api/calls/${id}/answer`, {}, COOKIE);
    const res = await polling;
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ request: { id, state: 'answered' } });
  });

  it('reports missed calls, marks them seen and dismisses them', async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 10, 28, 12), toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { app, broadcast } = await setup();
    const created = await (await request(app, 'POST', '/api/calls', CALL, BEARER)).json() as { request: { id: string } };
    vi.advanceTimersByTime(45_000);
    expect(broadcast).toHaveBeenLastCalledWith('call.updated', { request: expect.objectContaining({ state: 'missed' }) });

    const list = await (await request(app, 'GET', '/api/calls', undefined, COOKIE)).json() as {
      active: unknown; missed: Array<{ id: string }>; unseenMissed: number;
    };
    expect(list.active).toBeNull();
    expect(list.missed.map((entry) => entry.id)).toEqual([created.request.id]);
    expect(list.unseenMissed).toBe(1);

    const seen = await request(app, 'POST', '/api/calls/seen', {}, COOKIE);
    expect(await seen.json()).toMatchObject({ ok: true, changed: 1, unseenMissed: 0 });

    const dismissed = await request(app, 'POST', `/api/calls/${created.request.id}/dismiss`, {}, COOKIE);
    expect(dismissed.status).toBe(200);
    const after = await (await request(app, 'GET', '/api/calls', undefined, COOKIE)).json() as { missed: unknown[] };
    expect(after.missed).toEqual([]);
  });
});
