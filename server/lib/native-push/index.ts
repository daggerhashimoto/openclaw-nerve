/**
 * Native push for the Nerve Android app: a delivery channel next to web push.
 *
 * Off unless `NERVE_NATIVE_PUSH=fcm`. See docs/ANDROID-APP.md.
 *
 * To ring phones for agent calls, hand the call-request store's
 * `addCallRequestNotifier` to {@link registerNativeCallNotifier} where the
 * store's other notifiers are registered (`server/routes/calls.ts`):
 *
 * ```ts
 * import { registerNativeCallNotifier } from '../lib/native-push/index.js';
 * registerNativeCallNotifier(addCallRequestNotifier);
 * ```
 *
 * It does nothing while native push is off.
 * @module
 */

import { config } from '../config.js';
import { NativeDeviceStore } from './devices.js';
import { createNativeCallNotifier, NativePushDelivery, type NativeCallNotifier } from './delivery.js';
import { FcmSender } from './fcm.js';
import { resolveNativePushStatus, type NativePushStatus } from './settings.js';

export { createNativeCallNotifier, NativePushDelivery, type NativeCallNotifier } from './delivery.js';
export type { NativePushStatus } from './settings.js';

let status: NativePushStatus | null = null;
let store: NativeDeviceStore | null = null;
let delivery: NativePushDelivery | null | undefined;

/** Provider status from env, resolved once. Logs a misconfiguration once. */
export function getNativePushStatus(): NativePushStatus {
  if (!status) {
    status = resolveNativePushStatus(config.nativePush);
    if (!status.enabled && config.nativePush.provider && config.nativePush.provider !== 'off') {
      console.warn(`[native-push] ${status.reason}`);
    }
  }
  return status;
}

/** The device registry. Exists even when push is off, so devices can be listed and removed. */
export function getNativeDeviceStore(): NativeDeviceStore {
  if (!store) store = new NativeDeviceStore(config.nativePush.dataDir);
  return store;
}

/** The delivery channel, or null when native push is off or misconfigured. */
export function getNativePushDelivery(): NativePushDelivery | null {
  if (delivery !== undefined) return delivery;
  const current = getNativePushStatus();
  delivery = current.enabled
    ? new NativePushDelivery({
      store: getNativeDeviceStore(),
      provider: new FcmSender({ serviceAccount: current.fcm.serviceAccount }),
    })
    : null;
  return delivery;
}

/**
 * The shape of the call-request store's `addCallRequestNotifier`: register
 * hooks, get an unregister function back. Kept structural so this module
 * doesn't import the store.
 */
export type AddCallRequestNotifier = (notifier: NativeCallNotifier) => () => void;

/**
 * Ring registered phones when an agent call starts, and stop them when it
 * ends. Returns the unregister function, or null (and registers nothing)
 * while native push is off or misconfigured.
 */
export function registerNativeCallNotifier(
  addNotifier: AddCallRequestNotifier,
  nativeDelivery: NativePushDelivery | null = getNativePushDelivery(),
): (() => void) | null {
  if (!nativeDelivery) return null;
  return addNotifier(createNativeCallNotifier(nativeDelivery));
}

/** Test hook: forget the cached status, store and delivery. */
export function resetNativePush(): void {
  status = null;
  store = null;
  delivery = undefined;
}
