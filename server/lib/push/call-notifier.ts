/**
 * Web push delivery for agent call requests.
 *
 * Registers with the call-request store's `addCallRequestNotifier`, next to the
 * SSE stream and the native (FCM) notifier. A ringing request becomes a `call`
 * push (title, reason, Answer / Decline) with tag `call:<id>`; every way a call
 * can stop ringing sends a `call-cancel` with the same tag, so the notification
 * closes on answer, decline, cancel, timeout and expiry. The store emits
 * `onCallRequestEnded` exactly once per request, so a cancel is never sent
 * twice for one transition.
 *
 * Web push needs no opt-in: `sendPush` generates a VAPID keypair on first use
 * and resolves with zero attempts when no device is subscribed. A malformed
 * `NERVE_VAPID_*` configuration makes it reject; this module logs that and
 * never lets it reach the call lifecycle (the same rule the store applies to
 * every notifier).
 * @module
 */

import { lookupAgentDisplayName } from '../agent-names.js';
import type { CallRequest, CallRequestNotifier } from '../call-requests.js';
import { agentDisplayName } from '../native-push/payload.js';
import { sendPush, type SendPushResult } from './send.js';
import type { PushPayload } from './payload.js';

/** The fields of a call request the push builders read. */
export type PushCallRequest = Pick<CallRequest, 'id' | 'agentId' | 'reason' | 'state' | 'ringUntil'>;

/** Notification identity shared by a ring and its cancel. */
export function callTag(id: string): string {
  return `call:${id}`;
}

/** The in-app path a ring notification opens; the worker adds `action` on a button click. */
export function callUrl(id: string): string {
  return `/?call=${encodeURIComponent(id)}`;
}

/** The push that rings the operator's PWAs. */
export function buildIncomingCallPush(request: PushCallRequest, agentName: string): PushPayload {
  return {
    kind: 'call',
    title: `${agentName} wants to talk`,
    body: request.reason,
    tag: callTag(request.id),
    url: callUrl(request.id),
    data: {
      callId: request.id,
      // The request's own deadline (server clock), not the send time: the app
      // uses it to refuse a stale Answer on a slow or queued push.
      expiresAt: request.ringUntil,
    },
    actions: [
      { action: 'answer', title: 'Answer' },
      { action: 'decline', title: 'Decline' },
    ],
  };
}

function endedBody(request: PushCallRequest, agentName: string): string {
  switch (request.state) {
    case 'answered':
      return `${agentName}'s call was answered.`;
    case 'declined':
      return `${agentName}'s call was declined.`;
    case 'missed':
      return `Missed call from ${agentName}.`;
    case 'cancelled':
      return `${agentName} cancelled the call.`;
    case 'expired':
      return `${agentName}'s call expired.`;
    default:
      return `The call from ${agentName} ended.`;
  }
}

/** The push that closes the ring on every device. */
export function buildCallEndedPush(request: PushCallRequest, agentName: string): PushPayload {
  return {
    kind: 'call-cancel',
    title: 'Call ended',
    body: endedBody(request, agentName),
    tag: callTag(request.id),
    url: callUrl(request.id),
  };
}

export interface WebPushCallNotifierOptions {
  /** Injection point for tests; defaults to the real `sendPush`. */
  send?: (payload: PushPayload) => Promise<SendPushResult>;
  /** Resolve the agent's display name; falls back to one made from the id. */
  resolveAgentName?: (agentId: string) => Promise<string | undefined>;
  now?: () => number;
}

async function deliver(
  send: NonNullable<WebPushCallNotifierOptions['send']>,
  payload: PushPayload,
  phase: string,
): Promise<void> {
  try {
    const result = await send(payload);
    // `sendPush` reports per-device failures on the result instead of throwing,
    // so a ring that reaches no device would otherwise leave no trace.
    if (result.failed > 0) {
      const detail = result.failures.map((failure) => `${failure.host}: ${failure.message}`).join('; ');
      console.warn(
        `[push] Could not deliver the call ${phase} to ${result.failed} of ${result.attempted} subscriptions:`,
        detail,
      );
    }
  } catch (error) {
    // A bad VAPID configuration, an invalid payload or an unreadable
    // subscription store: the call goes on, the operator just does not get a push.
    const detail = error instanceof Error ? error.message : String(error);
    console.warn(`[push] Could not send the call ${phase}:`, detail);
  }
}

/**
 * The call-request store hooks for web push. Register the result with
 * `addCallRequestNotifier`.
 */
export function createWebPushCallNotifier(options: WebPushCallNotifierOptions = {}): CallRequestNotifier {
  const send = options.send ?? sendPush;
  const now = options.now ?? Date.now;
  const resolve = options.resolveAgentName ?? lookupAgentDisplayName;
  const nameFor = async (agentId: string): Promise<string> =>
    (await resolve(agentId).catch(() => undefined)) || agentDisplayName(agentId);

  // Sends for one call go out in the order they were queued. The store emits
  // the ring before the end, but two push-service round trips can finish out of
  // order: a cancel that overtook its ring would close nothing and leave the
  // ring on screen.
  const tails = new Map<string, Promise<void>>();
  const inOrder = (id: string, task: () => Promise<void>): Promise<void> => {
    const previous = tails.get(id) ?? Promise.resolve();
    const next = previous.then(task, task);
    tails.set(id, next);
    const done = () => {
      if (tails.get(id) === next) tails.delete(id);
    };
    void next.then(done, done);
    return next;
  };

  return {
    onIncomingCall(request) {
      // The store emits after committing `ringing`; a request that is already
      // over (or was answered while the name lookup ran) must not ring.
      if (request.state !== 'ringing') return Promise.resolve();
      return inOrder(request.id, async () => {
        const agentName = await nameFor(request.agentId);
        if (request.ringUntil <= now()) return;
        await deliver(send, buildIncomingCallPush(request, agentName), 'ring');
      });
    },
    onCallRequestEnded(request) {
      return inOrder(request.id, async () => {
        const agentName = await nameFor(request.agentId);
        await deliver(send, buildCallEndedPush(request, agentName), 'cancel');
      });
    },
  };
}

/** The shape of the call-request store's `addCallRequestNotifier`. */
export type AddCallRequestNotifier = (notifier: CallRequestNotifier) => () => void;

/**
 * Ring the operator's subscribed PWAs for an agent call and close the
 * notification when it ends. Returns the unregister function.
 *
 * Nothing is sent while no device is subscribed, and a misconfigured VAPID
 * environment is logged per send rather than thrown into the call lifecycle.
 */
export function registerWebPushCallNotifier(
  addNotifier: AddCallRequestNotifier,
  options: WebPushCallNotifierOptions = {},
): () => void {
  return addNotifier(createWebPushCallNotifier(options));
}
