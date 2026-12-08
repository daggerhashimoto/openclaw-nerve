/** Tests for native push delivery and the call-request notifier. */
import { describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { openPayload } from './crypto.js';
import { NativeDeviceStore, type RegisterDeviceInput } from './devices.js';
import { createNativeCallNotifier, NativePushDelivery } from './delivery.js';
import type { NativePushProvider, PushSendOptions, PushSendResult } from './fcm.js';
import { buildTestCallMessage, CALL_ENDED_TTL_SECONDS, type NativeCallRequest } from './payload.js';

const NOW = 1_795_900_000_000;

interface Sent {
  token: string;
  data: Record<string, string>;
  options: PushSendOptions;
}

function provider(results: Record<string, PushSendResult> = {}): NativePushProvider & { sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    name: 'fcm',
    sent,
    send: vi.fn(async (token: string, data: Record<string, string>, options: PushSendOptions) => {
      sent.push({ token, data, options });
      return results[token] ?? { ok: true };
    }),
  };
}

function register(store: NativeDeviceStore, suffix: string) {
  const key = randomBytes(32);
  const input: RegisterDeviceInput = {
    installationId: `install-${suffix}`,
    platform: 'android',
    provider: 'fcm',
    token: `token-${suffix}-aaaaaaaaaaaa`,
    key: key.toString('base64'),
  };
  return { device: store.upsert(input, NOW).device, key };
}

function request(overrides: Partial<NativeCallRequest> = {}): NativeCallRequest {
  return {
    id: 'call_abcdefgh1234',
    agentId: 'linus',
    reason: 'The deploy failed and I need a decision',
    urgency: 'normal',
    createdAt: NOW,
    ringUntil: NOW + 45_000,
    state: 'ringing',
    ...overrides,
  };
}

function open(sent: Sent, key: Buffer) {
  expect(sent.data.nerve).toBe('1');
  return JSON.parse(openPayload(key, sent.data.d, { n: sent.data.n, c: sent.data.c })) as Record<string, unknown>;
}

describe('NativePushDelivery', () => {
  it('seals the call for each device with its own key', async () => {
    const store = new NativeDeviceStore();
    const a = register(store, 'a');
    const b = register(store, 'b');
    const push = provider();
    const notifier = createNativeCallNotifier(new NativePushDelivery({ store, provider: push, now: () => NOW }), { now: () => NOW });

    await notifier.onIncomingCall(request());

    expect(push.sent).toHaveLength(2);
    const toA = push.sent.find((sent) => sent.token === a.device.token)!;
    const toB = push.sent.find((sent) => sent.token === b.device.token)!;
    expect(toA.data.d).toBe(a.device.id);
    expect(() => open(toA, b.key)).toThrow();
    expect(open(toA, a.key)).toEqual({
      v: 1,
      type: 'call',
      id: 'call_abcdefgh1234',
      agentId: 'linus',
      agentName: 'Linus',
      reason: 'The deploy failed and I need a decision',
      urgency: 'normal',
      createdAt: NOW,
      ringUntil: NOW + 45_000,
      sentAt: NOW,
      answerPath: '/?call=call_abcdefgh1234&action=answer',
      declinePath: '/api/calls/call_abcdefgh1234/decline',
    });
    expect(open(toB, b.key).id).toBe('call_abcdefgh1234');
    // The ring never outlives the request, and a pending end replaces it.
    expect(toA.options).toEqual({ ttlSeconds: 45, collapseKey: 'call_abcdefgh1234', priority: 'high' });
    // FCM sees no call details.
    expect(JSON.stringify(toA.data)).not.toContain('deploy');
  });

  it('sends call-ended so phones stop ringing', async () => {
    const store = new NativeDeviceStore();
    const a = register(store, 'a');
    const push = provider();
    const notifier = createNativeCallNotifier(new NativePushDelivery({ store, provider: push, now: () => NOW }), { now: () => NOW });

    await notifier.onCallRequestEnded(request({ state: 'cancelled', endedAt: NOW + 5000 }));

    expect(open(push.sent[0], a.key)).toEqual({
      v: 1,
      type: 'call-ended',
      id: 'call_abcdefgh1234',
      agentId: 'linus',
      agentName: 'Linus',
      state: 'cancelled',
      endedAt: NOW + 5000,
      sentAt: NOW,
    });
    expect(push.sent[0].options).toEqual({ ttlSeconds: CALL_ENDED_TTL_SECONDS, collapseKey: 'call_abcdefgh1234', priority: 'high' });
  });

  it('shows the agent\'s display name from the resolver, and its id-based name when there is none', async () => {
    const store = new NativeDeviceStore();
    const a = register(store, 'a');
    const push = provider();
    const delivery = new NativePushDelivery({ store, provider: push, now: () => NOW });
    const named = createNativeCallNotifier(delivery, { now: () => NOW, resolveAgentName: async (id) => (id === 'main' ? 'Kim' : undefined) });

    await named.onIncomingCall(request({ agentId: 'main' }));
    await named.onCallRequestEnded(request({ agentId: 'main', state: 'missed', endedAt: NOW + 45_000 }));
    await named.onIncomingCall(request({ agentId: 'linus' }));
    const broken = createNativeCallNotifier(delivery, { now: () => NOW, resolveAgentName: async () => { throw new Error('gateway down'); } });
    await broken.onIncomingCall(request({ agentId: 'ops-bot' }));

    expect(push.sent.map((sent) => open(sent, a.key).agentName)).toEqual(['Kim', 'Kim', 'Linus', 'Ops bot']);
  });

  it('does not ring for a request that already stopped ringing', async () => {
    const store = new NativeDeviceStore();
    register(store, 'a');
    const push = provider();
    const notifier = createNativeCallNotifier(new NativePushDelivery({ store, provider: push, now: () => NOW }), { now: () => NOW });

    await notifier.onIncomingCall(request({ ringUntil: NOW - 1 }));
    await notifier.onIncomingCall(request({ state: 'answered' }));
    expect(push.sent).toEqual([]);
  });

  it('removes devices with dead tokens and records other failures', async () => {
    const store = new NativeDeviceStore();
    const dead = register(store, 'dead');
    const flaky = register(store, 'flaky');
    const good = register(store, 'good');
    const push = provider({
      [dead.device.token]: { ok: false, tokenInvalid: true, error: 'FCM 404 UNREGISTERED', status: 404 },
      [flaky.device.token]: { ok: false, tokenInvalid: false, error: 'FCM 503 UNAVAILABLE', status: 503 },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const delivery = new NativePushDelivery({ store, provider: push, now: () => NOW + 10 });

    const summary = await createNativeCallNotifier(delivery, { now: () => NOW }).onIncomingCall(request());
    expect(summary).toBeUndefined();

    expect(store.get(dead.device.id)).toBeNull();
    expect(store.get(flaky.device.id)?.lastError).toBe('FCM 503 UNAVAILABLE');
    expect(store.get(good.device.id)?.lastDeliveredAt).toBe(NOW + 10);
    warn.mockRestore();
  });

  it('keeps a registration that replaced a dead token while the send was in flight', async () => {
    const store = new NativeDeviceStore();
    const { device } = register(store, 'phone');
    const fresh = 'token-phone-fresh-bbbbbbbbbbbb';
    const push = provider();
    (push.send as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      // FCM rotated the token: the app re-registers before Nerve hears back.
      store.upsert({
        installationId: device.installationId,
        platform: 'android',
        provider: 'fcm',
        token: fresh,
        key: device.key,
      }, NOW + 1);
      return { ok: false, tokenInvalid: true, error: 'FCM 404 UNREGISTERED', status: 404 };
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const delivery = new NativePushDelivery({ store, provider: push, now: () => NOW + 10 });

    const outcome = await delivery.sendToDevice(device, buildTestCallMessage(NOW));

    expect(outcome).toMatchObject({ ok: false, removed: false });
    expect(store.get(device.id)).toMatchObject({ token: fresh });
    expect(store.get(device.id)?.lastError).toBeUndefined();
    warn.mockRestore();
  });

  it('does not pin a failure on a token that replaced the one sent to', async () => {
    const store = new NativeDeviceStore();
    const { device } = register(store, 'phone');
    const push = provider();
    (push.send as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      store.upsert({
        installationId: device.installationId,
        platform: 'android',
        provider: 'fcm',
        token: 'token-phone-fresh-bbbbbbbbbbbb',
        key: device.key,
      }, NOW + 1);
      return { ok: false, tokenInvalid: false, error: 'FCM 503 UNAVAILABLE', status: 503 };
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const delivery = new NativePushDelivery({ store, provider: push, now: () => NOW + 10 });

    await delivery.sendToDevice(device, buildTestCallMessage(NOW));
    expect(store.get(device.id)?.lastError).toBeUndefined();
    warn.mockRestore();
  });

  it('summarises a broadcast and survives a throwing provider', async () => {
    const store = new NativeDeviceStore();
    const a = register(store, 'a');
    register(store, 'b');
    const push = provider();
    (push.send as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      throw new Error('boom');
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const delivery = new NativePushDelivery({ store, provider: push, now: () => NOW });

    const summary = await delivery.sendToAll({
      v: 1, type: 'call-ended', id: 'call_x1234567', agentId: 'linus', agentName: 'Linus', state: 'missed', endedAt: NOW, sentAt: NOW,
    });
    expect(summary).toMatchObject({ attempted: 2, delivered: 1, failed: 1, removed: 0 });
    expect(store.get(a.device.id)?.lastError).toBe('Send failed: boom');
    warn.mockRestore();
  });

  it('does nothing without registered devices', async () => {
    const push = provider();
    const delivery = new NativePushDelivery({ store: new NativeDeviceStore(), provider: push });
    const summary = await delivery.sendToAll({
      v: 1, type: 'call-ended', id: 'call_x1234567', agentId: 'linus', agentName: 'Linus', state: 'missed', endedAt: NOW, sentAt: NOW,
    });
    expect(summary).toMatchObject({ attempted: 0, delivered: 0 });
    expect(push.send).not.toHaveBeenCalled();
  });

  it('suppresses a ring when the call ends while the agent name lookup is still in flight', async () => {
    const store = new NativeDeviceStore();
    const { key } = register(store, 'phone');
    const push = provider();
    const delivery = new NativePushDelivery({ store, provider: push, now: () => NOW });

    let resolveName!: (name: string) => void;
    let firstLookup = true;
    const notifier = createNativeCallNotifier(delivery, {
      now: () => NOW,
      resolveAgentName: async () => {
        if (firstLookup) {
          firstLookup = false;
          return new Promise<string>((resolve) => { resolveName = resolve; });
        }
        return 'Linus';
      },
    });

    const ringPromise = notifier.onIncomingCall({
      id: 'call_early_end',
      agentId: 'linus',
      reason: 'Quick sync',
      state: 'ringing',
      ringUntil: NOW + 60_000,
    });
    // Let the queued ring enter resolveAgentName before ending the call
    await Promise.resolve();
    const endPromise = notifier.onCallRequestEnded({
      id: 'call_early_end',
      agentId: 'linus',
      reason: 'Quick sync',
      state: 'cancelled',
      ringUntil: NOW + 60_000,
    });

    resolveName('Linus');
    await Promise.all([ringPromise, endPromise]);

    expect(push.send).toHaveBeenCalledTimes(1);
    const [, data] = (push.send as ReturnType<typeof vi.fn>).mock.calls[0];
    const opened = JSON.parse(openPayload(key, data.d, { n: data.n, c: data.c })) as { type: string };
    expect(opened.type).toBe('call-ended');
  });

  it('serializes incoming ring and call-ended sends for the same call so ring never overwrites call-ended', async () => {
    const store = new NativeDeviceStore();
    const { key } = register(store, 'phone');
    const order: string[] = [];
    let releaseFirstSend!: () => void;
    let sendCount = 0;
    const push: NativePushProvider = {
      send: vi.fn(async (_token, data) => {
        const msg = JSON.parse(openPayload(key, data.d, { n: data.n, c: data.c })) as { type: string };
        sendCount += 1;
        if (sendCount === 1) {
          await new Promise<void>((resolve) => { releaseFirstSend = resolve; });
        }
        order.push(msg.type);
        return { ok: true, messageId: `m-${sendCount}` };
      }),
    };
    const delivery = new NativePushDelivery({ store, provider: push, now: () => NOW });
    const notifier = createNativeCallNotifier(delivery, {
      now: () => NOW,
      resolveAgentName: async () => 'Linus',
    });

    const ringPromise = notifier.onIncomingCall({
      id: 'call_serial',
      agentId: 'linus',
      reason: 'Deploy check',
      state: 'ringing',
      ringUntil: NOW + 60_000,
    });
    // Wait until the ring send is actively in flight before ending the call
    await new Promise((r) => setTimeout(r, 10));
    const endPromise = notifier.onCallRequestEnded({
      id: 'call_serial',
      agentId: 'linus',
      reason: 'Deploy check',
      state: 'answered',
      ringUntil: NOW + 60_000,
    });

    releaseFirstSend();
    await Promise.all([ringPromise, endPromise]);

    expect(order).toEqual(['call', 'call-ended']);
  });
});
