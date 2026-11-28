/** Tests for the /api/push routes: contract, validation, durability. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';

let dataDir: string;
let previousDataDir: string | undefined;
const sendPushMock = vi.fn();

const sub = (n: number | string) => ({
  endpoint: `https://fcm.googleapis.com/fcm/send/device-${n}`,
  expirationTime: null,
  keys: { p256dh: `p256dh-${n}`, auth: `auth-${n}` },
});

async function buildApp() {
  vi.resetModules();
  vi.doMock('../lib/push/send.js', () => ({ sendPush: sendPushMock }));
  const routes = (await import('./push.js')).default;
  const app = new Hono();
  app.route('/', routes);
  return app;
}

function post(app: Hono, url: string, body: unknown, raw = false) {
  return app.request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'TestBrowser/1.0' },
    body: raw ? (body as string) : JSON.stringify(body),
  });
}

async function storedEndpoints(): Promise<string[]> {
  const file = path.join(dataDir, 'push', 'subscriptions.json');
  if (!fs.existsSync(file)) return [];
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { subscriptions: Array<{ endpoint: string }> };
  return parsed.subscriptions.map((entry) => entry.endpoint);
}

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nerve-push-route-'));
  previousDataDir = process.env.NERVE_DATA_DIR;
  process.env.NERVE_DATA_DIR = dataDir;
  delete process.env.NERVE_VAPID_PUBLIC_KEY;
  delete process.env.NERVE_VAPID_PRIVATE_KEY;
  sendPushMock.mockReset();
});

afterEach(() => {
  vi.doUnmock('../lib/push/send.js');
  if (previousDataDir === undefined) delete process.env.NERVE_DATA_DIR;
  else process.env.NERVE_DATA_DIR = previousDataDir;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('GET /api/push/public-key', () => {
  it('returns a stable VAPID public key', async () => {
    const app = await buildApp();

    const first = await (await app.request('/api/push/public-key')).json();
    const second = await (await app.request('/api/push/public-key')).json();

    expect(first.publicKey).toMatch(/^[A-Za-z0-9_-]{87}$/);
    expect(second.publicKey).toBe(first.publicKey);
    expect(JSON.stringify(first)).not.toContain('privateKey');
  });

  it('answers 503 with the reason when the VAPID environment is invalid', async () => {
    process.env.NERVE_VAPID_PUBLIC_KEY = 'broken';
    process.env.NERVE_VAPID_PRIVATE_KEY = 'broken';
    const app = await buildApp();
    try {
      const response = await app.request('/api/push/public-key');
      expect(response.status).toBe(503);
      expect((await response.json()).error).toMatch(/NERVE_VAPID_PUBLIC_KEY/);
    } finally {
      delete process.env.NERVE_VAPID_PUBLIC_KEY;
      delete process.env.NERVE_VAPID_PRIVATE_KEY;
    }
  });
});

describe('POST /api/push/subscribe', () => {
  it('stores a subscription durably and dedupes by endpoint', async () => {
    const app = await buildApp();

    const created = await post(app, '/api/push/subscribe', { subscription: sub(1) });
    const again = await post(app, '/api/push/subscribe', { subscription: sub(1) });

    expect(created.status).toBe(201);
    expect(again.status).toBe(200);
    expect(await storedEndpoints()).toEqual([sub(1).endpoint]);
  });

  it('records the VAPID key and user agent with the subscription', async () => {
    const app = await buildApp();
    const { publicKey } = await (await app.request('/api/push/public-key')).json();

    await post(app, '/api/push/subscribe', { subscription: sub(1) });

    const stored = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'push', 'subscriptions.json'), 'utf8'),
    ).subscriptions[0];
    expect(stored.vapidPublicKey).toBe(publicKey);
    expect(stored.userAgent).toBe('TestBrowser/1.0');
  });

  it('accepts a registration made under the current key', async () => {
    const app = await buildApp();
    const { publicKey } = await (await app.request('/api/push/public-key')).json();

    const response = await post(app, '/api/push/subscribe', {
      subscription: sub(1),
      applicationServerKey: publicKey,
    });

    expect(response.status).toBe(201);
    expect(await storedEndpoints()).toEqual([sub(1).endpoint]);
  });

  it('refuses a registration made under a key the server has since rotated', async () => {
    const app = await buildApp();

    const response = await post(app, '/api/push/subscribe', {
      subscription: sub(1),
      applicationServerKey: 'BOldKeyFromBeforeRotation',
    });

    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatch(/subscribe again/i);
    expect(await storedEndpoints()).toEqual([]);
  });

  it('retires the replaced endpoint when pushsubscriptionchange reports oldEndpoint', async () => {
    const app = await buildApp();
    await post(app, '/api/push/subscribe', { subscription: sub('old') });

    await post(app, '/api/push/subscribe', {
      subscription: sub('new'),
      oldEndpoint: sub('old').endpoint,
    });

    expect(await storedEndpoints()).toEqual([sub('new').endpoint]);
  });

  it.each([
    ['malformed JSON', '{nope', true],
    ['missing keys', { subscription: { endpoint: sub(1).endpoint } }, false],
    ['empty body', {}, false],
  ])('rejects %s with 400', async (_name, body, raw) => {
    const app = await buildApp();
    const response = await post(app, '/api/push/subscribe', body, raw);
    expect(response.status).toBe(400);
    expect(await storedEndpoints()).toEqual([]);
  });

  it.each([
    'http://fcm.googleapis.com/x',
    'https://127.0.0.1/x',
    'https://169.254.169.254/latest/meta-data',
    'https://localhost/x',
    'https://fcm.googleapis.com:8443/x',
  ])('rejects an endpoint the server must never call: %s', async (endpoint) => {
    const app = await buildApp();
    const response = await post(app, '/api/push/subscribe', {
      subscription: { ...sub(1), endpoint },
    });
    expect(response.status).toBe(400);
    expect(await storedEndpoints()).toEqual([]);
  });
});

describe('POST /api/push/unsubscribe', () => {
  it('removes the subscription and is idempotent', async () => {
    const app = await buildApp();
    await post(app, '/api/push/subscribe', { subscription: sub(1) });
    await post(app, '/api/push/subscribe', { subscription: sub(2) });

    const first = await post(app, '/api/push/unsubscribe', { endpoint: sub(1).endpoint });
    const second = await post(app, '/api/push/unsubscribe', { endpoint: sub(1).endpoint });

    expect(await first.json()).toEqual({ ok: true, removed: true });
    expect(await second.json()).toEqual({ ok: true, removed: false });
    expect(await storedEndpoints()).toEqual([sub(2).endpoint]);
  });

  it('rejects a body without an endpoint', async () => {
    const app = await buildApp();
    expect((await post(app, '/api/push/unsubscribe', {})).status).toBe(400);
  });
});

describe('POST /api/push/test', () => {
  it('sends a notice to the given device and reports the result', async () => {
    const app = await buildApp();
    await post(app, '/api/push/subscribe', { subscription: sub(1) });
    sendPushMock.mockResolvedValue({ attempted: 1, delivered: 1, pruned: 0, failed: 0, failures: [] });

    const response = await post(app, '/api/push/test', { endpoint: sub(1).endpoint });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, delivered: 1 });
    const [payload, options] = sendPushMock.mock.calls[0];
    expect(payload).toMatchObject({ kind: 'notice', tag: 'nerve-test', url: '/' });
    expect(options).toMatchObject({ endpoint: sub(1).endpoint });
  });

  it('sends to every device when no endpoint is given', async () => {
    const app = await buildApp();
    sendPushMock.mockResolvedValue({ attempted: 0, delivered: 0, pruned: 0, failed: 0, failures: [] });

    const response = await post(app, '/api/push/test', {});

    expect(sendPushMock.mock.calls[0][1].endpoint).toBeUndefined();
    expect((await response.json()).ok).toBe(false);
  });

  it.each([
    ['truncated JSON', '{"endpoint":"https://fcm.googleapis.com/fcm/se'],
    ['JSON null', 'null'],
    ['a JSON array', '[]'],
    ['a JSON string', '"all"'],
    ['an empty body', ''],
    ['not JSON', 'notify everyone'],
  ])('never broadcasts for %s', async (_name, raw) => {
    const app = await buildApp();
    await post(app, '/api/push/subscribe', { subscription: sub(1) });

    const response = await post(app, '/api/push/test', raw, true);

    expect(response.status).toBe(400);
    expect(sendPushMock).not.toHaveBeenCalled();
  });

  it('passes the store failure report through with the delivery counts', async () => {
    const app = await buildApp();
    await post(app, '/api/push/subscribe', { subscription: sub(1) });
    sendPushMock.mockResolvedValue({
      attempted: 1,
      delivered: 1,
      pruned: 0,
      failed: 0,
      failures: [],
      storeError: 'Notifications were sent, but the subscription store could not be updated (record delivery results, ENOSPC).',
    });

    const body = await (await post(app, '/api/push/test', { endpoint: sub(1).endpoint })).json();

    expect(body).toMatchObject({ ok: true, delivered: 1 });
    expect(body.storeError).toMatch(/store could not be updated/);
  });

  it('answers 404 for a device the server does not know', async () => {
    const app = await buildApp();
    const response = await post(app, '/api/push/test', { endpoint: sub('unknown').endpoint });
    expect(response.status).toBe(404);
    expect(sendPushMock).not.toHaveBeenCalled();
  });

  it('reports ok:false when the push service rejects the notice', async () => {
    const app = await buildApp();
    await post(app, '/api/push/subscribe', { subscription: sub(1) });
    sendPushMock.mockResolvedValue({
      attempted: 1,
      delivered: 0,
      pruned: 0,
      failed: 1,
      failures: [{ host: 'fcm.googleapis.com', statusCode: 503, message: 'down' }],
    });

    const body = await (await post(app, '/api/push/test', { endpoint: sub(1).endpoint })).json();

    expect(body).toMatchObject({ ok: false, failed: 1 });
  });
});
