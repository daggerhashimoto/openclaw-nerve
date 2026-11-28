/**
 * Server-side push sender.
 *
 * `sendPush(payload, options)` is the one entry point other server code calls
 * to notify the operator's devices. It fans out to every stored subscription
 * (or one, via `options.endpoint`), uses VAPID keys from {@link getVapidConfig},
 * prunes subscriptions the push service reports as gone (404/410) or that were
 * created under a different VAPID key, and never throws for delivery failures:
 * the result says what happened.
 * @module
 */

import { sendNotification, WebPushError } from 'web-push';
import { getVapidConfig } from './vapid.js';
import { getSubscriptionStore, type PushSubscriptionStore, type StoredSubscription } from './subscriptions.js';
import { buildPushMessage, type PushPayload, type PushSendOptions } from './payload.js';

/** Per-request ceiling; a ring that cannot reach the push service in this window is moot. */
const SEND_TIMEOUT_MS = 10_000;

export interface SendPushOptions extends PushSendOptions {
  /** Deliver to this subscription endpoint only (e.g. the Settings test button). */
  endpoint?: string;
}

export interface PushDeliveryFailure {
  /** Push service host, never the full endpoint (the path is a capability URL). */
  host: string;
  statusCode?: number;
  message: string;
}

export interface SendPushResult {
  /** Subscriptions a send was attempted for. */
  attempted: number;
  delivered: number;
  /** Subscriptions removed because the push service said they are gone. */
  pruned: number;
  /** Attempts that failed for a reason that does not remove the subscription. */
  failed: number;
  failures: PushDeliveryFailure[];
  /**
   * Set when the sends went out but the subscription store could not be
   * updated afterwards (disk full, permissions). The counts above are still
   * accurate; only pruning and the per-device delivery record were lost.
   */
  storeError?: string;
}

/** Injection points so tests can drive the sender without network or disk. */
export interface PushSenderDeps {
  store: PushSubscriptionStore;
  send: typeof sendNotification;
  vapid: () => ReturnType<typeof getVapidConfig>;
}

function hostOf(endpoint: string): string {
  try {
    return new URL(endpoint).host;
  } catch {
    return 'unknown';
  }
}

/** True when the push service says this subscription will never work again. */
export function isGoneStatus(statusCode: number | undefined): boolean {
  return statusCode === 404 || statusCode === 410;
}

export async function sendPushWith(
  deps: PushSenderDeps,
  payload: PushPayload,
  options: SendPushOptions = {},
): Promise<SendPushResult> {
  const { endpoint, ...sendOptions } = options;
  // Validate before touching the network so a bad payload fails loudly and early.
  const resolved = buildPushMessage(payload, sendOptions);
  const vapid = deps.vapid();

  const all = await deps.store.list();
  const result: SendPushResult = { attempted: 0, delivered: 0, pruned: 0, failed: 0, failures: [] };

  const doomed: string[] = [];
  const candidates: StoredSubscription[] = [];
  for (const subscription of all) {
    if (endpoint !== undefined && subscription.endpoint !== endpoint) continue;
    if (subscription.vapidPublicKey !== vapid.publicKey) {
      // Subscribed under another key: the push service will always refuse it.
      doomed.push(subscription.endpoint);
      continue;
    }
    candidates.push(subscription);
  }

  const outcomes = await Promise.all(
    candidates.map(async (subscription) => {
      try {
        await deps.send(
          {
            endpoint: subscription.endpoint,
            keys: subscription.keys,
            expirationTime: subscription.expirationTime,
          },
          resolved.body,
          {
            TTL: resolved.ttl,
            urgency: resolved.urgency,
            ...(resolved.topic ? { topic: resolved.topic } : {}),
            timeout: SEND_TIMEOUT_MS,
            vapidDetails: {
              subject: vapid.subject,
              publicKey: vapid.publicKey,
              privateKey: vapid.privateKey,
            },
          },
        );
        return { endpoint: subscription.endpoint, ok: true as const };
      } catch (err) {
        const statusCode = err instanceof WebPushError ? err.statusCode : undefined;
        const message = err instanceof Error ? err.message : String(err);
        return { endpoint: subscription.endpoint, ok: false as const, statusCode, message };
      }
    }),
  );

  const records: Array<{ endpoint: string; ok: boolean; error?: string }> = [];
  for (const outcome of outcomes) {
    result.attempted += 1;
    if (outcome.ok) {
      result.delivered += 1;
      records.push({ endpoint: outcome.endpoint, ok: true });
    } else if (isGoneStatus(outcome.statusCode)) {
      doomed.push(outcome.endpoint);
    } else {
      result.failed += 1;
      result.failures.push({
        host: hostOf(outcome.endpoint),
        statusCode: outcome.statusCode,
        message: outcome.message,
      });
      records.push({ endpoint: outcome.endpoint, ok: false, error: outcome.message });
    }
  }

  // The notifications are already out. A store failure after this point must
  // not reject the call (callers would treat the send as unattempted and may
  // retry it), so each bookkeeping step is reported on the result instead.
  if (doomed.length > 0) {
    try {
      result.pruned = await deps.store.removeMany(doomed);
    } catch (err) {
      noteStoreFailure(result, 'prune gone subscriptions', err);
    }
  }
  try {
    await deps.store.recordResults(records);
  } catch (err) {
    noteStoreFailure(result, 'record delivery results', err);
  }
  return result;
}

function noteStoreFailure(result: SendPushResult, step: string, err: unknown): void {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  const detail = err instanceof Error ? err.message : String(err);
  console.warn(`[push] Sent, but could not ${step}:`, detail);
  // The response is client-visible: name the step and error code, not paths.
  result.storeError ??= `Notifications were sent, but the subscription store could not be updated (${step}${code ? `, ${code}` : ''}).`;
}

/**
 * Send a push notification to the operator's subscribed devices.
 *
 * Resolves with a delivery summary; rejects only for an invalid payload
 * (`PushPayloadError`) or unusable VAPID configuration (`VapidConfigError`).
 */
export function sendPush(payload: PushPayload, options: SendPushOptions = {}): Promise<SendPushResult> {
  return sendPushWith(
    { store: getSubscriptionStore(), send: sendNotification, vapid: getVapidConfig },
    payload,
    options,
  );
}
