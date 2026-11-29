/** Tests for the native device registry. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MAX_NATIVE_DEVICES, NativeDeviceStore, toPublicDevice, type RegisterDeviceInput } from './devices.js';

function input(overrides: Partial<RegisterDeviceInput> = {}): RegisterDeviceInput {
  return {
    installationId: 'install-0001',
    platform: 'android',
    provider: 'fcm',
    token: 'fcm-token-aaaaaaaaaaaaaaaa',
    key: Buffer.alloc(32, 1).toString('base64'),
    name: 'Pixel 9',
    appVersion: '0.1.0',
    ...overrides,
  };
}

describe('NativeDeviceStore', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nerve-native-devices-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('registers a device and refreshes it by installation id', () => {
    const store = new NativeDeviceStore();
    const first = store.upsert(input(), 1000);
    expect(first.created).toBe(true);
    expect(first.device.id).toMatch(/^dev_/);

    const second = store.upsert(input({ token: 'fcm-token-bbbbbbbbbbbbbbbb', appVersion: '0.2.0' }), 2000);
    expect(second.created).toBe(false);
    expect(second.device.id).toBe(first.device.id);
    expect(second.device.token).toBe('fcm-token-bbbbbbbbbbbbbbbb');
    expect(second.device.appVersion).toBe('0.2.0');
    expect(second.device.createdAt).toBe(1000);
    expect(second.device.updatedAt).toBe(2000);
    expect(store.list()).toHaveLength(1);
  });

  it('drops another installation holding the same token', () => {
    const store = new NativeDeviceStore();
    store.upsert(input({ installationId: 'install-old1' }), 1000);
    store.upsert(input({ installationId: 'install-new1' }), 2000);
    expect(store.list().map((device) => device.installationId)).toEqual(['install-new1']);
  });

  it('clears the last error when the token changes', () => {
    const store = new NativeDeviceStore();
    const { device } = store.upsert(input(), 1000);
    store.recordDelivery(device.id, { ok: false, error: 'FCM 503 UNAVAILABLE' }, 1500);
    expect(store.get(device.id)?.lastError).toBe('FCM 503 UNAVAILABLE');

    store.upsert(input({ token: 'fcm-token-cccccccccccccccc' }), 2000);
    expect(store.get(device.id)?.lastError).toBeUndefined();

    store.recordDelivery(device.id, { ok: true }, 3000);
    expect(store.get(device.id)?.lastDeliveredAt).toBe(3000);
  });

  it('keeps at most the newest devices', () => {
    const store = new NativeDeviceStore();
    for (let i = 0; i < MAX_NATIVE_DEVICES + 2; i += 1) {
      store.upsert(input({ installationId: `install-${String(i).padStart(4, '0')}`, token: `fcm-token-${i}-aaaaaaaaaaaa` }), 1000 + i);
    }
    const ids = store.list().map((device) => device.installationId);
    expect(ids).toHaveLength(MAX_NATIVE_DEVICES);
    expect(ids).not.toContain('install-0000');
    expect(ids).not.toContain('install-0001');
    expect(ids).toContain(`install-${String(MAX_NATIVE_DEVICES + 1).padStart(4, '0')}`);
  });

  it('removes a device by token only while it still holds that token', () => {
    const store = new NativeDeviceStore();
    const { device } = store.upsert(input({ token: 'fcm-token-old-aaaaaaaaaaaa' }), 1000);
    // The app re-registers with a fresh token before a dead-token cleanup for the old one lands.
    store.upsert(input({ token: 'fcm-token-new-bbbbbbbbbbbb' }), 2000);

    expect(store.removeIfToken(device.id, 'fcm-token-old-aaaaaaaaaaaa')).toBe(false);
    expect(store.get(device.id)?.token).toBe('fcm-token-new-bbbbbbbbbbbb');

    expect(store.removeIfToken(device.id, 'fcm-token-new-bbbbbbbbbbbb')).toBe(true);
    expect(store.get(device.id)).toBeNull();
    expect(store.removeIfToken(device.id, 'fcm-token-new-bbbbbbbbbbbb')).toBe(false);
  });

  it('drops a delivery outcome recorded for a token the device no longer uses', () => {
    const store = new NativeDeviceStore();
    const { device } = store.upsert(input({ token: 'fcm-token-old-aaaaaaaaaaaa' }), 1000);
    store.upsert(input({ token: 'fcm-token-new-bbbbbbbbbbbb' }), 2000);

    store.recordDelivery(device.id, { ok: false, error: 'FCM 503 UNAVAILABLE' }, 2500, 'fcm-token-old-aaaaaaaaaaaa');
    store.recordDelivery(device.id, { ok: true }, 2600, 'fcm-token-old-aaaaaaaaaaaa');
    expect(store.get(device.id)?.lastError).toBeUndefined();
    expect(store.get(device.id)?.lastDeliveredAt).toBeUndefined();

    store.recordDelivery(device.id, { ok: true }, 3000, 'fcm-token-new-bbbbbbbbbbbb');
    expect(store.get(device.id)?.lastDeliveredAt).toBe(3000);
  });

  it('removes devices idempotently', () => {
    const store = new NativeDeviceStore();
    const { device } = store.upsert(input());
    expect(store.remove(device.id)).toBe(true);
    expect(store.remove(device.id)).toBe(false);
    expect(store.list()).toEqual([]);
  });

  it('persists to a private file and loads it back', async () => {
    const store = new NativeDeviceStore(dir);
    const { device } = store.upsert(input(), 1000);
    await store.flush();

    const file = path.join(dir, 'devices.json');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);

    const reloaded = new NativeDeviceStore(dir);
    expect(reloaded.get(device.id)).toEqual(device);
  });

  it('ignores malformed entries and a corrupt file', () => {
    fs.writeFileSync(path.join(dir, 'devices.json'), JSON.stringify({
      version: 1,
      devices: [{ id: 'nope' }, { id: 'dev_validid123', installationId: 'x', platform: 'ios', provider: 'fcm', token: 't', key: 'k', createdAt: 1, updatedAt: 1 }],
    }));
    expect(new NativeDeviceStore(dir).list()).toEqual([]);

    fs.writeFileSync(path.join(dir, 'devices.json'), '{broken');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(new NativeDeviceStore(dir).list()).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Could not read registered devices'), expect.any(String));
    warn.mockRestore();
  });

  it('never exposes the token, key or installation id publicly', () => {
    const store = new NativeDeviceStore();
    const { device } = store.upsert(input());
    const exposed = JSON.stringify(toPublicDevice(device));
    expect(exposed).not.toContain(device.token);
    expect(exposed).not.toContain(device.key);
    expect(exposed).not.toContain(device.installationId);
    expect(toPublicDevice(device)).toMatchObject({ id: device.id, name: 'Pixel 9', platform: 'android' });
  });
});
