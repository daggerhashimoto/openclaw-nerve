import { describe, expect, it, vi } from 'vitest';
import { GatewayRequestError, isGatewayRefusal } from './gatewayRequestError';
import {
  canUseNativePermissions,
  isNativeAgentModel,
  nativeAgentChoosesEffort,
  nativeEffortText,
  nativePermissionsPatch,
  providerOfModelRef,
  readRuntimeRestriction,
  runtimeRestrictionText,
  unknownProviderOf,
  withNativeModelDiscovery,
} from './nativeModelSelection';

const UNKNOWN = 'Unknown provider "acp-antigravity". Use /models to list providers.';

const restrictionDetails = (extra: Record<string, unknown> = {}) => ({
  code: 'AGENT_RUNTIME_RESTRICTED',
  runtimeId: 'acp-antigravity',
  runtimeLabel: 'Antigravity',
  reason: 'workspace-only',
  ...extra,
});

const RECOVERY = {
  action: 'use-native-permissions',
  sessionId: 'sess-1',
  lifecycleRevision: 'rev-1',
  expectedPermissionMode: 'default',
  expectedSandboxMode: null,
  expectedNativeRuntimeConsent: null,
};

describe('GatewayRequestError', () => {
  it('is an Error that keeps the gateway\'s code and details', () => {
    const err = new GatewayRequestError('no', 'INVALID_REQUEST', { a: 1 });
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe('no');
    expect(err.code).toBe('INVALID_REQUEST');
    expect(err.details).toEqual({ a: 1 });
    expect(isGatewayRefusal(err)).toBe(true);
    expect(isGatewayRefusal(new Error('Timeout'))).toBe(false);
  });
});

describe('unknownProviderOf', () => {
  it('reads the provider the gateway does not know for the agent', () => {
    expect(unknownProviderOf(new GatewayRequestError(UNKNOWN))).toBe('acp-antigravity');
    expect(unknownProviderOf(new Error(UNKNOWN))).toBe('acp-antigravity');
  });

  it('is null for any other error', () => {
    expect(unknownProviderOf(new Error('model not allowed: anthropic/gemini-4-neon'))).toBeNull();
    expect(unknownProviderOf(undefined)).toBeNull();
  });
});

describe('providerOfModelRef', () => {
  it('takes the part before the first slash', () => {
    expect(providerOfModelRef('acp-antigravity/gemini-4-neon')).toBe('acp-antigravity');
    expect(providerOfModelRef('openrouter/xiaomi/mimo-v2-pro')).toBe('openrouter');
    expect(providerOfModelRef('gemini-4-neon')).toBeNull();
  });
});

describe('isNativeAgentModel', () => {
  it('is a model whose runtime is the agent that provides it', () => {
    expect(isNativeAgentModel({ provider: 'acp-antigravity', runtime: { id: 'acp-antigravity' } })).toBe(true);
  });

  it('is not a model on OpenClaw\'s loop or a CLI harness', () => {
    expect(isNativeAgentModel({ provider: 'opencode-go', runtime: { id: 'openclaw' } })).toBe(false);
    expect(isNativeAgentModel({ provider: 'anthropic', runtime: { id: 'claude-cli' } })).toBe(false);
    expect(isNativeAgentModel({ provider: 'openai', runtime: { id: 'codex' } })).toBe(false);
    expect(isNativeAgentModel({ provider: 'acp-antigravity' })).toBe(false);
    expect(isNativeAgentModel(undefined)).toBe(false);
  });
});

describe('nativeAgentChoosesEffort', () => {
  const antigravity = { provider: 'acp-antigravity', runtime: { id: 'acp-antigravity' } };

  it('is a native-agent model the gateway publishes no levels for', () => {
    expect(nativeAgentChoosesEffort(antigravity)).toBe(true);
    expect(nativeAgentChoosesEffort({ ...antigravity, thinkingLevels: [] })).toBe(true);
    expect(nativeAgentChoosesEffort({ ...antigravity, thinkingLevels: null })).toBe(true);
    expect(nativeAgentChoosesEffort({ ...antigravity, thinkingLevels: [{ id: ' ' }, { id: 3 }] })).toBe(true);
  });

  it('is not one the gateway publishes levels for', () => {
    expect(nativeAgentChoosesEffort({ ...antigravity, thinkingLevels: [{ id: 'low' }, { id: 'xhigh' }] })).toBe(false);
  });

  it('is not a model on OpenClaw\'s loop or a CLI harness, with or without levels', () => {
    expect(nativeAgentChoosesEffort({ provider: 'opencode-go', runtime: { id: 'openclaw' } })).toBe(false);
    expect(nativeAgentChoosesEffort({ provider: 'anthropic', runtime: { id: 'claude-cli' } })).toBe(false);
    expect(nativeAgentChoosesEffort({ provider: 'acp-antigravity' })).toBe(false);
    expect(nativeAgentChoosesEffort(null)).toBe(false);
  });
});

describe('nativeEffortText', () => {
  it('names the harness and the model', () => {
    expect(nativeEffortText('Antigravity', 'Gemini 4 Neon')).toBe(
      'Antigravity chooses its own effort. OpenClaw offers no effort levels for Gemini 4 Neon.',
    );
  });

  it('falls back to a plain name when nothing names the harness', () => {
    expect(nativeEffortText(null, 'Gemini 4 Neon')).toBe(
      'The native agent chooses its own effort. OpenClaw offers no effort levels for Gemini 4 Neon.',
    );
  });
});

describe('readRuntimeRestriction', () => {
  it('reads AGENT_RUNTIME_RESTRICTED details with their way out', () => {
    const err = new GatewayRequestError('restricted', 'INVALID_REQUEST', restrictionDetails({ recovery: RECOVERY }));
    expect(readRuntimeRestriction(err)).toEqual({
      runtimeId: 'acp-antigravity',
      runtimeLabel: 'Antigravity',
      reason: 'workspace-only',
      recovery: RECOVERY,
    });
  });

  it('drops a way out it cannot use', () => {
    const err = new GatewayRequestError('restricted', 'INVALID_REQUEST', restrictionDetails({ recovery: { action: 'something-else' } }));
    expect(readRuntimeRestriction(err)?.recovery).toBeUndefined();
  });

  it('names the runtime by its id when the gateway gives no label', () => {
    const err = new GatewayRequestError('restricted', 'INVALID_REQUEST', restrictionDetails({ runtimeLabel: '' }));
    expect(readRuntimeRestriction(err)?.runtimeLabel).toBe('acp-antigravity');
  });

  it('is null for other refusals and for transport failures', () => {
    expect(readRuntimeRestriction(new GatewayRequestError('no', 'INVALID_REQUEST', { code: 'OTHER' }))).toBeNull();
    expect(readRuntimeRestriction(new GatewayRequestError('no'))).toBeNull();
    expect(readRuntimeRestriction(new Error('Timeout'))).toBeNull();
  });
});

describe('native permissions', () => {
  const restriction = (reason: string, withRecovery = true) =>
    readRuntimeRestriction(new GatewayRequestError('restricted', 'INVALID_REQUEST', restrictionDetails({
      reason,
      ...(withRecovery ? { recovery: RECOVERY } : {}),
    })))!;

  it('explains each reason in the Control UI\'s words', () => {
    expect(runtimeRestrictionText(restriction('sandbox'))).toBe('Antigravity uses native tools that can’t run inside the OpenClaw sandbox.');
    expect(runtimeRestrictionText(restriction('workspace-only'))).toBe('Antigravity can’t enforce this session’s OpenClaw workspace-only restriction.');
    expect(runtimeRestrictionText(restriction('something-new'))).toBe('Antigravity can’t run under this session’s current restrictions.');
  });

  it('offers native permissions only with a way out, and never past a required sandbox', () => {
    expect(canUseNativePermissions(restriction('workspace-only'))).toBe(true);
    expect(canUseNativePermissions(restriction('workspace-only', false))).toBe(false);
    expect(canUseNativePermissions(restriction('sandbox-required'))).toBe(false);
  });

  it('builds the guarded patch the Control UI sends', () => {
    expect(nativePermissionsPatch('agent:linus:main', 'acp-antigravity/gemini-4-neon', restriction('workspace-only'))).toEqual({
      key: 'agent:linus:main',
      model: 'acp-antigravity/gemini-4-neon',
      agentRuntime: 'acp-antigravity',
      nativeRuntimeConsent: 'acp-antigravity',
      sandboxMode: 'off',
      permissionMode: 'full',
      expectedSessionId: 'sess-1',
      expectedLifecycleRevision: 'rev-1',
      expectedPermissionMode: 'default',
      expectedSandboxMode: null,
      expectedNativeRuntimeConsent: null,
    });
    expect(() => nativePermissionsPatch('k', 'm', restriction('workspace-only', false))).toThrow();
  });
});

describe('withNativeModelDiscovery', () => {
  const noSleep = () => Promise.resolve();

  it('returns the first answer when there is nothing to wait for', async () => {
    const requestAgentCatalog = vi.fn();
    const attempt = vi.fn().mockResolvedValue('ok');
    await expect(withNativeModelDiscovery(attempt, { provider: 'acp-antigravity', requestAgentCatalog, sleep: noSleep })).resolves.toBe('ok');
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(requestAgentCatalog).not.toHaveBeenCalled();
  });

  it('asks for the agent\'s catalog and tries again until the provider is known', async () => {
    const requestAgentCatalog = vi.fn().mockResolvedValue({});
    const sleeps: number[] = [];
    const attempt = vi.fn()
      .mockRejectedValueOnce(new GatewayRequestError(UNKNOWN))
      .mockRejectedValueOnce(new GatewayRequestError(UNKNOWN))
      .mockResolvedValueOnce('ok');
    await expect(withNativeModelDiscovery(attempt, {
      provider: 'acp-antigravity',
      requestAgentCatalog,
      sleep: async (ms) => { sleeps.push(ms); },
    })).resolves.toBe('ok');
    expect(attempt).toHaveBeenCalledTimes(3);
    expect(requestAgentCatalog).toHaveBeenCalledTimes(2);
    expect(sleeps).toEqual([1_500, 3_000]);
  });

  it('keeps trying when asking for the catalog fails', async () => {
    const attempt = vi.fn().mockRejectedValueOnce(new GatewayRequestError(UNKNOWN)).mockResolvedValueOnce('ok');
    await expect(withNativeModelDiscovery(attempt, {
      provider: 'acp-antigravity',
      requestAgentCatalog: vi.fn().mockRejectedValue(new Error('offline')),
      sleep: noSleep,
    })).resolves.toBe('ok');
  });

  it('throws the last unknown-provider refusal once the delays run out', async () => {
    const last = new GatewayRequestError(UNKNOWN);
    const attempt = vi.fn().mockRejectedValue(last);
    await expect(withNativeModelDiscovery(attempt, {
      provider: 'acp-antigravity',
      requestAgentCatalog: vi.fn(),
      delaysMs: [1, 2],
      sleep: noSleep,
    })).rejects.toBe(last);
    expect(attempt).toHaveBeenCalledTimes(3);
  });

  it('does not wait on any other error, or on another provider', async () => {
    const other = new GatewayRequestError('model not allowed: x');
    const attempt = vi.fn().mockRejectedValue(other);
    await expect(withNativeModelDiscovery(attempt, { provider: 'acp-antigravity', requestAgentCatalog: vi.fn(), sleep: noSleep })).rejects.toBe(other);
    expect(attempt).toHaveBeenCalledTimes(1);

    const elsewhere = new GatewayRequestError('Unknown provider "acp-qoder".');
    const attempt2 = vi.fn().mockRejectedValue(elsewhere);
    await expect(withNativeModelDiscovery(attempt2, { provider: 'acp-antigravity', requestAgentCatalog: vi.fn(), sleep: noSleep })).rejects.toBe(elsewhere);
    expect(attempt2).toHaveBeenCalledTimes(1);
  });

  it('stops trying once the caller has moved on', async () => {
    let cancelled = false;
    const attempt = vi.fn().mockRejectedValue(new GatewayRequestError(UNKNOWN));
    await expect(withNativeModelDiscovery(attempt, {
      provider: 'acp-antigravity',
      requestAgentCatalog: vi.fn(),
      sleep: async () => { cancelled = true; },
      isCancelled: () => cancelled,
    })).rejects.toBeInstanceOf(GatewayRequestError);
    expect(attempt).toHaveBeenCalledTimes(1);
  });
});
