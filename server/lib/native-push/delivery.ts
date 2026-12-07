/**
 * Native push delivery: seal a message per device, send it through the
 * provider, drop devices whose token is dead, and record outcomes.
 *
 * {@link createNativeCallNotifier} adapts this to the call-request store's
 * notifier hooks (`onIncomingCall`, `onCallRequestEnded`).
 * @module
 */

import { decodePayloadKey, sealPayload } from './crypto.js';
import type { NativePushProvider, PushSendResult } from './fcm.js';
import type { NativeDevice, NativeDeviceStore } from './devices.js';
import {
  agentDisplayName,
  buildCallEndedMessage,
  buildIncomingCallMessage,
  deliveryFor,
  NATIVE_MESSAGE_VERSION,
  type NativeCallRequest,
  type NativeMessage,
} from './payload.js';

export interface DeviceSendOutcome {
  deviceId: string;
  ok: boolean;
  removed: boolean;
  error?: string;
}

export interface SendSummary {
  attempted: number;
  delivered: number;
  failed: number;
  removed: number;
  results: DeviceSendOutcome[];
}

/** The FCM `data` map for a sealed message. Values must be strings. */
export function sealedData(device: Pick<NativeDevice, 'id' | 'key'>, message: NativeMessage): Record<string, string> {
  const key = decodePayloadKey(device.key);
  if (!key) throw new Error('Device payload key is invalid');
  const sealed = sealPayload(key, device.id, JSON.stringify(message));
  return { nerve: String(NATIVE_MESSAGE_VERSION), d: device.id, n: sealed.n, c: sealed.c };
}

export interface NativePushDeliveryOptions {
  store: NativeDeviceStore;
  provider: NativePushProvider;
  now?: () => number;
  /** Which devices this delivery serves (one delivery runs per provider). */
  deviceFilter?: (device: NativeDevice) => boolean;
  /** Which messages this provider accepts. APNs skips `call-ended`. */
  messageFilter?: (message: NativeMessage) => boolean;
}

export class NativePushDelivery {
  readonly store: NativeDeviceStore;
  private readonly provider: NativePushProvider;
  private readonly now: () => number;
  private readonly deviceFilter: (device: NativeDevice) => boolean;
  private readonly messageFilter: (message: NativeMessage) => boolean;

  constructor(options: NativePushDeliveryOptions) {
    this.store = options.store;
    this.provider = options.provider;
    this.now = options.now ?? Date.now;
    this.deviceFilter = options.deviceFilter ?? (() => true);
    this.messageFilter = options.messageFilter ?? (() => true);
  }

  async sendToDevice(device: NativeDevice, message: NativeMessage): Promise<DeviceSendOutcome> {
    const { ttlSeconds, collapseKey } = deliveryFor(message, this.now());
    let result: PushSendResult;
    try {
      result = await this.provider.send(device.token, sealedData(device, message), {
        ttlSeconds,
        collapseKey,
        priority: 'high',
        ...(device.environment ? { environment: device.environment } : {}),
      });
    } catch (err) {
      result = { ok: false, tokenInvalid: false, error: `Send failed: ${(err as Error).message}` };
    }
    return this.finish(device, result);
  }

  /**
   * Apply a send result to the record. `device` is the snapshot the send used;
   * the app may have re-registered with a new token meanwhile, so the record
   * changes only while it still holds the token that was sent to.
   */
  private finish(device: NativeDevice, result: PushSendResult): DeviceSendOutcome {
    if (result.ok) {
      this.store.recordDelivery(device.id, { ok: true }, this.now(), device.token);
      return { deviceId: device.id, ok: true, removed: false };
    }
    if (result.tokenInvalid) {
      const removed = this.store.removeIfToken(device.id, device.token);
      if (removed) {
        console.warn(`[native-push] Removed device ${device.id} (${device.name ?? 'unnamed'}): ${result.error}`);
      } else {
        console.warn(`[native-push] Delivery to ${device.id} failed with a token it no longer uses: ${result.error}`);
      }
      return { deviceId: device.id, ok: false, removed, error: result.error };
    }
    this.store.recordDelivery(device.id, { ok: false, error: result.error }, this.now(), device.token);
    console.warn(`[native-push] Delivery to ${device.id} failed: ${result.error}`);
    return { deviceId: device.id, ok: false, removed: false, error: result.error };
  }

  async sendToAll(message: NativeMessage): Promise<SendSummary> {
    const empty = { attempted: 0, delivered: 0, failed: 0, removed: 0, results: [] as DeviceSendOutcome[] };
    if (!this.messageFilter(message)) return empty;
    const devices = this.store.list().filter((device) => this.deviceFilter(device));
    const results = await Promise.all(devices.map((device) => this.sendToDevice(device, message)));
    return {
      attempted: devices.length,
      delivered: results.filter((result) => result.ok).length,
      failed: results.filter((result) => !result.ok).length,
      removed: results.filter((result) => result.removed).length,
      results,
    };
  }
}

/** Notifier hooks with the call-request store's `CallRequestNotifier` shape. */
export interface NativeCallNotifier {
  onIncomingCall(request: NativeCallRequest): Promise<void>;
  onCallRequestEnded(request: NativeCallRequest): Promise<void>;
}

/**
 * Ring registered phones when a call request starts ringing, and stop them
 * when it ends. Register with `addCallRequestNotifier(...)`.
 */
export function createNativeCallNotifier(
  delivery: NativePushDelivery,
  options: {
    now?: () => number;
    /** The agent's display name (`main` → `Kim`); undefined falls back to one made from the id. */
    resolveAgentName?: (agentId: string) => Promise<string | undefined>;
  } = {},
): NativeCallNotifier {
  const now = options.now ?? Date.now;
  const nameFor = async (agentId: string) => (await options.resolveAgentName?.(agentId).catch(() => undefined)) ?? agentDisplayName(agentId);
  return {
    async onIncomingCall(request) {
      // A request that has already stopped ringing must not ring a phone.
      if (request.state !== 'ringing' || request.ringUntil <= now()) return;
      const agentName = await nameFor(request.agentId);
      await delivery.sendToAll(buildIncomingCallMessage(request, now(), agentName));
    },
    async onCallRequestEnded(request) {
      const agentName = await nameFor(request.agentId);
      await delivery.sendToAll(buildCallEndedMessage(request, now(), agentName));
    },
  };
}
