/**
 * Registered native devices (the Android and iOS apps), one per app
 * installation.
 *
 * Stored in `${NERVE_DATA_DIR:-~/.nerve}/native/devices.json` with mode 0600:
 * each record holds a push token and the device's payload key. Writes are
 * atomic (temp file + rename) and serialised.
 * @module
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export const MAX_NATIVE_DEVICES = 10;
const STORE_VERSION = 1;

export type NativePlatform = 'android' | 'ios';
export type NativeProviderName = 'fcm' | 'apns';
export type NativePushEnvironment = 'sandbox' | 'production';

export interface NativeDevice {
  /** Server id, `dev_<random>`. */
  id: string;
  /** The app's own install id; re-registering with it updates this record. */
  installationId: string;
  platform: NativePlatform;
  provider: NativeProviderName;
  token: string;
  /** APNs build environment; absent for Android/FCM. */
  environment?: NativePushEnvironment;
  /** Payload key, base64 (32 bytes). */
  key: string;
  name?: string;
  appVersion?: string;
  createdAt: number;
  updatedAt: number;
  lastDeliveredAt?: number;
  lastError?: string;
  lastErrorAt?: number;
}

/** What the API returns: no token, key or installation id. */
export interface PublicNativeDevice {
  id: string;
  platform: NativePlatform;
  provider: NativeProviderName;
  environment?: NativePushEnvironment;
  name?: string;
  appVersion?: string;
  createdAt: number;
  updatedAt: number;
  lastDeliveredAt?: number;
  lastError?: string;
  lastErrorAt?: number;
}

export interface RegisterDeviceInput {
  installationId: string;
  platform: NativePlatform;
  provider: NativeProviderName;
  token: string;
  environment?: NativePushEnvironment;
  key: string;
  name?: string;
  appVersion?: string;
}

export const DEVICE_ID_RE = /^dev_[A-Za-z0-9_-]{8,64}$/;

export function toPublicDevice(device: NativeDevice): PublicNativeDevice {
  return {
    id: device.id,
    platform: device.platform,
    provider: device.provider,
    ...(device.environment ? { environment: device.environment } : {}),
    ...(device.name ? { name: device.name } : {}),
    ...(device.appVersion ? { appVersion: device.appVersion } : {}),
    createdAt: device.createdAt,
    updatedAt: device.updatedAt,
    ...(device.lastDeliveredAt ? { lastDeliveredAt: device.lastDeliveredAt } : {}),
    ...(device.lastError ? { lastError: device.lastError, lastErrorAt: device.lastErrorAt } : {}),
  };
}

function isDevice(value: unknown): value is NativeDevice {
  const d = value as NativeDevice;
  return Boolean(d)
    && typeof d.id === 'string' && DEVICE_ID_RE.test(d.id)
    && typeof d.installationId === 'string' && d.installationId.length > 0
    && ((d.platform === 'android' && d.provider === 'fcm') || (d.platform === 'ios' && d.provider === 'apns'))
    && (d.environment === undefined || d.environment === 'sandbox' || d.environment === 'production')
    && typeof d.token === 'string' && d.token.length > 0
    && typeof d.key === 'string' && d.key.length > 0
    && typeof d.createdAt === 'number'
    && typeof d.updatedAt === 'number';
}

export class NativeDeviceStore {
  private readonly filePath: string | null;
  private readonly devices = new Map<string, NativeDevice>();
  private writeChain: Promise<void> = Promise.resolve();

  /** @param dataDir directory for `devices.json`; omit for a memory-only store. */
  constructor(dataDir?: string) {
    this.filePath = dataDir ? path.join(dataDir, 'devices.json') : null;
    this.load();
  }

  list(): NativeDevice[] {
    return [...this.devices.values()]
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((device) => ({ ...device }));
  }

  get(id: string): NativeDevice | null {
    const device = this.devices.get(id);
    return device ? { ...device } : null;
  }

  /** Register a new installation or refresh an existing one. */
  upsert(input: RegisterDeviceInput, now = Date.now()): { device: NativeDevice; created: boolean } {
    // A token belongs to one installation; a stale record holding it would get
    // every push twice (or for the wrong key).
    for (const [id, device] of this.devices) {
      if (device.token === input.token && device.installationId !== input.installationId) this.devices.delete(id);
    }

    const existing = [...this.devices.values()].find((device) => device.installationId === input.installationId);
    let device: NativeDevice;
    if (existing) {
      device = {
        ...existing,
        platform: input.platform,
        provider: input.provider,
        token: input.token,
        ...(input.environment ? { environment: input.environment } : {}),
        key: input.key,
        name: input.name ?? existing.name,
        appVersion: input.appVersion ?? existing.appVersion,
        updatedAt: now,
      };
      if (!input.environment) delete device.environment;
      // A fresh token clears the previous delivery error.
      if (existing.token !== input.token) {
        delete device.lastError;
        delete device.lastErrorAt;
      }
    } else {
      device = {
        id: `dev_${randomBytes(12).toString('base64url')}`,
        installationId: input.installationId,
        platform: input.platform,
        provider: input.provider,
        token: input.token,
        ...(input.environment ? { environment: input.environment } : {}),
        key: input.key,
        ...(input.name ? { name: input.name } : {}),
        ...(input.appVersion ? { appVersion: input.appVersion } : {}),
        createdAt: now,
        updatedAt: now,
      };
    }
    this.devices.set(device.id, device);
    this.evictOverflow(device.id);
    this.persist();
    return { device: { ...device }, created: !existing };
  }

  remove(id: string): boolean {
    const removed = this.devices.delete(id);
    if (removed) this.persist();
    return removed;
  }

  /**
   * Remove a device only while it still holds `token`. Delivery drops a device
   * when FCM rejects its token, but the app may have re-registered with a
   * fresh token while that send was in flight; the fresh registration stays.
   */
  removeIfToken(id: string, token: string): boolean {
    if (this.devices.get(id)?.token !== token) return false;
    return this.remove(id);
  }

  /**
   * Record a delivery outcome for the device list. With `sentToken`, the
   * outcome is dropped if the device has re-registered with another token
   * since the send started, so an old token's error can't land on a new one.
   */
  recordDelivery(
    id: string,
    outcome: { ok: true } | { ok: false; error: string },
    now = Date.now(),
    sentToken?: string,
  ): void {
    const device = this.devices.get(id);
    if (!device) return;
    if (sentToken !== undefined && device.token !== sentToken) return;
    if (outcome.ok) {
      device.lastDeliveredAt = now;
      delete device.lastError;
      delete device.lastErrorAt;
    } else {
      device.lastError = outcome.error.slice(0, 300);
      device.lastErrorAt = now;
    }
    this.persist();
  }

  /** Wait for pending writes (tests, shutdown). */
  flush(): Promise<void> {
    return this.writeChain;
  }

  private evictOverflow(keepId: string): void {
    if (this.devices.size <= MAX_NATIVE_DEVICES) return;
    const oldestFirst = [...this.devices.values()]
      .filter((device) => device.id !== keepId)
      .sort((a, b) => a.updatedAt - b.updatedAt);
    for (const device of oldestFirst) {
      if (this.devices.size <= MAX_NATIVE_DEVICES) break;
      this.devices.delete(device.id);
    }
  }

  private load(): void {
    if (!this.filePath) return;
    let parsed: { devices?: unknown } | null = null;
    try {
      parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as { devices?: unknown };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn('[native-push] Could not read registered devices; starting empty:', (err as Error).message);
      }
      return;
    }
    const entries = Array.isArray(parsed?.devices) ? parsed.devices : [];
    for (const entry of entries) {
      if (isDevice(entry)) this.devices.set(entry.id, { ...entry });
    }
  }

  private persist(): void {
    const filePath = this.filePath;
    if (!filePath) return;
    const body = JSON.stringify({ version: STORE_VERSION, devices: this.list() }, null, 2);
    this.writeChain = this.writeChain
      .then(async () => {
        await fs.promises.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
        const tmp = `${filePath}.${process.pid}.tmp`;
        await fs.promises.writeFile(tmp, body, { mode: 0o600 });
        await fs.promises.rename(tmp, filePath);
      })
      .catch((err) => {
        console.warn('[native-push] Could not save registered devices:', (err as Error).message);
      });
  }
}
