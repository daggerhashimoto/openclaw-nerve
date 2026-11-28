/** Tests for the durable push subscription store. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MAX_SUBSCRIPTIONS,
  PushSubscriptionStore,
  pushSubscriptionSchema,
  validatePushEndpoint,
} from './subscriptions.js';

let dir: string;
let file: string;
let store: PushSubscriptionStore;

const KEY = 'BPublicKeyUnderTest';

function sub(n: number | string, extra: Record<string, unknown> = {}) {
  return {
    endpoint: `https://fcm.googleapis.com/fcm/send/device-${n}`,
    expirationTime: null,
    keys: { p256dh: `p256dh-${n}`, auth: `auth-${n}` },
    ...extra,
  };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nerve-subs-'));
  file = path.join(dir, 'push', 'subscriptions.json');
  store = new PushSubscriptionStore(file);
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('PushSubscriptionStore', () => {
  it('persists subscriptions durably, privately, across store instances', async () => {
    await store.upsert(sub(1), { vapidPublicKey: KEY, userAgent: 'UA/1' });

    const reopened = new PushSubscriptionStore(file);
    const list = await reopened.list();

    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      endpoint: sub(1).endpoint,
      keys: sub(1).keys,
      vapidPublicKey: KEY,
      userAgent: 'UA/1',
    });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
  });

  it('dedupes by endpoint: a re-subscribe updates the record instead of adding one', async () => {
    const first = await store.upsert(sub(1), { vapidPublicKey: KEY, now: 1000 });
    const second = await store.upsert(
      { ...sub(1), keys: { p256dh: 'rotated', auth: 'rotated-auth' } },
      { vapidPublicKey: 'BNewKey', now: 2000 },
    );

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    const list = await store.list();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      keys: { p256dh: 'rotated', auth: 'rotated-auth' },
      vapidPublicKey: 'BNewKey',
      createdAt: 1000,
      updatedAt: 2000,
    });
  });

  it('removes one subscription and reports whether it existed', async () => {
    await store.upsert(sub(1), { vapidPublicKey: KEY });
    await store.upsert(sub(2), { vapidPublicKey: KEY });

    expect(await store.remove(sub(1).endpoint)).toBe(true);
    expect(await store.remove(sub(1).endpoint)).toBe(false);
    expect((await store.list()).map((entry) => entry.endpoint)).toEqual([sub(2).endpoint]);
  });

  it('prunes several gone endpoints in one write', async () => {
    for (const n of [1, 2, 3]) await store.upsert(sub(n), { vapidPublicKey: KEY });

    expect(await store.removeMany([sub(1).endpoint, sub(3).endpoint, 'https://unknown.example.com/x'])).toBe(2);
    expect((await store.list()).map((entry) => entry.endpoint)).toEqual([sub(2).endpoint]);
  });

  it('serialises concurrent upserts without losing writes', async () => {
    await Promise.all(
      Array.from({ length: 12 }, (_, n) => store.upsert(sub(n), { vapidPublicKey: KEY })),
    );
    expect(await store.list()).toHaveLength(12);
  });

  it('caps the list, evicting the least recently refreshed subscription', async () => {
    for (let n = 0; n < MAX_SUBSCRIPTIONS; n += 1) {
      await store.upsert(sub(n), { vapidPublicKey: KEY, now: 1000 + n });
    }
    const result = await store.upsert(sub('new'), { vapidPublicKey: KEY, now: 99_999 });

    expect(result.evicted).toEqual([sub(0).endpoint]);
    const endpoints = (await store.list()).map((entry) => entry.endpoint);
    expect(endpoints).toHaveLength(MAX_SUBSCRIPTIONS);
    expect(endpoints).toContain(sub('new').endpoint);
    expect(endpoints).not.toContain(sub(0).endpoint);
  });

  it('records send outcomes and clears a failure once a send succeeds', async () => {
    await store.upsert(sub(1), { vapidPublicKey: KEY });

    await store.recordResults([{ endpoint: sub(1).endpoint, ok: false, error: 'boom' }], 5000);
    expect((await store.list())[0]).toMatchObject({ lastFailureAt: 5000, lastFailure: 'boom' });

    await store.recordResults([{ endpoint: sub(1).endpoint, ok: true }], 6000);
    const entry = (await store.list())[0];
    expect(entry.lastSuccessAt).toBe(6000);
    expect(entry.lastFailure).toBeUndefined();
  });

  it('starts empty and keeps a copy when the file is corrupt', async () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{broken');

    expect(await store.list()).toEqual([]);
    const leftovers = fs.readdirSync(path.dirname(file)).filter((name) => name.includes('.corrupt-'));
    expect(leftovers).toHaveLength(1);

    await store.upsert(sub(1), { vapidPublicKey: KEY });
    expect(await store.list()).toHaveLength(1);
  });
});

describe('validatePushEndpoint', () => {
  it.each([
    'https://fcm.googleapis.com/fcm/send/abc',
    'https://updates.push.services.mozilla.com/wpush/v2/abc',
    'https://web.push.apple.com/QGx',
    'https://wns2-par02p.notify.windows.com/w/?token=abc',
    'https://fcm.googleapis.com./fcm/send/abc',
  ])('accepts a public push service endpoint: %s', (endpoint) => {
    expect(validatePushEndpoint(endpoint)).toBeNull();
  });

  it.each([
    ['http://fcm.googleapis.com/x', 'https'],
    ['https://127.0.0.1/x', 'IP'],
    ['https://169.254.169.254/latest/meta-data', 'IP'],
    ['https://[::1]/x', 'IP'],
    ['https://2130706433/x', 'IP'],
    ['https://localhost/x', 'public'],
    ['https://nerve.local/x', 'public'],
    ['https://metadata.internal/x', 'public'],
    ['https://localhost./x', 'public'],
    ['https://metadata.internal./x', 'public'],
    ['https://nerve.local../x', 'public'],
    ['https://intranet./x', 'public'],
    ['https://127.0.0.1./x', 'IP'],
    ['https://intranet/x', 'public'],
    ['https://fcm.googleapis.com:8443/x', 'port'],
    ['https://user:pw@fcm.googleapis.com/x', 'credentials'],
    ['not a url', 'URL'],
  ])('rejects %s', (endpoint, reason) => {
    expect(validatePushEndpoint(endpoint)).toMatch(new RegExp(reason, 'i'));
  });
});

describe('pushSubscriptionSchema', () => {
  it('accepts the shape of PushSubscription.toJSON()', () => {
    expect(pushSubscriptionSchema.safeParse(sub(1)).success).toBe(true);
  });

  it('rejects missing or non-base64url keys', () => {
    expect(pushSubscriptionSchema.safeParse({ endpoint: sub(1).endpoint }).success).toBe(false);
    expect(
      pushSubscriptionSchema.safeParse({ ...sub(1), keys: { p256dh: 'has space', auth: 'ok' } }).success,
    ).toBe(false);
  });
});
