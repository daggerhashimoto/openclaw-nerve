/** Tests for the worker push handlers, driven through a mock worker scope. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CALL_VIBRATION_PATTERN,
  NOTIFICATION_ICON,
  buildNotification,
  parsePushMessage,
  pickClient,
  registerPushHandlers,
  resolveClickUrl,
} from './push';
import { uint8ArrayToUrlBase64 } from '../push/encoding';

const ORIGIN = 'https://nerve.test';

interface MockNotification {
  tag: string;
  close: ReturnType<typeof vi.fn>;
  data?: unknown;
}

interface MockWindow {
  url: string;
  focused: boolean;
  visibilityState: 'visible' | 'hidden';
  postMessage: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
}

function windowClient(overrides: Partial<MockWindow> = {}): MockWindow {
  return {
    url: `${ORIGIN}/`,
    focused: false,
    visibilityState: 'hidden',
    postMessage: vi.fn(),
    focus: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function createScope(windows: MockWindow[] = []) {
  const listeners = new Map<string, (event: unknown) => void>();
  const open: MockNotification[] = [];
  const events: string[] = [];

  const showNotification = vi.fn(async (title: string, options: { tag?: string; data?: unknown }) => {
    events.push(`show:${options.tag ?? ''}`);
    open.push({ tag: options.tag ?? '', close: vi.fn(() => events.push(`close:${options.tag ?? ''}`)), data: options.data });
    void title;
  });
  const getNotifications = vi.fn(async ({ tag }: { tag?: string } = {}) =>
    open.filter((notification) => tag === undefined || notification.tag === tag),
  );
  const subscribe = vi.fn();
  const matchAll = vi.fn(async () => windows);
  const openWindow = vi.fn(async () => ({}));

  const scope = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, handler: (event: unknown) => void) => listeners.set(type, handler),
    registration: { showNotification, getNotifications, pushManager: { subscribe } },
    clients: { matchAll, openWindow },
  };

  registerPushHandlers(scope as never);

  /** Fire an event and resolve once its `waitUntil` work is done. */
  async function dispatch(type: string, event: Record<string, unknown>) {
    let work: Promise<unknown> = Promise.resolve();
    const handler = listeners.get(type);
    if (!handler) throw new Error(`no ${type} listener registered`);
    handler({ ...event, waitUntil: (promise: Promise<unknown>) => { work = promise; } });
    await work;
  }

  return { scope, listeners, open, events, showNotification, getNotifications, subscribe, matchAll, openWindow, dispatch };
}

function pushData(payload: unknown) {
  return { json: () => payload, text: () => JSON.stringify(payload) };
}

const callMessage = {
  v: 1,
  kind: 'call',
  title: 'Linus wants to talk',
  body: 'Build review',
  tag: 'call:abc',
  url: '/',
  data: { callId: 'abc', expiresAt: 123 },
  actions: [
    { action: 'answer', title: 'Answer' },
    { action: 'decline', title: 'Decline' },
  ],
  sentAt: 1_700_000_000_000,
};

function clickEvent(action: string, data: unknown) {
  const notification = { close: vi.fn(), data };
  return { event: { notification, action }, notification };
}

const storedCall = { kind: 'call', tag: 'call:abc', url: '/', data: { callId: 'abc', expiresAt: 123 } };

describe('registerPushHandlers', () => {
  it('registers push, notificationclick and pushsubscriptionchange listeners', () => {
    const { listeners } = createScope();
    expect([...listeners.keys()].sort()).toEqual(['notificationclick', 'push', 'pushsubscriptionchange']);
  });
});

describe('push: call', () => {
  it('rings: requireInteraction, vibration, Answer / Decline, a per-call tag and the click data', async () => {
    const { dispatch, showNotification } = createScope();

    await dispatch('push', { data: pushData(callMessage) });

    expect(showNotification).toHaveBeenCalledTimes(1);
    const [title, options] = showNotification.mock.calls[0];
    expect(title).toBe('Linus wants to talk');
    expect(options).toMatchObject({
      body: 'Build review',
      tag: 'call:abc',
      icon: NOTIFICATION_ICON,
      requireInteraction: true,
      renotify: true,
      vibrate: [...CALL_VIBRATION_PATTERN],
      timestamp: 1_700_000_000_000,
      actions: [
        { action: 'answer', title: 'Answer' },
        { action: 'decline', title: 'Decline' },
      ],
      data: { kind: 'call', tag: 'call:abc', url: '/', data: { callId: 'abc', expiresAt: 123 } },
    });
  });

  it('keeps Answer / Decline even if the payload omits the actions', () => {
    const { options } = buildNotification(parsePushMessage(pushData({ ...callMessage, actions: undefined })));
    expect(options.actions?.map((action) => action.action)).toEqual(['answer', 'decline']);
  });
});

describe('push: notice', () => {
  it('keeps a notice independent of a pending ring on another tag', async () => {
    const { dispatch, showNotification } = createScope();
    let releaseRing!: () => void;
    const ringGate = new Promise<void>((resolve) => {
      releaseRing = resolve;
    });
    const show = showNotification.getMockImplementation();
    if (!show) throw new Error('showNotification mock is missing');
    showNotification.mockImplementationOnce(async (title, options) => {
      await ringGate;
      return show(title, options);
    });

    const ringWork = dispatch('push', { data: pushData(callMessage) });
    await vi.waitFor(() => expect(showNotification).toHaveBeenCalledTimes(1));

    await dispatch('push', {
      data: pushData({ v: 1, kind: 'notice', title: 'Deploy finished', body: 'Live', tag: 'deploy', url: '/' }),
    });
    expect(showNotification).toHaveBeenLastCalledWith(
      'Deploy finished',
      expect.objectContaining({ tag: 'deploy' }),
    );

    releaseRing();
    await ringWork;
  });

  it('shows a quiet notification with the payload actions and no ring behaviour', async () => {
    const { dispatch, showNotification } = createScope();

    await dispatch('push', {
      data: pushData({
        v: 1,
        kind: 'notice',
        title: 'Deploy finished',
        body: 'Live',
        tag: 'deploy',
        url: '/?view=kanban',
        actions: [{ action: 'open-board', title: 'Open board' }],
      }),
    });

    const options = showNotification.mock.calls[0][1];
    expect(options.requireInteraction).toBeUndefined();
    expect(options.vibrate).toBeUndefined();
    expect(options.renotify).toBeUndefined();
    expect(options.actions).toEqual([{ action: 'open-board', title: 'Open board' }]);
  });
});

describe('push: unreadable payloads still show a notification', () => {
  it('uses a generic notification when there is no data', async () => {
    const { dispatch, showNotification } = createScope();
    await dispatch('push', { data: null });
    expect(showNotification).toHaveBeenCalledWith('Nerve', expect.objectContaining({ tag: 'nerve' }));
  });

  it('uses the plain text of a non-JSON payload as the body', async () => {
    const { dispatch, showNotification } = createScope();
    await dispatch('push', {
      data: {
        json: () => {
          throw new SyntaxError('bad json');
        },
        text: () => 'agent says hi',
      },
    });
    expect(showNotification).toHaveBeenCalledWith('Nerve', expect.objectContaining({ body: 'agent says hi' }));
  });

  it('falls back when the JSON has no title', async () => {
    const { dispatch, showNotification } = createScope();
    await dispatch('push', { data: pushData({ foo: 'bar' }) });
    expect(showNotification).toHaveBeenCalledWith('Nerve', expect.anything());
  });

  it('treats an unknown kind as a notice, never as a ring', () => {
    const message = parsePushMessage(pushData({ title: 'x', kind: 'ring', tag: 't' }));
    expect(message.kind).toBe('notice');
  });
});

describe('push: call-cancel', () => {
  it('replaces the ring with a silent notification, then closes everything under the tag', async () => {
    const { dispatch, open, events, showNotification, getNotifications } = createScope();
    await dispatch('push', { data: pushData(callMessage) });
    const ring = open[0];
    events.length = 0;

    await dispatch('push', {
      data: pushData({ v: 1, kind: 'call-cancel', title: 'Call ended', body: '', tag: 'call:abc', url: '/' }),
    });

    // A notification is shown first (the push must show one) and is silent, then every tagged one closes.
    expect(showNotification).toHaveBeenLastCalledWith(
      'Call ended',
      expect.objectContaining({ tag: 'call:abc', silent: true, requireInteraction: false }),
    );
    expect(getNotifications).toHaveBeenCalledWith({ tag: 'call:abc' });
    expect(events[0]).toBe('show:call:abc');
    expect(events.filter((entry) => entry.startsWith('close:'))).toHaveLength(2);
    expect(ring.close).toHaveBeenCalled();
    expect(events.indexOf('show:call:abc')).toBeLessThan(events.indexOf('close:call:abc'));
  });

  it('serializes a cancel behind a ring whose showNotification is still committing', async () => {
    const { dispatch, open, showNotification } = createScope();
    let releaseRing!: () => void;
    const ringGate = new Promise<void>((resolve) => {
      releaseRing = resolve;
    });
    const show = showNotification.getMockImplementation();
    if (!show) throw new Error('showNotification mock is missing');
    showNotification.mockImplementationOnce(async (title, options) => {
      await ringGate;
      return show(title, options);
    });

    const ringWork = dispatch('push', { data: pushData(callMessage) });
    await vi.waitFor(() => expect(showNotification).toHaveBeenCalledTimes(1));

    const cancelWork = dispatch('push', {
      data: pushData({ v: 1, kind: 'call-cancel', title: 'Call ended', body: '', tag: 'call:abc', url: '/' }),
    });
    // Let an unserialized cancel run to completion before the ring commits.
    await new Promise((resolve) => setTimeout(resolve, 0));

    releaseRing();
    await Promise.all([ringWork, cancelWork]);

    const tagged = open.filter((notification) => notification.tag === 'call:abc');
    const ring = tagged.find((notification) => (notification.data as { kind?: string } | undefined)?.kind === 'call');
    expect(tagged).toHaveLength(2);
    expect(ring).toBeDefined();
    expect(ring?.close).toHaveBeenCalled();
    expect(tagged.every((notification) => notification.close.mock.calls.length > 0)).toBe(true);
  });

  it('leaves notifications with other tags alone', async () => {
    const { dispatch, open } = createScope();
    await dispatch('push', { data: pushData({ ...callMessage, tag: 'call:other', data: { callId: 'other' } }) });
    const other = open[0];

    await dispatch('push', {
      data: pushData({ v: 1, kind: 'call-cancel', title: 'Call ended', body: '', tag: 'call:abc', url: '/' }),
    });

    expect(other.close).not.toHaveBeenCalled();
  });
});

describe('notificationclick', () => {
  it('Answer opens /?call=<id>&action=answer when no Nerve window is open', async () => {
    const { dispatch, openWindow } = createScope();
    const { event, notification } = clickEvent('answer', storedCall);

    await dispatch('notificationclick', event);

    expect(notification.close).toHaveBeenCalled();
    expect(openWindow).toHaveBeenCalledWith(`${ORIGIN}/?call=abc&action=answer`);
  });

  it('Decline opens /?call=<id>&action=decline', async () => {
    const { dispatch, openWindow } = createScope();
    await dispatch('notificationclick', clickEvent('decline', storedCall).event);
    expect(openWindow).toHaveBeenCalledWith(`${ORIGIN}/?call=abc&action=decline`);
  });

  it('a body click opens the call without an action', async () => {
    const { dispatch, openWindow } = createScope();
    await dispatch('notificationclick', clickEvent('', storedCall).event);
    expect(openWindow).toHaveBeenCalledWith(`${ORIGIN}/?call=abc`);
  });

  it('focuses an existing Nerve window and posts the action instead of opening another', async () => {
    const existing = windowClient({ visibilityState: 'visible' });
    const { dispatch, openWindow } = createScope([existing]);

    await dispatch('notificationclick', clickEvent('answer', storedCall).event);

    expect(openWindow).not.toHaveBeenCalled();
    expect(existing.focus).toHaveBeenCalled();
    expect(existing.postMessage).toHaveBeenCalledWith({
      type: 'nerve:push-action',
      action: 'answer',
      kind: 'call',
      tag: 'call:abc',
      callId: 'abc',
      url: `${ORIGIN}/?call=abc&action=answer`,
      data: { callId: 'abc', expiresAt: 123 },
    });
  });

  it('reports a body click to an open window as action "default"', async () => {
    const existing = windowClient();
    const { dispatch } = createScope([existing]);

    await dispatch('notificationclick', clickEvent('', storedCall).event);

    expect(existing.postMessage).toHaveBeenCalledWith(expect.objectContaining({ action: 'default', callId: 'abc' }));
  });

  it('prefers the focused window, then a visible one', () => {
    const hidden = windowClient({ url: `${ORIGIN}/a` });
    const visible = windowClient({ url: `${ORIGIN}/b`, visibilityState: 'visible' });
    const focused = windowClient({ url: `${ORIGIN}/c`, focused: true, visibilityState: 'visible' });

    expect(pickClient([hidden, visible, focused], ORIGIN)).toBe(focused);
    expect(pickClient([hidden, visible], ORIGIN)).toBe(visible);
    expect(pickClient([hidden], ORIGIN)).toBe(hidden);
  });

  it('ignores windows on another origin', async () => {
    const foreign = windowClient({ url: 'https://other.example/' });
    const { dispatch, openWindow } = createScope([foreign]);

    await dispatch('notificationclick', clickEvent('answer', storedCall).event);

    expect(foreign.postMessage).not.toHaveBeenCalled();
    expect(openWindow).toHaveBeenCalled();
  });

  it('still delivers the message when the window refuses focus', async () => {
    const existing = windowClient({ focus: vi.fn().mockRejectedValue(new Error('refused')) });
    const { dispatch, openWindow } = createScope([existing]);

    await dispatch('notificationclick', clickEvent('answer', storedCall).event);

    expect(existing.postMessage).toHaveBeenCalled();
    expect(openWindow).not.toHaveBeenCalled();
  });

  it('opens a notice at its url and forwards a custom action to an open window', async () => {
    const stored = { kind: 'notice', tag: 'deploy', url: '/?view=kanban' };
    const closed = createScope();
    await closed.dispatch('notificationclick', clickEvent('', stored).event);
    expect(closed.openWindow).toHaveBeenCalledWith(`${ORIGIN}/?view=kanban`);

    const existing = windowClient();
    const open = createScope([existing]);
    await open.dispatch('notificationclick', clickEvent('open-board', stored).event);
    expect(existing.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'open-board', kind: 'notice', tag: 'deploy' }),
    );
  });

  it('survives a notification with no stored data', async () => {
    const { dispatch, openWindow } = createScope();
    await dispatch('notificationclick', clickEvent('', undefined).event);
    expect(openWindow).toHaveBeenCalledWith(`${ORIGIN}/`);
  });
});

describe('resolveClickUrl', () => {
  it('never leaves the origin', () => {
    expect(resolveClickUrl({ kind: 'notice', url: 'https://evil.example/phish' }, '', ORIGIN)).toBe(`${ORIGIN}/`);
    expect(resolveClickUrl({ kind: 'notice', url: '//evil.example/x' }, '', ORIGIN)).toBe(`${ORIGIN}/`);
  });

  it('encodes the call id and drops a stale action param on a body click', () => {
    const stored = { kind: 'call' as const, url: '/?action=answer', data: { callId: 'a b&c' } };
    expect(resolveClickUrl(stored, '', ORIGIN)).toBe(`${ORIGIN}/?call=a+b%26c`);
  });

  it('does not forward unknown actions as an answer', () => {
    const url = resolveClickUrl({ kind: 'call', url: '/', data: { callId: 'x' } }, 'mute', ORIGIN);
    expect(url).toBe(`${ORIGIN}/?call=x`);
  });
});

describe('pushsubscriptionchange', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function newSubscription(endpoint: string, key?: Uint8Array) {
    return {
      endpoint,
      ...(key ? { options: { applicationServerKey: key.buffer.slice(0) as ArrayBuffer } } : {}),
      toJSON: () => ({ endpoint, keys: { p256dh: 'p', auth: 'a' } }),
    };
  }

  it('re-subscribes with the server key and reports it, replacing the old endpoint', async () => {
    const { dispatch, subscribe } = createScope();
    const publicKey = uint8ArrayToUrlBase64(new Uint8Array(65).fill(5));
    subscribe.mockResolvedValue(newSubscription('https://fcm.googleapis.com/fcm/send/new'));
    fetchMock.mockImplementation(async (url: string) =>
      url === '/api/push/public-key'
        ? { ok: true, json: async () => ({ publicKey }) }
        : { ok: true, json: async () => ({ ok: true }) },
    );

    await dispatch('pushsubscriptionchange', {
      oldSubscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/old', options: {} },
      newSubscription: null,
    });

    expect(subscribe).toHaveBeenCalledWith(
      expect.objectContaining({ userVisibleOnly: true, applicationServerKey: expect.any(Uint8Array) }),
    );
    const post = fetchMock.mock.calls.find(([url]) => url === '/api/push/subscribe');
    expect(post).toBeTruthy();
    expect(post![1].method).toBe('POST');
    expect(JSON.parse(post![1].body)).toEqual({
      subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/new', keys: { p256dh: 'p', auth: 'a' } },
      oldEndpoint: 'https://fcm.googleapis.com/fcm/send/old',
    });
  });

  it('reports the browser-provided new subscription without subscribing again', async () => {
    const { dispatch, subscribe } = createScope();
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ok: true }) });

    await dispatch('pushsubscriptionchange', {
      oldSubscription: null,
      newSubscription: newSubscription('https://fcm.googleapis.com/fcm/send/fresh'),
    });

    expect(subscribe).not.toHaveBeenCalled();
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.subscription.endpoint).toBe('https://fcm.googleapis.com/fcm/send/fresh');
    expect(body.oldEndpoint).toBeUndefined();
  });

  it('names the key the browser subscribed with so the server can refuse a stale one', async () => {
    const { dispatch } = createScope();
    const key = new Uint8Array(65).fill(7);
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ok: true }) });

    await dispatch('pushsubscriptionchange', {
      oldSubscription: null,
      newSubscription: newSubscription('https://fcm.googleapis.com/fcm/send/fresh', key),
    });

    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.applicationServerKey).toBe(uint8ArrayToUrlBase64(key));
  });

  it('re-subscribes with a fresh server key when /api/push/subscribe returns 409', async () => {
    const { dispatch, subscribe } = createScope();
    const oldKey = new Uint8Array(65).fill(7);
    const freshKey = new Uint8Array(65).fill(9);
    const freshPublicKey = uint8ArrayToUrlBase64(freshKey);
    const unsubscribe = vi.fn().mockResolvedValue(true);
    const staleSub = {
      ...newSubscription('https://fcm.googleapis.com/fcm/send/stale', oldKey),
      unsubscribe,
    };
    subscribe.mockResolvedValue(newSubscription('https://fcm.googleapis.com/fcm/send/rotated', freshKey));

    let subscribeAttempts = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/push/public-key') {
        return { ok: true, status: 200, json: async () => ({ publicKey: freshPublicKey }) };
      }
      subscribeAttempts += 1;
      if (subscribeAttempts === 1) {
        return { ok: false, status: 409, json: async () => ({ error: 'key rotated' }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    });

    await dispatch('pushsubscriptionchange', {
      oldSubscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/older', options: {} },
      newSubscription: staleSub,
    });

    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(subscribe).toHaveBeenCalledTimes(1);
    const posts = fetchMock.mock.calls.filter(([url]) => url === '/api/push/subscribe');
    expect(posts).toHaveLength(2);
    expect(JSON.parse(posts[1][1].body)).toEqual({
      subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/rotated', keys: { p256dh: 'p', auth: 'a' } },
      applicationServerKey: freshPublicKey,
      oldEndpoint: 'https://fcm.googleapis.com/fcm/send/older',
    });
  });

  it('swallows network failures so the event never rejects', async () => {
    const { dispatch } = createScope();
    fetchMock.mockRejectedValue(new Error('offline'));

    await expect(
      dispatch('pushsubscriptionchange', {
        oldSubscription: null,
        newSubscription: newSubscription('https://fcm.googleapis.com/fcm/send/fresh'),
      }),
    ).resolves.toBeUndefined();
  });
});
