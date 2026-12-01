/** Tests for the web push call notifier: payload shape, end cancel, failure safety. */
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import {
  buildCallEndedPush,
  buildIncomingCallPush,
  CALL_CANCEL_TTL_SECONDS,
  callTag,
  callUrl,
  createWebPushCallNotifier,
  registerWebPushCallNotifier,
} from './call-notifier.js';
import type { PushCallRequest } from './call-notifier.js';
import { buildPushMessage, type PushPayload, type PushSendOptions } from './payload.js';
import type { SendPushResult } from './send.js';

const ID = 'call_AbCdEf123456';
const NOW = 1_000_000;
const RING_UNTIL = NOW + 45_000;

const EMPTY_RESULT: SendPushResult = {
  attempted: 0,
  delivered: 0,
  pruned: 0,
  failed: 0,
  failures: [],
};

function request(overrides: Partial<PushCallRequest> = {}): PushCallRequest {
  return {
    id: ID,
    agentId: 'linus',
    reason: 'The deploy needs a go/no-go.',
    state: 'ringing',
    ringUntil: RING_UNTIL,
    ...overrides,
  };
}

type SendPush = (payload: PushPayload, options?: PushSendOptions) => Promise<SendPushResult>;

/** `vi.fn` with no parameters would type `mock.calls` as empty; this keeps the payload and options. */
function sendMock(): Mock<SendPush> {
  return vi.fn(async () => EMPTY_RESULT) as unknown as Mock<SendPush>;
}

function notifier(options: Parameters<typeof createWebPushCallNotifier>[0] = {}) {
  const send = sendMock();
  const created = createWebPushCallNotifier({
    send,
    resolveAgentName: async () => 'Linus',
    now: () => NOW,
    ...options,
  });
  return { send, created };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('call push payloads', () => {
  it('rings with the agent, reason, per-call tag and deep link', () => {
    expect(buildIncomingCallPush(request(), 'Linus')).toMatchObject({
      kind: 'call',
      title: 'Linus wants to talk',
      body: 'The deploy needs a go/no-go.',
      tag: `call:${ID}`,
      url: `/?call=${ID}`,
      data: { callId: ID, expiresAt: RING_UNTIL },
      actions: [
        { action: 'answer', title: 'Answer' },
        { action: 'decline', title: 'Decline' },
      ],
    });
    expect(callTag(ID)).toBe(`call:${ID}`);
    expect(callUrl(ID)).toBe(`/?call=${ID}`);
  });

  it('closes the notification on every ended state with the same tag', () => {
    for (const state of ['answered', 'declined', 'missed', 'cancelled', 'expired']) {
      expect(buildCallEndedPush(request({ state }), 'Linus')).toMatchObject({
        kind: 'call-cancel',
        tag: `call:${ID}`,
        url: `/?call=${ID}`,
        body: expect.any(String),
      });
    }
  });

  it('passes the push layer unchanged, and the cancel shares the ring topic', () => {
    const ring = buildPushMessage(buildIncomingCallPush(request(), 'Linus'), {}, NOW);
    expect(ring.message).toMatchObject({
      v: 1,
      kind: 'call',
      tag: `call:${ID}`,
      url: `/?call=${ID}`,
      data: { callId: ID, expiresAt: RING_UNTIL },
      actions: [
        { action: 'answer', title: 'Answer' },
        { action: 'decline', title: 'Decline' },
      ],
    });
    expect(ring.urgency).toBe('high');
    expect(ring.topic).toMatch(/^[A-Za-z0-9_-]{1,32}$/);

    const cancel = buildPushMessage(buildCallEndedPush(request({ state: 'declined' }), 'Linus'), {}, NOW);
    expect(cancel.message).toMatchObject({ kind: 'call-cancel', tag: `call:${ID}` });
    expect(cancel.message.actions).toBeUndefined();
    expect(cancel.topic).toBe(ring.topic);
  });
});

describe('createWebPushCallNotifier', () => {
  it('sends a call push for a ringing request and a cancel when it ends', async () => {
    const { send, created } = notifier();

    await created.onIncomingCall?.(request());
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({
      kind: 'call',
      title: 'Linus wants to talk',
      tag: `call:${ID}`,
      data: { callId: ID },
    });

    await created.onCallRequestEnded?.(request({ state: 'answered' }));
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0]).toMatchObject({
      kind: 'call-cancel',
      title: 'Call ended',
      tag: `call:${ID}`,
      body: "Linus's call was answered.",
    });
  });

  it('does not ring a request that already ended or whose window closed', async () => {
    const { send, created } = notifier();

    await created.onIncomingCall?.(request({ state: 'answered' }));
    await created.onIncomingCall?.(request({ ringUntil: NOW }));
    expect(send).not.toHaveBeenCalled();
  });

  it('sends the cancel only after the ring it closes, even when the ring is slow', async () => {
    let finishRing: (() => void) | null = null;
    const send = vi.fn()
      .mockImplementationOnce(() => new Promise<SendPushResult>((resolve) => {
        finishRing = () => resolve(EMPTY_RESULT);
      }))
      .mockResolvedValue(EMPTY_RESULT) as unknown as Mock<SendPush>;
    const created = createWebPushCallNotifier({
      send,
      resolveAgentName: async () => 'Linus',
      now: () => NOW,
    });

    const ring = created.onIncomingCall?.(request());
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0][0]).toMatchObject({ kind: 'call' });

    // The call ends while the ring request is still in flight; the cancel waits
    // for that request to settle so it cannot overtake the ring.
    const cancel = created.onCallRequestEnded?.(request({ state: 'declined' }));
    expect(send).toHaveBeenCalledTimes(1);

    finishRing?.();
    await Promise.all([ring, cancel]);
    expect(send.mock.calls.map(([payload]) => payload.kind)).toEqual(['call', 'call-cancel']);
  });

  it('does not ring when the call ends while the name lookup is pending', async () => {
    let lookupStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      lookupStarted = resolve;
    });
    let resolveName!: (name: string | undefined) => void;
    const pendingName = new Promise<string | undefined>((resolve) => {
      resolveName = resolve;
    });
    const { send, created } = notifier({
      resolveAgentName: () => {
        lookupStarted();
        return pendingName;
      },
    });

    const ring = created.onIncomingCall?.(request());
    await started;
    const cancel = created.onCallRequestEnded?.(request({ state: 'declined' }));
    resolveName('Linus');
    await Promise.all([ring, cancel]);

    expect(send.mock.calls.map(([payload]) => payload.kind)).toEqual(['call-cancel']);
    expect(send.mock.calls[0][1]).toEqual({ ttl: CALL_CANCEL_TTL_SECONDS });
  });

  it('derives the ring TTL from the remaining ring window and uses a longer cancel TTL', async () => {
    const { send, created } = notifier();

    await created.onIncomingCall?.(request({ ringUntil: NOW + 10_000 }));
    await created.onCallRequestEnded?.(request({ state: 'declined' }));

    expect(send.mock.calls.map(([, options]) => options)).toEqual([
      { ttl: 10 },
      { ttl: CALL_CANCEL_TTL_SECONDS },
    ]);
  });

  it('passes the whole configured long ring window as the ring TTL', async () => {
    const { send, created } = notifier();

    await created.onIncomingCall?.(request({ ringUntil: NOW + 120_000 }));

    expect(send.mock.calls[0][1]).toEqual({ ttl: 120 });
  });

  it('never passes a zero TTL near the deadline', async () => {
    const { send, created } = notifier();

    await created.onIncomingCall?.(request({ ringUntil: NOW + 200 }));

    expect(send.mock.calls[0][1]).toEqual({ ttl: 1 });
  });

  it('measures the ring TTL after the name lookup', async () => {
    let clock = NOW;
    const { send, created } = notifier({
      now: () => clock,
      resolveAgentName: async () => {
        clock += 1_000;
        return 'Linus';
      },
    });

    await created.onIncomingCall?.(request({ ringUntil: NOW + 10_000 }));

    expect(send.mock.calls[0][1]).toEqual({ ttl: 9 });
  });

  it('falls back to a name made from the agent id when the lookup fails', async () => {
    const { send, created } = notifier({ resolveAgentName: async () => { throw new Error('gateway down'); } });

    await created.onIncomingCall?.(request());
    expect(send.mock.calls[0][0]).toMatchObject({ title: 'Linus wants to talk' });
  });

  it('never rejects when the push sender is misconfigured', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const send = vi.fn(async () => {
      throw new Error('NERVE_VAPID_PUBLIC_KEY and NERVE_VAPID_PRIVATE_KEY must be set together.');
    }) as unknown as Mock<SendPush>;
    const created = createWebPushCallNotifier({
      send,
      resolveAgentName: async () => 'Linus',
      now: () => NOW,
    });

    await expect(created.onIncomingCall?.(request())).resolves.toBeUndefined();
    await expect(created.onCallRequestEnded?.(request({ state: 'missed' }))).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0][0]).toContain('call ring');
  });

  it('logs the devices a ring or cancel could not reach', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const failing: SendPushResult = {
      attempted: 3,
      delivered: 1,
      pruned: 0,
      failed: 2,
      failures: [
        { host: 'fcm.googleapis.com', statusCode: 500, message: 'Received unexpected response code' },
        { host: 'updates.push.services.mozilla.com', message: 'socket hang up' },
      ],
    };
    const send = vi.fn(async () => failing) as unknown as Mock<SendPush>;
    const created = createWebPushCallNotifier({
      send,
      resolveAgentName: async () => 'Linus',
      now: () => NOW,
    });

    await expect(created.onIncomingCall?.(request())).resolves.toBeUndefined();
    await expect(created.onCallRequestEnded?.(request({ state: 'missed' }))).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0][0]).toBe('[push] Could not deliver the call ring to 2 of 3 subscriptions:');
    expect(warn.mock.calls[0][1]).toBe(
      'fcm.googleapis.com: Received unexpected response code; updates.push.services.mozilla.com: socket hang up',
    );
    expect(warn.mock.calls[1][0]).toContain('call cancel');
  });

  it('warns when every subscription was pruned and the ring reached no device', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const pruned: SendPushResult = {
      attempted: 2,
      delivered: 0,
      pruned: 2,
      failed: 0,
      failures: [],
    };
    const send = vi.fn(async () => pruned) as unknown as Mock<SendPush>;
    const created = createWebPushCallNotifier({
      send,
      resolveAgentName: async () => 'Linus',
      now: () => NOW,
    });

    await created.onIncomingCall?.(request());

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toBe(
      '[push] The call ring reached no device (0 delivered of 2 attempted, 2 pruned).',
    );
  });

  it('warns when every subscription used an old VAPID key and the ring reached no device', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const stale: SendPushResult = {
      attempted: 0,
      delivered: 0,
      pruned: 2,
      failed: 0,
      failures: [],
    };
    const send = vi.fn(async () => stale) as unknown as Mock<SendPush>;
    const created = createWebPushCallNotifier({
      send,
      resolveAgentName: async () => 'Linus',
      now: () => NOW,
    });

    await created.onIncomingCall?.(request());

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toBe(
      '[push] The call ring reached no device (0 delivered of 0 attempted, 2 pruned).',
    );
  });

  it('stays quiet when every subscription was reached or none exist', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const delivered: SendPushResult = { ...EMPTY_RESULT, attempted: 2, delivered: 2 };
    const send = vi.fn()
      .mockResolvedValueOnce(delivered)
      .mockResolvedValueOnce(EMPTY_RESULT) as unknown as Mock<SendPush>;
    const created = createWebPushCallNotifier({
      send,
      resolveAgentName: async () => 'Linus',
      now: () => NOW,
    });

    await created.onIncomingCall?.(request());
    await created.onCallRequestEnded?.(request({ state: 'answered' }));
    expect(send).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalled();
  });

  it('registers the notifier and returns its unregister function', () => {
    const unregister = vi.fn();
    const addNotifier = vi.fn(() => unregister);
    const options = { send: sendMock() };

    expect(registerWebPushCallNotifier(addNotifier, options)).toBe(unregister);
    expect(addNotifier).toHaveBeenCalledTimes(1);
    expect(addNotifier.mock.calls[0][0]).toMatchObject({
      onIncomingCall: expect.any(Function),
      onCallRequestEnded: expect.any(Function),
    });
  });
});
