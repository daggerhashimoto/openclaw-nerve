/** Tests for the client push flow with a mocked browser (permission, PushManager, fetch). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { uint8ArrayToUrlBase64 } from './encoding';
import {
  detectPushSupport,
  disablePush,
  enablePush,
  loadPushSnapshot,
  releasePushForSignOut,
  sendTestPush,
  syncPushSubscription,
  type PushEnvironment,
} from './subscription';

const KEY_BYTES = new Uint8Array(65).fill(4);
const SERVER_KEY = uint8ArrayToUrlBase64(KEY_BYTES);
const OTHER_KEY = uint8ArrayToUrlBase64(new Uint8Array(65).fill(9));
const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/this-device';

const baseEnv: PushEnvironment = {
  isProd: true,
  isSecureContext: true,
  hasServiceWorker: true,
  hasPushManager: true,
  hasNotification: true,
  isIos: false,
  isStandalone: false,
};

describe('detectPushSupport', () => {
  it('is supported when every capability exists', () => {
    expect(detectPushSupport(baseEnv)).toEqual({ kind: 'supported' });
  });

  it('reports the missing capability', () => {
    expect(detectPushSupport({ ...baseEnv, isProd: false })).toEqual({ kind: 'unsupported', reason: 'dev-build' });
    expect(detectPushSupport({ ...baseEnv, isSecureContext: false })).toEqual({
      kind: 'unsupported',
      reason: 'insecure-context',
    });
    expect(detectPushSupport({ ...baseEnv, hasServiceWorker: false })).toEqual({
      kind: 'unsupported',
      reason: 'no-service-worker',
    });
    expect(detectPushSupport({ ...baseEnv, hasPushManager: false })).toEqual({
      kind: 'unsupported',
      reason: 'no-push-manager',
    });
    expect(detectPushSupport({ ...baseEnv, hasNotification: false })).toEqual({
      kind: 'unsupported',
      reason: 'no-notifications',
    });
  });

  it('asks iOS users to add the app to the Home Screen first, not to give up', () => {
    const iosTab = { ...baseEnv, isIos: true, isStandalone: false, hasPushManager: false };
    expect(detectPushSupport(iosTab)).toEqual({ kind: 'ios-needs-install' });
    expect(detectPushSupport({ ...iosTab, isStandalone: true, hasPushManager: true })).toEqual({
      kind: 'supported',
    });
  });
});

// ── Mocked browser ───────────────────────────────────────────────────

interface FakeSubscription {
  endpoint: string;
  options: { applicationServerKey: ArrayBuffer | null };
  toJSON: () => unknown;
  unsubscribe: ReturnType<typeof vi.fn>;
}

function fakeSubscription(key: Uint8Array | null = KEY_BYTES, endpoint = ENDPOINT): FakeSubscription {
  return {
    endpoint,
    options: { applicationServerKey: key ? (key.buffer.slice(0) as ArrayBuffer) : null },
    toJSON: () => ({ endpoint, keys: { p256dh: 'p', auth: 'a' } }),
    unsubscribe: vi.fn().mockResolvedValue(true),
  };
}

interface BrowserOptions {
  permission?: NotificationPermission;
  requestResult?: NotificationPermission;
  existing?: FakeSubscription | null;
  subscribeResult?: FakeSubscription;
  subscribeError?: Error;
}

const fetchMock = vi.fn();
let permissionState: NotificationPermission;
let pushManager: {
  getSubscription: ReturnType<typeof vi.fn>;
  subscribe: ReturnType<typeof vi.fn>;
};
let requestPermission: ReturnType<typeof vi.fn>;

function installBrowser(options: BrowserOptions = {}) {
  permissionState = options.permission ?? 'default';
  requestPermission = vi.fn(async () => {
    permissionState = options.requestResult ?? 'granted';
    return permissionState;
  });
  vi.stubGlobal('Notification', {
    get permission() {
      return permissionState;
    },
    requestPermission,
  });
  vi.stubGlobal('PushManager', class {});

  const created = options.subscribeResult ?? fakeSubscription();
  pushManager = {
    getSubscription: vi.fn(async () => options.existing ?? null),
    subscribe: vi.fn(async () => {
      if (options.subscribeError) throw options.subscribeError;
      return created;
    }),
  };
  const registration = { pushManager };
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: {
      ready: Promise.resolve(registration),
      getRegistration: vi.fn(async () => registration),
    },
  });
  Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
  return { created, registration };
}

function serverRoutes(overrides: Record<string, () => unknown> = {}) {
  fetchMock.mockImplementation(async (url: string) => {
    const override = overrides[url];
    if (override) return override();
    if (url === '/api/push/public-key') return { ok: true, status: 200, json: async () => ({ publicKey: SERVER_KEY }) };
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  });
}

const calls = (url: string) => fetchMock.mock.calls.filter(([target]) => target === url);

beforeEach(() => {
  vi.stubEnv('PROD', true);
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  serverRoutes();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, 'serviceWorker');
});

describe('enablePush', () => {
  it('requests permission, subscribes with the server key and registers the device', async () => {
    const { created } = installBrowser({ permission: 'default' });

    const result = await enablePush();

    expect(result).toEqual({ ok: true, endpoint: ENDPOINT });
    expect(requestPermission).toHaveBeenCalledTimes(1);
    expect(pushManager.subscribe).toHaveBeenCalledWith({
      userVisibleOnly: true,
      applicationServerKey: expect.any(Uint8Array),
    });
    expect([...pushManager.subscribe.mock.calls[0][0].applicationServerKey]).toEqual([...KEY_BYTES]);
    const [, init] = calls('/api/push/subscribe')[0];
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ subscription: created.toJSON(), applicationServerKey: SERVER_KEY });
  });

  it('names the key the browser actually used, falling back to the fetched key', async () => {
    installBrowser({ permission: 'granted', subscribeResult: fakeSubscription(null) });
    await enablePush();
    expect(JSON.parse(calls('/api/push/subscribe')[0][1].body).applicationServerKey).toBe(SERVER_KEY);
  });

  it('drops the new browser subscription when the server says the key was rotated (409)', async () => {
    const { created } = installBrowser({ permission: 'granted' });
    serverRoutes({ '/api/push/subscribe': () => ({ ok: false, status: 409, json: async () => ({}) }) });

    const result = await enablePush();

    expect(result).toMatchObject({ ok: false, reason: 'server' });
    expect(created.unsubscribe).toHaveBeenCalled();
  });

  it('is the only place that prompts: the permission prompt precedes any network call', async () => {
    installBrowser({ permission: 'default' });
    const order: string[] = [];
    requestPermission.mockImplementation(async () => {
      order.push('prompt');
      permissionState = 'granted';
      return 'granted';
    });
    fetchMock.mockImplementation(async (url: string) => {
      order.push(url);
      return { ok: true, status: 200, json: async () => ({ publicKey: SERVER_KEY, ok: true }) };
    });

    await enablePush();

    expect(order[0]).toBe('prompt');
  });

  it('does not prompt again when permission is already granted', async () => {
    installBrowser({ permission: 'granted' });
    await enablePush();
    expect(requestPermission).not.toHaveBeenCalled();
  });

  it('reports a denied permission without subscribing or calling the server', async () => {
    installBrowser({ permission: 'default', requestResult: 'denied' });

    const result = await enablePush();

    expect(result).toMatchObject({ ok: false, reason: 'denied' });
    expect(pushManager.subscribe).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('treats a dismissed prompt as not granted', async () => {
    installBrowser({ permission: 'default', requestResult: 'default' });
    expect(await enablePush()).toMatchObject({ ok: false, reason: 'dismissed' });
  });

  it('reports a server without push configured', async () => {
    installBrowser({ permission: 'granted' });
    serverRoutes({ '/api/push/public-key': () => ({ ok: false, status: 503, json: async () => ({}) }) });

    expect(await enablePush()).toMatchObject({ ok: false, reason: 'unconfigured' });
    expect(pushManager.subscribe).not.toHaveBeenCalled();
  });

  it('drops the new browser subscription when the server rejects it, so the two never disagree', async () => {
    const { created } = installBrowser({ permission: 'granted' });
    serverRoutes({ '/api/push/subscribe': () => ({ ok: false, status: 400, json: async () => ({}) }) });

    expect(await enablePush()).toMatchObject({ ok: false, reason: 'server' });
    expect(created.unsubscribe).toHaveBeenCalled();
  });

  it('replaces a subscription created under another VAPID key', async () => {
    const stale = fakeSubscription(new Uint8Array(65).fill(9));
    installBrowser({ permission: 'granted', existing: stale });

    await enablePush();

    expect(stale.unsubscribe).toHaveBeenCalled();
    expect(pushManager.subscribe).toHaveBeenCalled();
  });

  it('reuses a subscription that already matches the server key', async () => {
    const current = fakeSubscription(KEY_BYTES);
    installBrowser({ permission: 'granted', existing: current });

    const result = await enablePush();

    expect(result).toEqual({ ok: true, endpoint: ENDPOINT });
    expect(pushManager.subscribe).not.toHaveBeenCalled();
    expect(current.unsubscribe).not.toHaveBeenCalled();
  });

  it('reports a browser that refuses to subscribe', async () => {
    installBrowser({ permission: 'granted', subscribeError: new Error('push service unavailable') });
    expect(await enablePush()).toMatchObject({ ok: false, reason: 'subscribe-failed' });
  });

  it('refuses outside a supported environment without prompting', async () => {
    installBrowser({ permission: 'default' });
    vi.stubEnv('PROD', false);

    expect(await enablePush()).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(requestPermission).not.toHaveBeenCalled();
  });
});

describe('disablePush', () => {
  it('unsubscribes on the server and in the browser', async () => {
    const existing = fakeSubscription();
    installBrowser({ permission: 'granted', existing });

    await disablePush();

    const [, init] = calls('/api/push/unsubscribe')[0];
    expect(JSON.parse(init.body)).toEqual({ endpoint: ENDPOINT });
    expect(existing.unsubscribe).toHaveBeenCalled();
  });

  it('still unsubscribes in the browser when the server is unreachable', async () => {
    const existing = fakeSubscription();
    installBrowser({ permission: 'granted', existing });
    fetchMock.mockRejectedValue(new Error('offline'));

    await disablePush();

    expect(existing.unsubscribe).toHaveBeenCalled();
  });

  it('does not wait on a server that never answers before unsubscribing in the browser', async () => {
    vi.useFakeTimers();
    try {
      const existing = fakeSubscription();
      installBrowser({ permission: 'granted', existing });
      fetchMock.mockImplementation(() => new Promise(() => {}));

      const done = disablePush();
      await vi.advanceTimersByTimeAsync(0);
      // The browser unsubscribe has already happened; the server request is still pending.
      expect(existing.unsubscribe).toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(5000);
      await done;
      expect(calls('/api/push/unsubscribe')[0][1].signal.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a failure of the browser unsubscribe', async () => {
    const existing = fakeSubscription();
    existing.unsubscribe.mockRejectedValue(new Error('push service unreachable'));
    installBrowser({ permission: 'granted', existing });

    await expect(disablePush()).rejects.toThrow('push service unreachable');
  });
});

describe('loadPushSnapshot', () => {
  it('reports each status without ever prompting', async () => {
    installBrowser({ permission: 'default' });
    expect(await loadPushSnapshot()).toEqual({ status: 'disabled' });

    installBrowser({ permission: 'denied' });
    expect(await loadPushSnapshot()).toEqual({ status: 'denied' });

    installBrowser({ permission: 'granted', existing: fakeSubscription() });
    expect(await loadPushSnapshot()).toEqual({ status: 'enabled', endpoint: ENDPOINT });

    installBrowser({ permission: 'granted' });
    expect(await loadPushSnapshot()).toEqual({ status: 'disabled' });

    expect(requestPermission).not.toHaveBeenCalled();
  });

  it('reports unsupported and iOS-install states', async () => {
    installBrowser();
    vi.stubEnv('PROD', false);
    expect(await loadPushSnapshot()).toEqual({ status: 'unsupported', reason: 'dev-build' });
  });

  it('reports an unconfigured server', async () => {
    installBrowser({ permission: 'granted' });
    serverRoutes({ '/api/push/public-key': () => ({ ok: false, status: 503, json: async () => ({}) }) });
    expect(await loadPushSnapshot()).toEqual({ status: 'unconfigured' });
  });

  it('re-registers an enabled device with the server (it may have lost the record)', async () => {
    installBrowser({ permission: 'granted', existing: fakeSubscription() });

    await loadPushSnapshot();

    expect(calls('/api/push/subscribe')).toHaveLength(1);
  });

  it('replaces a subscription made under a rotated VAPID key, silently', async () => {
    const stale = fakeSubscription(new Uint8Array(65).fill(9));
    installBrowser({ permission: 'granted', existing: stale });

    const snapshot = await loadPushSnapshot();

    expect(snapshot.status).toBe('enabled');
    expect(stale.unsubscribe).toHaveBeenCalled();
    expect(pushManager.subscribe).toHaveBeenCalled();
    expect(requestPermission).not.toHaveBeenCalled();
    expect(OTHER_KEY).not.toBe(SERVER_KEY);
  });

  it('reports disabled when a failed repair leaves the browser without a subscription', async () => {
    const stale = fakeSubscription(new Uint8Array(65).fill(9));
    installBrowser({ permission: 'granted', existing: stale, subscribeError: new Error('push service down') });
    let current: FakeSubscription | null = stale;
    stale.unsubscribe.mockImplementation(async () => {
      current = null;
      return true;
    });
    pushManager.getSubscription.mockImplementation(async () => current);

    expect(await loadPushSnapshot()).toEqual({ status: 'disabled' });
  });

  it('keeps reporting enabled with the current endpoint when only the server registration fails', async () => {
    installBrowser({ permission: 'granted', existing: fakeSubscription() });
    serverRoutes({
      '/api/push/subscribe': () => {
        throw new Error('offline');
      },
    });

    expect(await loadPushSnapshot()).toEqual({ status: 'enabled', endpoint: ENDPOINT });
  });

  it('reports disabled when server registration returns a non-ok status in loadPushSnapshot', async () => {
    installBrowser({ permission: 'granted', existing: fakeSubscription() });
    serverRoutes({
      '/api/push/subscribe': () => ({ ok: false, status: 500, json: async () => ({}) }),
    });

    expect(await loadPushSnapshot()).toEqual({ status: 'disabled' });
  });

  it('does not churn a subscription whose applicationServerKey is null unless the server rejects it with 409', async () => {
    const keyless = fakeSubscription(null, 'https://fcm.googleapis.com/fcm/send/keyless');
    installBrowser({ permission: 'granted', existing: keyless });

    const snapshot = await loadPushSnapshot();

    expect(snapshot).toEqual({ status: 'enabled', endpoint: 'https://fcm.googleapis.com/fcm/send/keyless' });
    expect(keyless.unsubscribe).not.toHaveBeenCalled();
    expect(pushManager.subscribe).not.toHaveBeenCalled();
  });

  it('keeps reporting enabled from local state when the server is unreachable', async () => {
    installBrowser({ permission: 'granted', existing: fakeSubscription() });
    fetchMock.mockRejectedValue(new Error('offline'));

    expect(await loadPushSnapshot()).toEqual({ status: 'enabled', endpoint: ENDPOINT });
  });
});

describe('syncPushSubscription', () => {
  it('does nothing on a device that never opted in, and never throws', async () => {
    installBrowser({ permission: 'default' });
    await expect(syncPushSubscription()).resolves.toBeUndefined();
    expect(calls('/api/push/subscribe')).toHaveLength(0);
    expect(requestPermission).not.toHaveBeenCalled();
  });
});

describe('sendTestPush', () => {
  it('targets this device and reports success', async () => {
    serverRoutes({ '/api/push/test': () => ({ ok: true, json: async () => ({ ok: true, delivered: 1 }) }) });

    const result = await sendTestPush(ENDPOINT);

    expect(result).toEqual({ ok: true, message: 'Test notification sent.' });
    expect(JSON.parse(calls('/api/push/test')[0][1].body)).toEqual({ endpoint: ENDPOINT });
  });

  it('surfaces the server error for an unknown device', async () => {
    serverRoutes({
      '/api/push/test': () => ({ ok: false, json: async () => ({ error: 'This device is not subscribed.' }) }),
    });
    expect(await sendTestPush(ENDPOINT)).toEqual({ ok: false, message: 'This device is not subscribed.' });
  });

  it('explains a pruned device and a network failure', async () => {
    serverRoutes({ '/api/push/test': () => ({ ok: true, json: async () => ({ ok: false, pruned: 1 }) }) });
    expect((await sendTestPush(ENDPOINT)).message).toMatch(/off and on again/);

    fetchMock.mockRejectedValue(new Error('offline'));
    expect(await sendTestPush(ENDPOINT)).toEqual({ ok: false, message: 'Could not reach the server.' });
  });
});

describe('releasePushForSignOut', () => {
  it('unsubscribes on the server and in the browser', async () => {
    const existing = fakeSubscription();
    installBrowser({ permission: 'granted', existing });

    await releasePushForSignOut();

    expect(JSON.parse(calls('/api/push/unsubscribe')[0][1].body)).toEqual({ endpoint: ENDPOINT });
    expect(existing.unsubscribe).toHaveBeenCalled();
  });

  it('still unsubscribes the browser when the server call fails', async () => {
    const existing = fakeSubscription();
    installBrowser({ permission: 'granted', existing });
    fetchMock.mockRejectedValue(new Error('offline'));

    await releasePushForSignOut();

    expect(existing.unsubscribe).toHaveBeenCalled();
  });

  it('unsubscribes the browser at once, without waiting for a server that never answers', async () => {
    const existing = fakeSubscription();
    installBrowser({ permission: 'granted', existing });
    fetchMock.mockImplementation(() => new Promise(() => {}));

    await releasePushForSignOut(50);

    expect(existing.unsubscribe).toHaveBeenCalled();
    // The abandoned request is cancelled on its own timer, just after sign-out moves on.
    await vi.waitFor(() => expect(calls('/api/push/unsubscribe')[0][1].signal.aborted).toBe(true));
  });

  it('does nothing when this device is not subscribed or push is unsupported', async () => {
    installBrowser({ permission: 'granted', existing: null });
    await releasePushForSignOut();
    expect(fetchMock).not.toHaveBeenCalled();

    vi.stubEnv('PROD', false);
    await releasePushForSignOut();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('gives up after the timeout so sign-out never hangs', async () => {
    const existing = fakeSubscription();
    installBrowser({ permission: 'granted', existing });
    fetchMock.mockImplementation(() => new Promise(() => {}));

    const started = Date.now();
    await releasePushForSignOut(50);

    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('posts sign-out over window.NerveAndroid and resolves when Android acknowledges', async () => {
    vi.stubEnv('PROD', false);
    const postMessage = vi.fn((raw: string) => {
      if (JSON.parse(raw).type === 'sign-out') {
        queueMicrotask(() => window.dispatchEvent(new CustomEvent('nerve-android:sign-out-done')));
      }
    });
    (window as unknown as { NerveAndroid?: { postMessage: typeof postMessage } }).NerveAndroid = { postMessage };
    try {
      await releasePushForSignOut(1000);
      expect(postMessage).toHaveBeenCalledWith(JSON.stringify({ type: 'sign-out' }));
    } finally {
      delete (window as unknown as { NerveAndroid?: unknown }).NerveAndroid;
    }
  });
});
