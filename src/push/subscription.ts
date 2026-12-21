/**
 * Client side of web push: support detection, subscribe / unsubscribe, key
 * rotation repair and the test notification.
 *
 * The notification permission is requested only inside {@link enablePush},
 * which the Settings switch calls from a click handler. Nothing here prompts
 * on load; {@link syncPushSubscription} only repairs a subscription the
 * operator already granted.
 */

import { isIosDevice, isStandaloneDisplay } from '@/pwa/install';
import { uint8ArrayToUrlBase64, urlBase64ToUint8Array } from './encoding';

export type PushUnsupportedReason =
  | 'dev-build'
  | 'insecure-context'
  | 'no-service-worker'
  | 'no-push-manager'
  | 'no-notifications';

export type PushSupport =
  | { kind: 'supported' }
  | { kind: 'ios-needs-install' }
  | { kind: 'unsupported'; reason: PushUnsupportedReason };

export interface PushEnvironment {
  isProd: boolean;
  isSecureContext: boolean;
  hasServiceWorker: boolean;
  hasPushManager: boolean;
  hasNotification: boolean;
  isIos: boolean;
  isStandalone: boolean;
}

/** Read the capabilities that decide whether push can work here. */
export function getPushEnvironment(): PushEnvironment {
  const win = typeof window === 'undefined' ? undefined : window;
  const nav = typeof navigator === 'undefined' ? undefined : navigator;
  return {
    isProd: import.meta.env.PROD,
    isSecureContext: win?.isSecureContext === true,
    hasServiceWorker: !!nav && 'serviceWorker' in nav,
    hasPushManager: !!win && 'PushManager' in win,
    hasNotification: !!win && 'Notification' in win,
    isIos: !!nav && isIosDevice(nav.userAgent, nav.maxTouchPoints ?? 0),
    isStandalone: !!win && isStandaloneDisplay(win),
  };
}

/**
 * Can this browser receive push, and if not, why. iOS only exposes push to a
 * web app that was added to the Home Screen, so a plain Safari tab is told to
 * install first rather than called unsupported.
 */
export function detectPushSupport(env: PushEnvironment = getPushEnvironment()): PushSupport {
  if (!env.isProd) return { kind: 'unsupported', reason: 'dev-build' };
  if (env.isIos && !env.isStandalone) return { kind: 'ios-needs-install' };
  if (!env.isSecureContext) return { kind: 'unsupported', reason: 'insecure-context' };
  if (!env.hasServiceWorker) return { kind: 'unsupported', reason: 'no-service-worker' };
  if (!env.hasPushManager) return { kind: 'unsupported', reason: 'no-push-manager' };
  if (!env.hasNotification) return { kind: 'unsupported', reason: 'no-notifications' };
  return { kind: 'supported' };
}

export type PushStatus =
  | 'unsupported'
  | 'ios-needs-install'
  | 'denied'
  | 'unconfigured'
  | 'disabled'
  | 'enabled';

export interface PushSnapshot {
  status: PushStatus;
  /** This device's endpoint when subscribed; used to target the test push. */
  endpoint?: string;
  reason?: PushUnsupportedReason;
}

const REGISTRATION_TIMEOUT_MS = 10_000;

async function getRegistration(): Promise<ServiceWorkerRegistration> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('The service worker is not ready yet.')), REGISTRATION_TIMEOUT_MS);
  });
  try {
    return await Promise.race([navigator.serviceWorker.ready, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

type PublicKeyResult =
  | { ok: true; publicKey: string }
  | { ok: false; reason: 'unconfigured' | 'unreachable' };

/** Fetch the server's VAPID public key. 503 means push is not configured. */
export async function fetchPushPublicKey(): Promise<PublicKeyResult> {
  try {
    const response = await fetch('/api/push/public-key', { credentials: 'same-origin' });
    if (response.status === 503) return { ok: false, reason: 'unconfigured' };
    if (!response.ok) return { ok: false, reason: 'unreachable' };
    const body = (await response.json()) as { publicKey?: string };
    return typeof body.publicKey === 'string'
      ? { ok: true, publicKey: body.publicKey }
      : { ok: false, reason: 'unreachable' };
  } catch {
    return { ok: false, reason: 'unreachable' };
  }
}

function subscriptionKey(subscription: PushSubscription): string | null {
  const key = subscription.options?.applicationServerKey;
  return key ? uint8ArrayToUrlBase64(key) : null;
}

/**
 * Register a subscription with the server, naming the key the browser really
 * subscribed with so the server can refuse a subscription made under a VAPID
 * key it has since rotated (409). `fallbackKey` is used only when the browser
 * does not expose the key on the subscription.
 */
async function registerWithServer(
  subscription: PushSubscription,
  fallbackKey: string,
  oldEndpoint?: string,
): Promise<{ ok: true } | { ok: false; status: number }> {
  const response = await fetch('/api/push/subscribe', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      subscription: subscription.toJSON(),
      applicationServerKey: subscriptionKey(subscription) ?? fallbackKey,
      ...(oldEndpoint ? { oldEndpoint } : {}),
    }),
  });
  return response.ok ? { ok: true } : { ok: false, status: response.status };
}

/** Longest the server may delay removing a subscription before we stop waiting for it. */
const SERVER_UNSUBSCRIBE_TIMEOUT_MS = 5000;

/** Tell the server to forget `endpoint`. Never rejects and never outlasts `timeoutMs`. */
async function removeFromServer(endpoint: string, timeoutMs: number): Promise<void> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve();
    }, timeoutMs);
  });
  const request = fetch('/api/push/unsubscribe', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint }),
    signal: controller.signal,
  }).then(
    () => undefined,
    () => undefined,
  );
  try {
    await Promise.race([request, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Drop a subscription in the browser and on the server. The two run side by
 * side, so a server that never answers cannot keep the browser subscribed; the
 * browser-side result decides success because it is what stops delivery.
 */
async function dropSubscription(subscription: PushSubscription, serverTimeoutMs: number): Promise<void> {
  const [, local] = await Promise.allSettled([
    removeFromServer(subscription.endpoint, serverTimeoutMs),
    subscription.unsubscribe(),
  ]);
  if (local.status === 'rejected') throw local.reason;
}

/**
 * Inspect this device and repair drift without ever prompting.
 *
 * - A subscription created under another VAPID key (rotation) is replaced.
 * - A subscription the server forgot (data dir wiped, pruned) is re-registered.
 */
export async function loadPushSnapshot(): Promise<PushSnapshot> {
  const support = detectPushSupport();
  if (support.kind === 'ios-needs-install') return { status: 'ios-needs-install' };
  if (support.kind === 'unsupported') return { status: 'unsupported', reason: support.reason };
  if (Notification.permission === 'denied') return { status: 'denied' };

  const key = await fetchPushPublicKey();
  if (!key.ok && key.reason === 'unconfigured') return { status: 'unconfigured' };

  let registration: ServiceWorkerRegistration;
  try {
    registration = await getRegistration();
  } catch {
    return { status: 'disabled' };
  }

  let subscription = await registration.pushManager.getSubscription();
  if (!subscription || Notification.permission !== 'granted') return { status: 'disabled' };

  // Offline or unreachable server: report local truth and repair next time.
  if (!key.ok) return { status: 'enabled', endpoint: subscription.endpoint };

  try {
    const existingKey = subscriptionKey(subscription);
    let oldEndpoint: string | undefined;
    if (existingKey !== null && existingKey !== key.publicKey) {
      oldEndpoint = subscription.endpoint;
      await subscription.unsubscribe();
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(key.publicKey),
      });
    }
    const registered = await registerWithServer(subscription, key.publicKey, oldEndpoint);
    if (!registered.ok) {
      if (registered.status === 409 && existingKey === null) {
        const previousEndpoint = subscription.endpoint;
        await subscription.unsubscribe();
        subscription = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(key.publicKey),
        });
        const retried = await registerWithServer(subscription, key.publicKey, previousEndpoint);
        if (!retried.ok) return { status: 'disabled' };
      } else {
        return { status: 'disabled' };
      }
    }
  } catch {
    // Repair is best effort, but a half-done repair may have removed the
    // subscription: report what the browser holds now, not the removed one.
    const current = await registration.pushManager.getSubscription().catch(() => null);
    return current ? { status: 'enabled', endpoint: current.endpoint } : { status: 'disabled' };
  }
  return { status: 'enabled', endpoint: subscription.endpoint };
}

/** Fire-and-forget repair run once per app start (see `PushSubscriptionSync`). */
export async function syncPushSubscription(): Promise<void> {
  try {
    await loadPushSnapshot();
  } catch {
    // Never surface background sync errors.
  }
}

export type EnablePushFailure =
  | 'unsupported'
  | 'denied'
  | 'dismissed'
  | 'unconfigured'
  | 'server'
  | 'subscribe-failed';

export type EnablePushResult =
  | { ok: true; endpoint: string }
  | { ok: false; reason: EnablePushFailure; message: string };

function failure(reason: EnablePushFailure, message: string): EnablePushResult {
  return { ok: false, reason, message };
}

/**
 * Turn notifications on for this device. Call from a click handler: the
 * permission prompt is the first thing that happens, while the user gesture is
 * still valid (Safari rejects it otherwise).
 */
export async function enablePush(): Promise<EnablePushResult> {
  const support = detectPushSupport();
  if (support.kind === 'ios-needs-install') {
    return failure('unsupported', 'Add Nerve to the Home Screen first, then open it from there.');
  }
  if (support.kind !== 'supported') {
    return failure('unsupported', 'This browser cannot receive push notifications.');
  }

  let permission = Notification.permission;
  if (permission === 'default') permission = await Notification.requestPermission();
  if (permission === 'denied') {
    return failure('denied', 'Notifications are blocked. Allow them for this site in your browser settings.');
  }
  if (permission !== 'granted') {
    return failure('dismissed', 'Notification permission was not granted.');
  }

  const key = await fetchPushPublicKey();
  if (!key.ok) {
    return key.reason === 'unconfigured'
      ? failure('unconfigured', 'Push is not configured on this server.')
      : failure('server', 'Could not reach the server. Try again.');
  }

  let registration: ServiceWorkerRegistration;
  try {
    registration = await getRegistration();
  } catch {
    return failure('subscribe-failed', 'The app worker is not ready yet. Reload and try again.');
  }

  let created = false;
  let subscription: PushSubscription | null = null;
  let oldEndpoint: string | undefined;
  let reusedKeyless = false;
  try {
    subscription = await registration.pushManager.getSubscription();
    const existingKey = subscription ? subscriptionKey(subscription) : null;
    if (subscription && existingKey !== null && existingKey !== key.publicKey) {
      oldEndpoint = subscription.endpoint;
      await subscription.unsubscribe();
      subscription = null;
    } else if (subscription && existingKey === null) {
      reusedKeyless = true;
    }
    if (!subscription) {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(key.publicKey),
      });
      created = true;
    }
  } catch {
    return failure('subscribe-failed', 'The browser could not subscribe to push notifications.');
  }

  try {
    let registered = await registerWithServer(subscription, key.publicKey, oldEndpoint);
    if (!registered.ok && registered.status === 409 && reusedKeyless) {
      const previousEndpoint = subscription.endpoint;
      await subscription.unsubscribe();
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(key.publicKey),
      });
      created = true;
      registered = await registerWithServer(subscription, key.publicKey, previousEndpoint);
    }
    if (!registered.ok) {
      if (created) await subscription.unsubscribe().catch(() => false);
      return failure('server', 'The server rejected this device. Try again.');
    }
  } catch {
    if (created) await subscription.unsubscribe().catch(() => false);
    return failure('server', 'Could not reach the server. Try again.');
  }

  return { ok: true, endpoint: subscription.endpoint };
}

/**
 * Turn notifications off for this device. The browser subscription is always
 * dropped, even if the server is unreachable or slow (it gets
 * {@link SERVER_UNSUBSCRIBE_TIMEOUT_MS}); the server prunes the orphaned
 * endpoint on its next 404/410.
 */
export async function disablePush(): Promise<void> {
  const registration = await getRegistration();
  const subscription = await registration.pushManager.getSubscription();
  if (!subscription) return;

  await dropSubscription(subscription, SERVER_UNSUBSCRIBE_TIMEOUT_MS);
}

export interface TestPushResult {
  ok: boolean;
  message: string;
}

/** Ask the server to push a test notice to this device. */
export async function sendTestPush(endpoint: string): Promise<TestPushResult> {
  try {
    const response = await fetch('/api/push/test', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint }),
    });
    const body = (await response.json().catch(() => null)) as
      | { ok?: boolean; error?: string; delivered?: number; pruned?: number }
      | null;
    if (response.ok && body?.ok) return { ok: true, message: 'Test notification sent.' };
    if (response.ok && body?.pruned) {
      return { ok: false, message: 'The push service no longer knows this device. Turn notifications off and on again.' };
    }
    return { ok: false, message: body?.error ?? 'The push service did not accept the test notification.' };
  } catch {
    return { ok: false, message: 'Could not reach the server.' };
  }
}

const ANDROID_SIGN_OUT_DONE_EVENT = 'nerve-android:sign-out-done';

interface AndroidSignOutBridge {
  postMessage(message: string): void;
}

function getAndroidBridge(): AndroidSignOutBridge | null {
  if (typeof window === 'undefined') return null;
  const bridge = (window as unknown as { NerveAndroid?: Partial<AndroidSignOutBridge> }).NerveAndroid;
  return bridge && typeof bridge.postMessage === 'function' ? (bridge as AndroidSignOutBridge) : null;
}

async function releaseAndroidNativePush(timeoutMs: number): Promise<void> {
  const bridge = getAndroidBridge();
  if (!bridge) return;
  const waitMs = Math.max(0, Math.min(timeoutMs, 2000));
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      window.removeEventListener(ANDROID_SIGN_OUT_DONE_EVENT, finish);
      resolve();
    };
    const timer = setTimeout(finish, waitMs);
    window.addEventListener(ANDROID_SIGN_OUT_DONE_EVENT, finish, { once: true });
    try {
      bridge.postMessage(JSON.stringify({ type: 'sign-out' }));
    } catch {
      finish();
    }
  });
}

/**
 * Sign-out step: unsubscribe this device so a handed-over phone stops getting
 * the previous operator's calls. Runs BEFORE the session cookie is cleared
 * because the unsubscribe route is authenticated. Also notifies the Android
 * companion app bridge so native FCM registration is cleared before logout.
 */
export async function releasePushForSignOut(timeoutMs = 3000): Promise<void> {
  const androidTask = releaseAndroidNativePush(timeoutMs).catch(() => undefined);

  if (detectPushSupport().kind !== 'supported') {
    await androidTask;
    return;
  }

  const webPushTask = (async () => {
    const registration = await navigator.serviceWorker.getRegistration('/');
    const subscription = await registration?.pushManager.getSubscription();
    if (!subscription) return;
    await dropSubscription(subscription, timeoutMs);
  })().catch(() => undefined);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    await Promise.race([Promise.all([androidTask, webPushTask]), expired]);
  } finally {
    clearTimeout(timer);
  }
}
