/** Tests for the native app device registration routes. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync, randomBytes } from 'node:crypto';

const PACKAGE = 'io.github.daggerhashimoto.nerve';
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const { privateKey: apnsKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });

let dir: string;

function writeFirebaseFiles() {
  fs.writeFileSync(path.join(dir, 'apns.p8'), apnsKey.export({ type: 'pkcs8', format: 'pem' }).toString());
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
        android_client_info: { package_name: PACKAGE },
      },
      api_key: [{ current_key: 'AIzaSyTestKey' }],
    }],
  }));
}

function mockDeps(options: { enabled: boolean; auth?: boolean; providers?: string }) {
  vi.doMock('../lib/config.js', () => ({
    config: {
      auth: options.auth ?? false,
      sessionSecret: 'test-secret',
      nativePush: {
        provider: options.providers ?? (options.enabled ? 'fcm' : ''),
        fcmServiceAccountFile: path.join(dir, 'sa.json'),
        fcmClientConfigFile: path.join(dir, 'google-services.json'),
        fcmAppId: '',
        fcmApiKey: '',
        fcmSenderId: '',
        androidPackage: PACKAGE,
        apnsKeyFile: path.join(dir, 'apns.p8'),
        apnsKeyId: 'ABC123DEFG',
        apnsTeamId: 'TEAM123456',
        apnsTopic: '',
        apnsEnvironment: 'production',
        iosBundleId: PACKAGE,
        dataDir: path.join(dir, 'native'),
      },
    },
    SESSION_COOKIE_NAME: 'nerve_session_test',
  }));
  vi.doMock('../middleware/rate-limit.js', () => ({
    rateLimitGeneral: vi.fn((_c: unknown, next: () => Promise<void>) => next()),
    rateLimit: vi.fn(() => vi.fn((_c: unknown, next: () => Promise<void>) => next())),
  }));
}

async function buildApp(withAuth = false) {
  const { resetNativePush } = await import('../lib/native-push/index.js');
  resetNativePush();
  const mod = await import('./native.js');
  const app = new Hono();
  if (withAuth) {
    const { authMiddleware } = await import('../middleware/auth.js');
    app.use('*', authMiddleware);
  }
  app.route('/', mod.default);
  return app;
}

function registration(overrides: Record<string, unknown> = {}) {
  return {
    installationId: '2f1d5c3e-8a7b-4c6d-9e0f-1a2b3c4d5e6f',
    platform: 'android',
    provider: 'fcm',
    token: 'fcm-registration-token-0123456789:APA91bTest',
    key: randomBytes(32).toString('base64'),
    name: 'Google Pixel 9',
    appVersion: '0.1.0',
    ...overrides,
  };
}

function post(app: Hono, url: string, body: unknown) {
  return app.request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function iosRegistration(overrides: Record<string, unknown> = {}) {
  return {
    installationId: '2f1d5c3e-8a7b-4c6d-9e0f-1a2b3c4d5e6f',
    platform: 'ios',
    provider: 'apns',
    token: 'a'.repeat(64),
    key: randomBytes(32).toString('base64'),
    environment: 'production',
    name: 'iPhone',
    appVersion: '0.1.0',
    ...overrides,
  };
}

describe('native routes', () => {
  beforeEach(() => {
    vi.resetModules();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nerve-native-routes-'));
    writeFirebaseFiles();
  });

  afterEach(async () => {
    // Let the store finish writing before its directory goes away.
    const { getNativeDeviceStore } = await import('../lib/native-push/index.js');
    await getNativeDeviceStore().flush();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reports native push as off and refuses registration', async () => {
    mockDeps({ enabled: false });
    const app = await buildApp();

    const config = await app.request('/api/native/config');
    expect(config.status).toBe(200);
    expect(await config.json()).toEqual({
      enabled: false,
      reason: 'Native push is off. Set NERVE_NATIVE_PUSH=fcm, apns, or fcm,apns to turn it on.',
    });

    const res = await post(app, '/api/native/devices', registration());
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'native_push_disabled' });

    const devices = await app.request('/api/native/devices');
    expect(await devices.json()).toEqual({ devices: [] });
  });

  it('returns only the public Firebase client settings', async () => {
    mockDeps({ enabled: true });
    const app = await buildApp();

    const res = await app.request('/api/native/config');
    const body = await res.json();
    expect(body).toEqual({
      enabled: true,
      provider: 'fcm',
      providers: ['fcm'],
      fcm: {
        projectId: 'nerve-calls',
        applicationId: '1:123456789012:android:abcdef0123456789',
        apiKey: 'AIzaSyTestKey',
        senderId: '123456789012',
      },
    });
    expect(JSON.stringify(body)).not.toContain('PRIVATE KEY');
    expect(JSON.stringify(body)).not.toContain('client_email');
  });

  it('returns APNs settings and registers an iOS device when APNs is on', async () => {
    mockDeps({ enabled: true, providers: 'fcm,apns' });
    const app = await buildApp();

    const config = await app.request('/api/native/config');
    expect(await config.json()).toMatchObject({
      enabled: true,
      provider: 'fcm,apns',
      providers: ['fcm', 'apns'],
      apns: { topic: `${PACKAGE}.voip`, environment: 'production' },
    });

    const created = await post(app, '/api/native/devices', iosRegistration());
    expect(created.status).toBe(201);
    const { device } = await created.json() as { device: { id: string; platform: string; provider: string; environment: string } };
    expect(device).toMatchObject({ platform: 'ios', provider: 'apns', environment: 'production' });

    const list = await app.request('/api/native/devices');
    const listed = await list.json() as { devices: Array<Record<string, unknown>> };
    expect(listed.devices).toHaveLength(1);
    expect(listed.devices[0]).toMatchObject({ id: device.id, platform: 'ios', provider: 'apns', name: 'iPhone' });
    expect(JSON.stringify(listed)).not.toContain('a'.repeat(64));
  });

  it('refuses an iOS registration while APNs is off', async () => {
    mockDeps({ enabled: true, providers: 'fcm' });
    const app = await buildApp();
    const res = await post(app, '/api/native/devices', iosRegistration());
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'native_push_disabled' });
  });

  it('registers, refreshes, lists and removes a device', async () => {    mockDeps({ enabled: true });
    const app = await buildApp();

    const created = await post(app, '/api/native/devices', registration());
    expect(created.status).toBe(201);
    const { device, created: wasCreated } = await created.json() as { device: { id: string }; created: boolean };
    expect(wasCreated).toBe(true);
    expect(device.id).toMatch(/^dev_/);

    const refreshed = await post(app, '/api/native/devices', registration({ token: 'fcm-registration-token-rotated-0123456789' }));
    expect(refreshed.status).toBe(200);
    expect((await refreshed.json() as { device: { id: string } }).device.id).toBe(device.id);

    const list = await app.request('/api/native/devices');
    const listed = await list.json() as { devices: Array<Record<string, unknown>> };
    expect(listed.devices).toHaveLength(1);
    expect(listed.devices[0]).toMatchObject({ id: device.id, name: 'Google Pixel 9', platform: 'android', provider: 'fcm' });
    expect(JSON.stringify(listed)).not.toContain('fcm-registration-token');

    const file = path.join(dir, 'native', 'devices.json');
    const { getNativeDeviceStore } = await import('../lib/native-push/index.js');
    await getNativeDeviceStore().flush();
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);

    const removed = await app.request(`/api/native/devices/${device.id}`, { method: 'DELETE' });
    expect(await removed.json()).toEqual({ ok: true, removed: true });
    const again = await app.request(`/api/native/devices/${device.id}`, { method: 'DELETE' });
    expect(await again.json()).toEqual({ ok: true, removed: false });
  });

  it('validates registrations', async () => {
    mockDeps({ enabled: true });
    const app = await buildApp();

    for (const bad of [
      registration({ platform: 'ios' }),
      registration({ provider: 'apns' }),
      registration({ installationId: 'x' }),
      registration({ token: 'has spaces in the token value' }),
      registration({ key: randomBytes(16).toString('base64') + 'AAAAAAAAAAAAAAAAAAAA' }),
      registration({ key: randomBytes(31).toString('base64') }),
      null,
    ]) {
      const res = await post(app, '/api/native/devices', bad);
      expect(res.status).toBe(400);
    }
    expect((await (await app.request('/api/native/devices')).json() as { devices: unknown[] }).devices).toEqual([]);
  });

  it('rejects malformed device ids', async () => {
    mockDeps({ enabled: true });
    const app = await buildApp();
    expect((await app.request('/api/native/devices/../../etc', { method: 'DELETE' })).status).toBe(404);
    expect((await app.request('/api/native/devices/nope', { method: 'DELETE' })).status).toBe(400);
    expect((await post(app, '/api/native/devices/nope/test', {})).status).toBe(400);
    expect((await post(app, '/api/native/devices/dev_unknown123/test', {})).status).toBe(404);
  });

  it('sends a sealed test ring through FCM', async () => {
    mockDeps({ enabled: true });
    const app = await buildApp();
    const created = await post(app, '/api/native/devices', registration());
    const { device } = await created.json() as { device: { id: string } };

    const fetchMock = vi.fn(async (url: string) => {
      if (url === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'ya29.test', expires_in: 3600 }), { status: 200 });
      }
      return new Response(JSON.stringify({ name: 'projects/nerve-calls/messages/1' }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await post(app, `/api/native/devices/${device.id}/test`, {});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });

    const sendCall = fetchMock.mock.calls.find(([url]) => String(url).includes('fcm.googleapis.com')) as unknown as [string, RequestInit];
    expect(sendCall[0]).toBe('https://fcm.googleapis.com/v1/projects/nerve-calls/messages:send');
    const body = JSON.parse(String(sendCall[1].body)) as { message: { token: string; data: Record<string, string>; android: Record<string, string> } };
    expect(body.message.token).toBe('fcm-registration-token-0123456789:APA91bTest');
    expect(Object.keys(body.message.data).sort()).toEqual(['c', 'd', 'n', 'nerve']);
    expect(body.message.data.d).toBe(device.id);
    expect(body.message.android).toMatchObject({ priority: 'HIGH', ttl: '20s' });
  });

  it('drops a device whose token FCM rejects during a test ring', async () => {
    mockDeps({ enabled: true });
    const app = await buildApp();
    const created = await post(app, '/api/native/devices', registration());
    const { device } = await created.json() as { device: { id: string } };
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'ya29.test', expires_in: 3600 }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: { code: 404, status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } }), { status: 404 });
    }));

    const res = await post(app, `/api/native/devices/${device.id}/test`, {});
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ ok: false, removed: true });
    expect((await (await app.request('/api/native/devices')).json() as { devices: unknown[] }).devices).toEqual([]);
  });

  it('needs no cookie when auth is off, so the app can register without one', async () => {
    mockDeps({ enabled: true, auth: false });
    const app = await buildApp(true);
    const config = await app.request('/api/native/config');
    expect(config.status).toBe(200);
    expect(await config.json()).toMatchObject({ enabled: true });
    const created = await post(app, '/api/native/devices', registration());
    expect(created.status).toBe(201);
    const { device } = await created.json() as { device: { id: string } };
    const removed = await app.request(`/api/native/devices/${device.id}`, { method: 'DELETE' });
    expect(await removed.json()).toEqual({ ok: true, removed: true });
  });

  it('needs the operator session when auth is on', async () => {
    mockDeps({ enabled: true, auth: true });
    const app = await buildApp(true);
    expect((await app.request('/api/native/config')).status).toBe(401);
    expect((await app.request('/api/native/devices')).status).toBe(401);
    expect((await post(app, '/api/native/devices', registration())).status).toBe(401);
  });
});
