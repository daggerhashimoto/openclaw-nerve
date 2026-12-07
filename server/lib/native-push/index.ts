/**
 * Native push for the Nerve apps: a delivery channel next to web push.
 *
 * Off unless `NERVE_NATIVE_PUSH` names a provider: `fcm` (Android), `apns`
 * (iOS), or `fcm,apns`. See docs/ANDROID-APP.md and docs/IOS-APP.md.
 *
 * Agent calls ring phones through {@link registerNativeCallNotifier}, which
 * `server/routes/calls.ts` calls with the call-request store's
 * `addCallRequestNotifier`, next to the store's other notifiers. It does
 * nothing while native push is off. The server entry point calls
 * {@link checkNativePushAtBoot} so a misconfiguration shows in the startup log.
 * @module
 */

import { lookupAgentDisplayName } from '../agent-names.js';
import { config } from '../config.js';
import { ApnsSender } from './apns.js';
import { NativeDeviceStore } from './devices.js';
import { createNativeCallNotifier, NativePushDelivery, type NativeCallNotifier } from './delivery.js';
import { FcmSender } from './fcm.js';
import { resolveNativePushStatus, type NativePushProviderName, type NativePushStatus } from './settings.js';

export { createNativeCallNotifier, NativePushDelivery, type NativeCallNotifier } from './delivery.js';
export type { NativePushStatus } from './settings.js';

let status: NativePushStatus | null = null;
let store: NativeDeviceStore | null = null;
let deliveries: Map<NativePushProviderName, NativePushDelivery> | null = null;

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

/**
 * Resolve the status at startup when `NERVE_NATIVE_PUSH` is set, so a broken
 * setup is logged when Nerve starts rather than at the first call. Returns
 * null (and reads nothing) while the variable is unset.
 */
export function checkNativePushAtBoot(): NativePushStatus | null {
  if (!config.nativePush.provider) return null;
  const current = getNativePushStatus();
  if (current.enabled) {
    const names = current.providers.map((provider) => (provider === 'fcm' ? 'FCM (Android)' : 'APNs (iOS)'));
    console.log(`[native-push] ${names.join(' and ')} ${names.length > 1 ? 'are' : 'is'} on: agent calls ring registered phones.`);
  }
  return current;
}

/** The device registry. Exists even when push is off, so devices can be listed and removed. */
export function getNativeDeviceStore(): NativeDeviceStore {
  if (!store) store = new NativeDeviceStore(config.nativePush.dataDir);
  return store;
}

function buildDeliveries(current: Extract<NativePushStatus, { enabled: true }>): Map<NativePushProviderName, NativePushDelivery> {
  const map = new Map<NativePushProviderName, NativePushDelivery>();
  const deviceStore = getNativeDeviceStore();
  if (current.fcm) {
    map.set('fcm', new NativePushDelivery({
      store: deviceStore,
      provider: new FcmSender({ serviceAccount: current.fcm.serviceAccount }),
      deviceFilter: (device) => device.provider === 'fcm',
    }));
  }
  if (current.apns) {
    map.set('apns', new NativePushDelivery({
      store: deviceStore,
      provider: new ApnsSender({ settings: current.apns }),
      deviceFilter: (device) => device.provider === 'apns',
      // A VoIP push must report a CallKit call before it returns. Call-ended
      // would have nothing to report when the phone already timed the call
      // out locally, so iOS ends a ringing call at `ringUntil` instead.
      messageFilter: (message) => message.type !== 'call-ended',
    }));
  }
  return map;
}

/** The delivery channels, at most one per provider. Empty while native push is off. */
export function getNativePushDeliveries(): NativePushDelivery[] {
  if (deliveries === null) {
    const current = getNativePushStatus();
    deliveries = current.enabled ? buildDeliveries(current) : new Map();
  }
  return [...deliveries.values()];
}

/** The delivery channel for one provider, or null when that provider is off. */
export function getNativePushDeliveryFor(provider: NativePushProviderName): NativePushDelivery | null {
  getNativePushDeliveries();
  return deliveries?.get(provider) ?? null;
}

/** The FCM delivery channel, or null when Android push is off. */
export function getNativePushDelivery(): NativePushDelivery | null {
  return getNativePushDeliveryFor('fcm');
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
  nativeDelivery: NativePushDelivery | NativePushDelivery[] | null = getNativePushDeliveries(),
): (() => void) | null {
  const channels = Array.isArray(nativeDelivery) ? nativeDelivery : nativeDelivery ? [nativeDelivery] : [];
  if (channels.length === 0) return null;
  const notifiers = channels.map((channel) =>
    createNativeCallNotifier(channel, { resolveAgentName: lookupAgentDisplayName }),
  );
  return addNotifier({
    async onIncomingCall(request) {
      await Promise.all(notifiers.map((notifier) => notifier.onIncomingCall(request)));
    },
    async onCallRequestEnded(request) {
      await Promise.all(notifiers.map((notifier) => notifier.onCallRequestEnded(request)));
    },
  });
}

/** Test hook: forget the cached status, store and deliveries. */
export function resetNativePush(): void {
  status = null;
  store = null;
  deliveries = null;
}
