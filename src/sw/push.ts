/// <reference lib="webworker" />
/**
 * Web push handlers for the Nerve service worker.
 *
 * `registerPushHandlers()` is called from the worker entry next to
 * `registerCachingRoutes()`; it only adds `push`, `notificationclick` and
 * `pushsubscriptionchange` listeners and never touches routes, precache or
 * the update policy (docs/PWA.md).
 *
 * Contract (see `src/push/contract.ts` and docs/PWA.md "Web push"):
 * - Every push shows a notification. Browsers require it (`userVisibleOnly`),
 *   and WebKit revokes a subscription that receives silent pushes.
 * - `kind: 'call'` rings: `requireInteraction`, vibration, Answer / Decline.
 * - `kind: 'call-cancel'` closes the notification with the same `tag`. It shows
 *   a silent notification with that tag first, which replaces the ring and
 *   satisfies the browser, then closes it, so nothing is left on screen.
 * - A click focuses an open Nerve window and posts a `nerve:push-action`
 *   message to it, or opens `/?call=<id>&action=answer|decline`.
 */

import {
  CALL_ACTION_ANSWER,
  CALL_ACTION_DECLINE,
  CALL_ACTION_QUERY_PARAM,
  CALL_QUERY_PARAM,
  PUSH_ACTION_MESSAGE_TYPE,
  PUSH_KINDS,
  type PushActionMessage,
  type PushKind,
  type PushMessage,
} from '../push/contract';
import { uint8ArrayToUrlBase64, urlBase64ToUint8Array } from '../push/encoding';

export const NOTIFICATION_ICON = '/icons/icon-192.png';
/** Long enough to be noticed in a pocket, short enough to stay polite. */
export const CALL_VIBRATION_PATTERN: readonly number[] = [400, 200, 400, 200, 400, 200, 400];

const FALLBACK_MESSAGE: PushMessage = {
  v: 1,
  kind: 'notice',
  title: 'Nerve',
  body: 'You have a new notification.',
  tag: 'nerve',
  url: '/',
};

/** Notification fields TypeScript's worker lib does not declare yet. */
interface RichNotificationOptions extends NotificationOptions {
  actions?: Array<{ action: string; title: string }>;
  vibrate?: number[];
  renotify?: boolean;
  timestamp?: number;
}

/** The slice of the message stored on the notification for the click handler. */
interface StoredNotificationData {
  kind: PushKind;
  tag: string;
  url: string;
  data?: Record<string, unknown>;
}

function isPushKind(value: unknown): value is PushKind {
  return typeof value === 'string' && (PUSH_KINDS as readonly string[]).includes(value);
}

function asString(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

/**
 * Parse a push body. Anything unreadable (no payload, plain text, bad JSON)
 * still yields a notification, because a push that shows nothing is a policy
 * violation in every browser.
 */
export function parsePushMessage(
  data: Pick<PushMessageData, 'json' | 'text'> | null | undefined,
): PushMessage {
  if (!data) return FALLBACK_MESSAGE;

  let raw: unknown;
  try {
    raw = data.json();
  } catch {
    try {
      const text = data.text();
      return text ? { ...FALLBACK_MESSAGE, body: text } : FALLBACK_MESSAGE;
    } catch {
      return FALLBACK_MESSAGE;
    }
  }

  const record = raw as Partial<PushMessage> | null;
  if (!record || typeof record !== 'object' || typeof record.title !== 'string') {
    return FALLBACK_MESSAGE;
  }

  const message: PushMessage = {
    v: typeof record.v === 'number' ? record.v : 1,
    kind: isPushKind(record.kind) ? record.kind : 'notice',
    title: record.title,
    body: asString(record.body, ''),
    tag: asString(record.tag, FALLBACK_MESSAGE.tag),
    url: asString(record.url, '/'),
  };
  if (record.data && typeof record.data === 'object' && !Array.isArray(record.data)) {
    message.data = record.data;
  }
  if (Array.isArray(record.actions)) {
    message.actions = record.actions
      .filter((a) => a && typeof a.action === 'string' && typeof a.title === 'string')
      .slice(0, 2);
  }
  if (typeof record.sentAt === 'number') message.sentAt = record.sentAt;
  return message;
}

function callIdOf(message: Pick<PushMessage, 'data'>): string | undefined {
  const callId = message.data?.callId;
  return typeof callId === 'string' && callId ? callId : undefined;
}

/** Notification title and options for a `call` or `notice` message. */
export function buildNotification(message: PushMessage): {
  title: string;
  options: RichNotificationOptions;
} {
  const stored: StoredNotificationData = {
    kind: message.kind,
    tag: message.tag,
    url: message.url,
    ...(message.data ? { data: message.data } : {}),
  };

  const options: RichNotificationOptions = {
    body: message.body,
    tag: message.tag,
    icon: NOTIFICATION_ICON,
    data: stored,
    ...(message.sentAt ? { timestamp: message.sentAt } : {}),
  };
  if (message.actions?.length) options.actions = message.actions;

  if (message.kind === 'call') {
    options.requireInteraction = true;
    options.vibrate = [...CALL_VIBRATION_PATTERN];
    options.renotify = true;
    options.actions = [
      { action: CALL_ACTION_ANSWER, title: 'Answer' },
      { action: CALL_ACTION_DECLINE, title: 'Decline' },
    ];
  }

  return { title: message.title, options };
}

/**
 * Where a click should go. Always same-origin: a payload `url` that resolves
 * elsewhere falls back to `/`. For calls, the call id and the chosen action
 * ride along as `?call=<id>&action=answer|decline`; a plain click on the
 * notification body carries the id only.
 */
export function resolveClickUrl(
  stored: Pick<StoredNotificationData, 'kind' | 'url' | 'data'>,
  action: string,
  origin: string,
): string {
  let target: URL;
  try {
    target = new URL(stored.url, origin);
  } catch {
    target = new URL('/', origin);
  }
  if (target.origin !== origin) target = new URL('/', origin);

  if (stored.kind === 'call') {
    const callId = callIdOf(stored);
    if (callId) {
      target.searchParams.set(CALL_QUERY_PARAM, callId);
      if (action === CALL_ACTION_ANSWER || action === CALL_ACTION_DECLINE) {
        target.searchParams.set(CALL_ACTION_QUERY_PARAM, action);
      } else {
        target.searchParams.delete(CALL_ACTION_QUERY_PARAM);
      }
    }
  }
  return target.toString();
}

/** Prefer the focused window, then a visible one, then any Nerve window. */
export function pickClient<T extends Pick<WindowClient, 'url' | 'focused' | 'visibilityState'>>(
  clients: readonly T[],
  origin: string,
): T | undefined {
  const sameOrigin = clients.filter((client) => {
    try {
      return new URL(client.url).origin === origin;
    } catch {
      return false;
    }
  });
  return (
    sameOrigin.find((client) => client.focused) ??
    sameOrigin.find((client) => client.visibilityState === 'visible') ??
    sameOrigin[0]
  );
}

function readStored(data: unknown): StoredNotificationData {
  const record = data as Partial<StoredNotificationData> | null;
  return {
    kind: isPushKind(record?.kind) ? record.kind : 'notice',
    tag: asString(record?.tag, FALLBACK_MESSAGE.tag),
    url: asString(record?.url, '/'),
    ...(record?.data && typeof record.data === 'object' ? { data: record.data } : {}),
  };
}

/**
 * Serialize notification work per tag. Push events run independently, and a
 * cancel that reads the tag's notifications before its ring's
 * `showNotification` has committed would close nothing and leave the ring on
 * screen. Every push for one tag goes through this chain, so a cancel always
 * runs after any pending ring commit. Different tags stay independent.
 */
function createNotificationQueue(): (tag: string, task: () => Promise<void>) => Promise<void> {
  const tails = new Map<string, Promise<void>>();
  return (tag, task) => {
    const previous = tails.get(tag) ?? Promise.resolve();
    const next = previous.then(task, task);
    tails.set(tag, next);
    const done = () => {
      if (tails.get(tag) === next) tails.delete(tag);
    };
    void next.then(done, done);
    return next;
  };
}

async function showMessage(scope: ServiceWorkerGlobalScope, message: PushMessage): Promise<void> {
  if (message.kind === 'call-cancel') {
    // Replace the ring (same tag) with a silent notification so the push
    // counts as shown, then close everything under that tag.
    await scope.registration.showNotification(message.title, {
      body: message.body,
      tag: message.tag,
      icon: NOTIFICATION_ICON,
      silent: true,
      requireInteraction: false,
    } satisfies RichNotificationOptions);
    const open = await scope.registration.getNotifications({ tag: message.tag });
    for (const notification of open) notification.close();
    return;
  }

  const { title, options } = buildNotification(message);
  await scope.registration.showNotification(title, options);
}

async function handleClick(
  scope: ServiceWorkerGlobalScope,
  stored: StoredNotificationData,
  action: string,
): Promise<void> {
  const origin = scope.location.origin;
  const url = resolveClickUrl(stored, action, origin);
  const callId = callIdOf(stored);

  const windows = await scope.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const target = pickClient(windows as WindowClient[], origin);

  if (!target) {
    await scope.clients.openWindow(url);
    return;
  }

  const message: PushActionMessage = {
    type: PUSH_ACTION_MESSAGE_TYPE,
    action: action || 'default',
    kind: stored.kind,
    tag: stored.tag,
    url,
    ...(callId ? { callId } : {}),
    ...(stored.data ? { data: stored.data } : {}),
  };
  target.postMessage(message);
  try {
    await target.focus();
  } catch {
    // Focus can be refused (e.g. the window is closing); the message is already delivered.
  }
}

async function fetchPublicKey(): Promise<string | null> {
  try {
    const response = await fetch('/api/push/public-key', { credentials: 'same-origin' });
    if (!response.ok) return null;
    const body = (await response.json()) as { publicKey?: string };
    return typeof body.publicKey === 'string' ? body.publicKey : null;
  } catch {
    return null;
  }
}

/**
 * The browser rotated or dropped the subscription. Re-subscribe with the
 * server's current key and tell the server, replacing the old endpoint.
 * Failures are swallowed: the app re-syncs the subscription the next time it
 * opens (see `syncPushSubscription`).
 */
async function handleSubscriptionChange(
  scope: ServiceWorkerGlobalScope,
  event: PushSubscriptionChangeEvent,
): Promise<void> {
  try {
    const previous = event.oldSubscription ?? null;
    let subscription: PushSubscription | null = event.newSubscription ?? null;

    if (!subscription) {
      const publicKey = await fetchPublicKey();
      const key =
        publicKey !== null
          ? urlBase64ToUint8Array(publicKey)
          : previous?.options.applicationServerKey;
      if (!key) return;
      subscription = await scope.registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: key,
      });
    }

    // Name the key the browser used so the server can refuse a stale one.
    const usedKey = subscription.options?.applicationServerKey;
    const response = await fetch('/api/push/subscribe', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subscription: subscription.toJSON(),
        ...(usedKey ? { applicationServerKey: uint8ArrayToUrlBase64(usedKey) } : {}),
        ...(previous?.endpoint ? { oldEndpoint: previous.endpoint } : {}),
      }),
    });

    if (response.status === 409) {
      const publicKey = await fetchPublicKey();
      if (!publicKey) return;
      const staleEndpoint = previous?.endpoint ?? subscription.endpoint;
      if (typeof subscription.unsubscribe === 'function') {
        await subscription.unsubscribe().catch(() => false);
      }
      const rotated = await scope.registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey),
      });
      const rotatedKey = rotated.options?.applicationServerKey;
      await fetch('/api/push/subscribe', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          subscription: rotated.toJSON(),
          applicationServerKey: rotatedKey ? uint8ArrayToUrlBase64(rotatedKey) : publicKey,
          ...(staleEndpoint ? { oldEndpoint: staleEndpoint } : {}),
        }),
      });
    }
  } catch {
    // Offline, signed out, or the push service refused; the app re-syncs later.
  }
}

/** Register the push listeners on the worker scope. Called once by the entry. */
export function registerPushHandlers(
  scope: ServiceWorkerGlobalScope = self as unknown as ServiceWorkerGlobalScope,
): void {
  const enqueueNotification = createNotificationQueue();

  scope.addEventListener('push', (event) => {
    const message = parsePushMessage(event.data);
    // Both the ring and its cancel share a tag, so the cancel cannot read the
    // notification list until the ring's showNotification has committed.
    event.waitUntil(enqueueNotification(message.tag, () => showMessage(scope, message)));
  });

  scope.addEventListener('notificationclick', (event) => {
    event.notification.close();
    event.waitUntil(handleClick(scope, readStored(event.notification.data), event.action));
  });

  scope.addEventListener('pushsubscriptionchange', (event) => {
    event.waitUntil(handleSubscriptionChange(scope, event));
  });
}
