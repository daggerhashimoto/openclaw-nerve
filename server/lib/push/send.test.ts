/** Tests for sendPush: web-push options, fan-out, pruning, failure reporting. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebPushError } from 'web-push';
import { PushPayloadError } from './payload.js';
import { PushSubscriptionStore } from './subscriptions.js';
import { sendPushWith, type PushSenderDeps } from './send.js';

const VAPID = {
  publicKey: 'BVapidPublicKeyForTests',
  privateKey: 'private-key-for-tests',
  subject: 'https://nerve.example.com',
  source: 'file' as const,
};

let dir: string;
let store: PushSubscriptionStore;
let send: ReturnType<typeof vi.fn>;

function endpoint(n: number | string) {
  return `https://fcm.googleapis.com/fcm/send/device-${n}`;
}

async function subscribe(n: number | string, vapidPublicKey = VAPID.publicKey, userAgent?: string) {
  await store.upsert(
    { endpoint: endpoint(n), expirationTime: null, keys: { p256dh: `p-${n}`, auth: `a-${n}` } },
    { vapidPublicKey, ...(userAgent ? { userAgent } : {}) },
  );
}

function deps(): PushSenderDeps {
  return { store, send: send as unknown as PushSenderDeps['send'], vapid: () => VAPID };
}

function pushError(statusCode: number) {
  return new WebPushError('push failed', statusCode, {}, 'body', endpoint('x'));
}

const call = {
  kind: 'call' as const,
  title: 'Linus wants to talk',
  body: 'Build review',
  tag: 'call:c1',
  url: '/',
  data: { callId: 'c1' },
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nerve-send-'));
  store = new PushSubscriptionStore(path.join(dir, 'push', 'subscriptions.json'));
  send = vi.fn().mockResolvedValue({ statusCode: 201 });
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('sendPushWith', () => {
  it('sends the encoded payload with ring options and VAPID details to every subscription', async () => {
    await subscribe(1);
    await subscribe(2);

    const result = await sendPushWith(deps(), call);

    expect(result).toMatchObject({ attempted: 2, delivered: 2, pruned: 0, failed: 0 });
    expect(send).toHaveBeenCalledTimes(2);

    const [subscription, body, options] = send.mock.calls[0];
    expect(subscription).toEqual({
      endpoint: endpoint(1),
      keys: { p256dh: 'p-1', auth: 'a-1' },
      expirationTime: null,
    });
    const wire = JSON.parse(body as string);
    expect(wire).toMatchObject({
      v: 1,
      kind: 'call',
      tag: 'call:c1',
      url: '/',
      actions: [
        { action: 'answer', title: 'Answer' },
        { action: 'decline', title: 'Decline' },
      ],
    });
    expect(wire.data).toMatchObject({ callId: 'c1' });
    expect(options).toMatchObject({
      TTL: 45,
      urgency: 'high',
      vapidDetails: {
        subject: VAPID.subject,
        publicKey: VAPID.publicKey,
        privateKey: VAPID.privateKey,
      },
    });
    expect(options.topic).toMatch(/^[A-Za-z0-9_-]{1,32}$/);
    expect(options.timeout).toBeGreaterThan(0);
  });

  it('still fans out to an Android subscription (the documented double-ring limitation)', async () => {
    // docs/PWA.md tells Android users with the native app not to enable PWA
    // notifications until native-app devices can be filtered out of web push.
    const androidUserAgent =
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';
    await subscribe('android', VAPID.publicKey, androidUserAgent);

    const result = await sendPushWith(deps(), call);

    expect(result).toMatchObject({ attempted: 1, delivered: 1 });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('honours ttl, urgency and topic overrides', async () => {
    await subscribe(1);

    await sendPushWith(
      deps(),
      { kind: 'notice', title: 'Hi', body: '', tag: 'n1' },
      { ttl: 120, urgency: 'low', topic: 'my-topic' },
    );

    expect(send.mock.calls[0][2]).toMatchObject({ TTL: 120, urgency: 'low', topic: 'my-topic' });
  });

  it('omits the topic header for a plain notice', async () => {
    await subscribe(1);
    await sendPushWith(deps(), { kind: 'notice', title: 'Hi', body: '', tag: 'n1' });
    expect(send.mock.calls[0][2]).not.toHaveProperty('topic');
  });

  it('targets a single endpoint when asked', async () => {
    await subscribe(1);
    await subscribe(2);

    const result = await sendPushWith(deps(), call, { endpoint: endpoint(2) });

    expect(result.attempted).toBe(1);
    expect(send.mock.calls.map((callArgs) => callArgs[0].endpoint)).toEqual([endpoint(2)]);
  });

  it('prunes subscriptions the push service reports gone (404 and 410) and keeps the rest', async () => {
    await subscribe('ok');
    await subscribe('gone');
    await subscribe('missing');
    send.mockImplementation(async (sub: { endpoint: string }) => {
      if (sub.endpoint === endpoint('gone')) throw pushError(410);
      if (sub.endpoint === endpoint('missing')) throw pushError(404);
      return { statusCode: 201 };
    });

    const result = await sendPushWith(deps(), call);

    expect(result).toMatchObject({ attempted: 3, delivered: 1, pruned: 2, failed: 0 });
    expect((await store.list()).map((entry) => entry.endpoint)).toEqual([endpoint('ok')]);
  });

  it('keeps a subscription on a transient failure and reports it without the endpoint path', async () => {
    await subscribe('flaky');
    send.mockRejectedValue(pushError(503));

    const result = await sendPushWith(deps(), call);

    expect(result).toMatchObject({ attempted: 1, delivered: 0, pruned: 0, failed: 1 });
    expect(result.failures[0]).toMatchObject({ host: 'fcm.googleapis.com', statusCode: 503 });
    expect(JSON.stringify(result)).not.toContain('device-flaky');
    const [entry] = await store.list();
    expect(entry.lastFailure).toBeTruthy();
  });

  it('does not prune on 401/403, which describe the sender, not the subscription', async () => {
    await subscribe(1);
    send.mockRejectedValue(pushError(403));

    const result = await sendPushWith(deps(), call);

    expect(result).toMatchObject({ pruned: 0, failed: 1 });
    expect(await store.list()).toHaveLength(1);
  });

  it('drops subscriptions created under another VAPID key without sending to them', async () => {
    await subscribe('current');
    await subscribe('stale', 'BOldVapidKey');

    const result = await sendPushWith(deps(), call);

    expect(result).toMatchObject({ attempted: 1, delivered: 1, pruned: 1 });
    expect(send).toHaveBeenCalledTimes(1);
    expect((await store.list()).map((entry) => entry.endpoint)).toEqual([endpoint('current')]);
  });

  it('keeps the delivery counts when the store cannot be updated after sending', async () => {
    await subscribe(1);
    await subscribe(2);
    await subscribe(3);
    send.mockImplementation(async (target: { endpoint: string }) => {
      if (target.endpoint === endpoint(2)) throw pushError(410);
      return { statusCode: 201 };
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const diskFull = Object.assign(new Error(`ENOSPC: no space left on device, write '${dir}/push/x.tmp'`), {
      code: 'ENOSPC',
    });
    vi.spyOn(store, 'removeMany').mockRejectedValue(diskFull);
    vi.spyOn(store, 'recordResults').mockRejectedValue(diskFull);

    const result = await sendPushWith(deps(), call);

    expect(result).toMatchObject({ attempted: 3, delivered: 2, pruned: 0, failed: 0 });
    expect(send).toHaveBeenCalledTimes(3);
    expect(result.storeError).toMatch(/sent, but the subscription store could not be updated/i);
    expect(result.storeError).toContain('ENOSPC');
    // The client-visible message names no path.
    expect(result.storeError).not.toContain(dir);
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it('still records results when only pruning fails', async () => {
    await subscribe(1);
    await subscribe(2);
    send.mockImplementation(async (target: { endpoint: string }) => {
      if (target.endpoint === endpoint(2)) throw pushError(410);
      return { statusCode: 201 };
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(store, 'removeMany').mockRejectedValue(new Error('read-only'));
    const record = vi.spyOn(store, 'recordResults');

    const result = await sendPushWith(deps(), call);

    expect(result.delivered).toBe(1);
    expect(result.storeError).toMatch(/prune gone subscriptions/);
    expect(record).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('leaves storeError unset when bookkeeping succeeds', async () => {
    await subscribe(1);
    expect((await sendPushWith(deps(), call)).storeError).toBeUndefined();
  });

  it('resolves with zero attempts when nobody is subscribed', async () => {
    expect(await sendPushWith(deps(), call)).toEqual({
      attempted: 0,
      delivered: 0,
      pruned: 0,
      failed: 0,
      failures: [],
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects an invalid payload before touching the network', async () => {
    await subscribe(1);
    await expect(sendPushWith(deps(), { ...call, data: {} })).rejects.toBeInstanceOf(PushPayloadError);
    expect(send).not.toHaveBeenCalled();
  });
});
