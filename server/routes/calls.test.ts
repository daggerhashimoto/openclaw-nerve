/** Tests for /api/calls: token vs cookie auth, policy responses, long-poll, SSE events, native push. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { openPayload } from '../lib/native-push/crypto.js';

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
  nativePush: {
    provider: string;
    fcmServiceAccountFile: string;
    fcmClientConfigFile: string;
    fcmAppId: string;
    fcmApiKey: string;
    fcmSenderId: string;
    androidPackage: string;
    dataDir: string;
  };
}

const ANDROID_PACKAGE = 'io.github.daggerhashimoto.nerve';

/** Native push as production runs it with NERVE_NATIVE_PUSH unset. */
function nativePushOff(): MockConfig['nativePush'] {
  return {
    provider: '',
    fcmServiceAccountFile: '',
    fcmClientConfigFile: '',
    fcmAppId: '',
    fcmApiKey: '',
    fcmSenderId: '',
    androidPackage: ANDROID_PACKAGE,
    dataDir: '/nonexistent/native',
  };
}

const TOKEN = 'calls-token-for-tests-0123456789';
const COOKIE = { Cookie: 'nerve_session_3080=valid-session' };
const BEARER = { Authorization: `Bearer ${TOKEN}` };
const CALL = { sessionKey: 'agent:linus:main', reason: 'The deploy needs a yes or no.' };

let mockConfig: MockConfig;

const EMPTY_PUSH_RESULT = { attempted: 0, delivered: 0, pruned: 0, failed: 0, failures: [] };

async function buildApp() {
  const broadcast = vi.fn();
  const sendPush = vi.fn(async () => EMPTY_PUSH_RESULT);
  const verifySession = vi.fn((token: string) => (token === 'valid-session' ? { exp: Date.now() + 60_000, iat: Date.now() } : null));

  vi.doMock('../lib/config.js', () => ({ config: mockConfig, SESSION_COOKIE_NAME: 'nerve_session_3080' }));
  vi.doMock('../lib/session.js', () => ({ verifySession }));
  vi.doMock('./events.js', () => ({ broadcast }));
  vi.doMock('../lib/agent-names.js', () => ({ lookupAgentDisplayName: vi.fn(async () => 'Linus') }));
  vi.doMock('../lib/push/send.js', () => ({ sendPush }));
  vi.doMock('../middleware/rate-limit.js', () => ({
    rateLimitGeneral: vi.fn((_c: unknown, next: () => Promise<void>) => next()),
  }));

  const { authMiddleware } = await import('../middleware/auth.js');
  const route = await import('./calls.js');
  const store = await import('../lib/call-requests.js');

  const app = new Hono();
  app.use('*', authMiddleware);
  app.route('/', route.default);
  return { app, broadcast, store, sendPush };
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
      nativePush: nativePushOff(),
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

  it('rings subscribed PWAs on web push and closes the ring when the call ends', async () => {
    const { app, sendPush } = await setup();

    const created = await request(app, 'POST', '/api/calls', CALL, BEARER);
    expect(created.status).toBe(201);
    const { request: call } = await created.json() as { request: { id: string } };

    await vi.waitFor(() => expect(sendPush).toHaveBeenCalledTimes(1));
    expect(sendPush.mock.calls[0][0]).toMatchObject({
      kind: 'call',
      title: 'Linus wants to talk',
      body: CALL.reason,
      tag: `call:${call.id}`,
      url: `/?call=${call.id}`,
      data: { callId: call.id },
      actions: [
        { action: 'answer', title: 'Answer' },
        { action: 'decline', title: 'Decline' },
      ],
    });

    const declined = await request(app, 'POST', `/api/calls/${call.id}/decline`, {}, COOKIE);
    expect(declined.status).toBe(200);
    await vi.waitFor(() => expect(sendPush).toHaveBeenCalledTimes(2));
    expect(sendPush.mock.calls[1][0]).toMatchObject({
      kind: 'call-cancel',
      title: 'Call ended',
      tag: `call:${call.id}`,
      url: `/?call=${call.id}`,
    });

    // A retry of an action that already ended the call must not send a second cancel.
    expect((await request(app, 'POST', `/api/calls/${call.id}/decline`, {}, COOKIE)).status).toBe(409);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sendPush).toHaveBeenCalledTimes(2);
  });

  it('does not let a failing web push abort the call lifecycle', async () => {
    const { app, sendPush } = await setup();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    sendPush.mockRejectedValue(new Error('NERVE_VAPID_PUBLIC_KEY and NERVE_VAPID_PRIVATE_KEY must be set together.'));

    const created = await request(app, 'POST', '/api/calls', CALL, BEARER);
    expect(created.status).toBe(201);
    const { request: call } = await created.json() as { request: { id: string } };
    await vi.waitFor(() => expect(sendPush).toHaveBeenCalledTimes(1));

    const cancelled = await request(app, 'POST', `/api/calls/${call.id}/cancel`, {}, BEARER);
    expect(cancelled.status).toBe(200);
    await vi.waitFor(() => expect(sendPush).toHaveBeenCalledTimes(2));
    expect(warn.mock.calls.some(([message]) => String(message).includes('[push]'))).toBe(true);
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

  it('answers the list from one reading of the clock', async () => {
    const { app, store } = await setup();
    const calls = store.getCallRequestStore();
    const getActive = vi.spyOn(calls, 'getActive');
    const listMissed = vi.spyOn(calls, 'listMissed');
    const unseen = vi.spyOn(calls, 'unseenMissedCount');

    const res = await request(app, 'GET', '/api/calls', undefined, COOKIE);
    expect(res.status).toBe(200);
    const times = new Set([
      ...getActive.mock.calls.map(([now]) => now),
      ...listMissed.mock.calls.map(([now]) => now),
      ...unseen.mock.calls.map(([now]) => now),
    ]);
    expect(times.size).toBe(1);
    expect(typeof [...times][0]).toBe('number');
  });

  it('dismisses a call whose ring window closed before its timer ran', async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 10, 28, 12), toFake: ['Date'] });
    const { app } = await setup();
    const created = await (await request(app, 'POST', '/api/calls', CALL, BEARER)).json() as { request: { id: string } };
    // Time passes while the timer cannot fire (it is not faked), as when the event loop is busy.
    vi.setSystemTime(Date.UTC(2026, 10, 28, 12, 0, 46));

    const seen = await request(app, 'POST', '/api/calls/seen', {}, COOKIE);
    expect(await seen.json()).toMatchObject({ ok: true, changed: 1, unseenMissed: 0 });
    const dismissed = await request(app, 'POST', `/api/calls/${created.request.id}/dismiss`, {}, COOKIE);
    expect(dismissed.status).toBe(200);
    expect(await dismissed.json()).toMatchObject({ request: { state: 'missed' } });
  });

  it('judges an answer by when the body was read, not when it was sent', async () => {
    const { app, store } = await setup();
    const created = await (await request(app, 'POST', '/api/calls', CALL, BEARER)).json() as { request: { id: string } };
    const answer = vi.spyOn(store.getCallRequestStore(), 'answer');

    const sentAt = Date.now();
    const slowBody = new ReadableStream<Uint8Array>({
      start(controller) {
        setTimeout(() => {
          controller.enqueue(new TextEncoder().encode(JSON.stringify({ clientId: 'op_abcdef123456' })));
          controller.close();
        }, 60);
      },
    });
    const res = await app.request(`/api/calls/${created.request.id}/answer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...COOKIE },
      body: slowBody,
      duplex: 'half',
    } as RequestInit);
    expect(res.status).toBe(200);
    expect(answer).toHaveBeenCalledTimes(1);
    expect(answer.mock.calls[0][1]).toBeGreaterThanOrEqual(sentAt + 50);
    expect(answer.mock.calls[0][2]).toBe('op_abcdef123456');
  });
});

describe('/api/calls native push', () => {
  let dir: string;
  let resetStore: (() => void) | null = null;
  let flushDevices: (() => Promise<void>) | null = null;

  beforeEach(() => {
    vi.resetModules();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nerve-calls-native-'));
    mockConfig = {
      auth: true,
      sessionSecret: 'secret',
      calls: { token: TOKEN, ringSeconds: 45, maxPerHour: 3, quietHours: 'off', timeZone: 'UTC', dataDir: '' },
      nativePush: { ...nativePushOff(), dataDir: path.join(dir, 'native') },
    };
  });

  afterEach(async () => {
    resetStore?.();
    resetStore = null;
    await flushDevices?.();
    flushDevices = null;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function turnNativePushOn() {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    fs.writeFileSync(path.join(dir, 'sa.json'), JSON.stringify({
      type: 'service_account',
      project_id: 'nerve-calls',
      private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      client_email: 'nerve@nerve-calls.iam.gserviceaccount.com',
      token_uri: 'https://oauth2.googleapis.com/token',
    }));
    fs.writeFileSync(path.join(dir, 'google-services.json'), JSON.stringify({
      project_info: { project_number: '123456789012', project_id: 'nerve-calls' },
      client: [{
        client_info: {
          mobilesdk_app_id: '1:123456789012:android:abcdef0123456789',
          android_client_info: { package_name: ANDROID_PACKAGE },
        },
        api_key: [{ current_key: 'AIzaSyTestKey' }],
      }],
    }));
    mockConfig.nativePush = {
      ...nativePushOff(),
      provider: 'fcm',
      fcmServiceAccountFile: path.join(dir, 'sa.json'),
      fcmClientConfigFile: path.join(dir, 'google-services.json'),
      dataDir: path.join(dir, 'native'),
    };
  }

  function stubFcm() {
    const sends: Array<{ token: string; data: Record<string, string> }> = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'ya29.test', expires_in: 3600 }), { status: 200 });
      }
      const body = JSON.parse(String(init?.body)) as { message: { token: string; data: Record<string, string> } };
      sends.push(body.message);
      return new Response(JSON.stringify({ name: 'projects/nerve-calls/messages/1' }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    return { fetchMock, sends };
  }

  async function setupWithPhone() {
    const built = await buildApp();
    resetStore = built.store.resetCallRequestStore;
    const nativePush = await import('../lib/native-push/index.js');
    const devices = nativePush.getNativeDeviceStore();
    flushDevices = () => devices.flush();
    const key = randomBytes(32);
    const { device } = devices.upsert({
      installationId: 'install-phone-0001',
      platform: 'android',
      provider: 'fcm',
      token: 'fcm-registration-token-0123456789:APA91bTest',
      key: key.toString('base64'),
    });
    return { ...built, device, key };
  }

  function open(sent: { data: Record<string, string> }, key: Buffer) {
    return JSON.parse(openPayload(key, sent.data.d, { n: sent.data.n, c: sent.data.c })) as Record<string, unknown>;
  }

  it('rings registered phones for an agent call and stops them when it ends', async () => {
    turnNativePushOn();
    const { sends } = stubFcm();
    const { app, device, key } = await setupWithPhone();

    const created = await request(app, 'POST', '/api/calls', CALL, BEARER);
    expect(created.status).toBe(201);
    const { request: call } = await created.json() as { request: { id: string } };

    await vi.waitFor(() => expect(sends).toHaveLength(1));
    expect(sends[0].token).toBe('fcm-registration-token-0123456789:APA91bTest');
    expect(sends[0].data.d).toBe(device.id);
    expect(open(sends[0], key)).toMatchObject({
      type: 'call',
      id: call.id,
      agentId: 'linus',
      reason: CALL.reason,
      declinePath: `/api/calls/${call.id}/decline`,
    });

    const declined = await request(app, 'POST', `/api/calls/${call.id}/decline`, {}, COOKIE);
    expect(declined.status).toBe(200);
    await vi.waitFor(() => expect(sends).toHaveLength(2));
    expect(open(sends[1], key)).toMatchObject({ type: 'call-ended', id: call.id, state: 'declined' });
  });

  it('sends nothing while NERVE_NATIVE_PUSH is unset', async () => {
    const { fetchMock } = stubFcm();
    const { app } = await setupWithPhone();
    const nativePush = await import('../lib/native-push/index.js');
    expect(nativePush.getNativePushDelivery()).toBeNull();

    const created = await request(app, 'POST', '/api/calls', CALL, BEARER);
    const { request: call } = await created.json() as { request: { id: string } };
    await request(app, 'POST', `/api/calls/${call.id}/cancel`, {}, BEARER);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('registers the native notifier with the call-request store', async () => {
    const registerNativeCallNotifier = vi.fn(() => null);
    vi.doMock('../lib/native-push/index.js', () => ({ registerNativeCallNotifier }));
    const built = await buildApp();
    resetStore = built.store.resetCallRequestStore;
    expect(registerNativeCallNotifier).toHaveBeenCalledTimes(1);
    expect(registerNativeCallNotifier).toHaveBeenCalledWith(built.store.addCallRequestNotifier);
    vi.doUnmock('../lib/native-push/index.js');
  });
});
