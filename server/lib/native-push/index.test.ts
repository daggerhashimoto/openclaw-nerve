/** Tests for wiring native push into the call-request store's notifier hooks. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { NativeDeviceStore } from './devices.js';
import { NativePushDelivery } from './delivery.js';
import type { NativePushProvider } from './fcm.js';

const NOW = 1_795_900_000_000;

// The call-request store's types (server/lib/call-requests.ts in the
// incoming-calls work), restated here so the test checks that its
// `addCallRequestNotifier` fits `registerNativeCallNotifier` as is.
type CallRequestState = 'ringing' | 'answered' | 'declined' | 'missed' | 'cancelled' | 'expired';
interface CallRequest {
  id: string;
  agentId: string;
  sessionKey: string;
  reason: string;
  urgency: 'normal' | 'critical';
  createdAt: number;
  ringUntil: number;
  state: CallRequestState;
  updatedAt: number;
  endedAt?: number;
}
interface CallRequestNotifier {
  onIncomingCall?(request: CallRequest): void | Promise<void>;
  onCallRequestEnded?(request: CallRequest): void | Promise<void>;
  onCallRequestUpdated?(request: CallRequest): void | Promise<void>;
}

function callRegistry() {
  const notifiers = new Set<CallRequestNotifier>();
  return {
    notifiers,
    addCallRequestNotifier(notifier: CallRequestNotifier): () => void {
      notifiers.add(notifier);
      return () => {
        notifiers.delete(notifier);
      };
    },
    async emit(hook: keyof CallRequestNotifier, request: CallRequest) {
      for (const notifier of notifiers) await notifier[hook]?.(request);
    },
  };
}

function request(overrides: Partial<CallRequest> = {}): CallRequest {
  return {
    id: 'call_abcdefgh1234',
    agentId: 'linus',
    sessionKey: 'agent:linus:main',
    reason: 'The deploy failed and I need a decision',
    urgency: 'normal',
    createdAt: NOW,
    ringUntil: Date.now() + 45_000,
    state: 'ringing',
    updatedAt: NOW,
    ...overrides,
  };
}

function deliveryWithOneDevice() {
  const provider: NativePushProvider = { name: 'fcm', send: vi.fn(async () => ({ ok: true as const })) };
  const store = new NativeDeviceStore();
  store.upsert({
    installationId: 'install-one',
    platform: 'android',
    provider: 'fcm',
    token: 'token-one-aaaaaaaaaaaa',
    key: randomBytes(32).toString('base64'),
  });
  return { provider, delivery: new NativePushDelivery({ store, provider }) };
}

afterEach(() => {
  vi.doUnmock('../config.js');
  vi.resetModules();
});

describe('registerNativeCallNotifier', () => {
  it('rings on an incoming call and stops on its end', async () => {
    const { registerNativeCallNotifier } = await import('./index.js');
    const registry = callRegistry();
    const { provider, delivery } = deliveryWithOneDevice();

    const unregister = registerNativeCallNotifier(registry.addCallRequestNotifier, delivery);
    expect(unregister).toBeTypeOf('function');
    expect(registry.notifiers.size).toBe(1);

    await registry.emit('onIncomingCall', request());
    await registry.emit('onCallRequestEnded', request({ state: 'declined', endedAt: Date.now() }));
    expect(provider.send).toHaveBeenCalledTimes(2);
    const [, , firstOptions] = vi.mocked(provider.send).mock.calls[0];
    expect(firstOptions).toMatchObject({ priority: 'high', collapseKey: 'call_abcdefgh1234' });

    unregister?.();
    expect(registry.notifiers.size).toBe(0);
  });

  it('registers nothing without a delivery channel', async () => {
    const { registerNativeCallNotifier } = await import('./index.js');
    const registry = callRegistry();
    expect(registerNativeCallNotifier(registry.addCallRequestNotifier, null)).toBeNull();
    expect(registry.notifiers.size).toBe(0);
  });

  it('is a no-op while NERVE_NATIVE_PUSH is off', async () => {
    vi.doMock('../config.js', () => ({
      config: {
        nativePush: {
          provider: '',
          fcmServiceAccountFile: '',
          fcmClientConfigFile: '',
          fcmAppId: '',
          fcmApiKey: '',
          fcmSenderId: '',
          androidPackage: 'io.github.daggerhashimoto.nerve',
          dataDir: '/nonexistent/native',
        },
      },
    }));
    const { registerNativeCallNotifier, resetNativePush } = await import('./index.js');
    resetNativePush();
    const registry = callRegistry();
    expect(registerNativeCallNotifier(registry.addCallRequestNotifier)).toBeNull();
    expect(registry.notifiers.size).toBe(0);
  });
});

describe('checkNativePushAtBoot', () => {
  function mockConfig(provider: string) {
    vi.doMock('../config.js', () => ({
      config: {
        nativePush: {
          provider,
          fcmServiceAccountFile: '/nonexistent/fcm-service-account.json',
          fcmClientConfigFile: '/nonexistent/google-services.json',
          fcmAppId: '',
          fcmApiKey: '',
          fcmSenderId: '',
          androidPackage: 'io.github.daggerhashimoto.nerve',
          dataDir: '/nonexistent/native',
        },
      },
    }));
  }

  it('does nothing while NERVE_NATIVE_PUSH is unset', async () => {
    mockConfig('');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { checkNativePushAtBoot, resetNativePush } = await import('./index.js');
    resetNativePush();
    expect(checkNativePushAtBoot()).toBeNull();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('logs a misconfiguration at startup, once', async () => {
    mockConfig('fcm');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { checkNativePushAtBoot, getNativePushStatus, resetNativePush } = await import('./index.js');
    resetNativePush();

    const status = checkNativePushAtBoot();
    expect(status).toMatchObject({ enabled: false });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/\[native-push\] Native push is misconfigured: Could not read NERVE_FCM_SERVICE_ACCOUNT/);

    // Later lookups reuse the resolved status and stay quiet.
    getNativePushStatus();
    checkNativePushAtBoot();
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
