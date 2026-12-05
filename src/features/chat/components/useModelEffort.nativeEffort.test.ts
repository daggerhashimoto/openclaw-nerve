import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';

const { mockUseGateway, mockUseSessionContext } = vi.hoisted(() => ({
  mockUseGateway: vi.fn(),
  mockUseSessionContext: vi.fn(),
}));

vi.mock('@/contexts/GatewayContext', () => ({
  useGateway: () => mockUseGateway(),
}));

vi.mock('@/contexts/SessionContext', () => ({
  useSessionContext: () => mockUseSessionContext(),
}));

import { type GatewayModelInfo, useModelEffort } from './useModelEffort';

/**
 * The effort control for a native-agent model, with what OpenClaw 2026.12.2 reports for it.
 *
 * `models.list` publishes no thinking levels for Antigravity's models, while the session row on
 * such a model gets the generic `off`-`high` ladder with `off` as its default. A level picked from
 * that ladder is stored but never reaches Antigravity, which keeps its own effort.
 */

const CLAUDE_CODE = { id: 'claude-cli', label: 'Claude Code' };
const ANTIGRAVITY = { id: 'acp-antigravity', label: 'Antigravity' };
const CLAUDE_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map((id) => ({ id, label: id }));
const GENERIC_LEVELS = ['off', 'minimal', 'low', 'medium', 'high'].map((id) => ({ id, label: id }));

const OPUS: GatewayModelInfo = {
  id: 'anthropic/claude-opus-5-5', label: 'opus', alias: 'opus', name: 'Claude Opus 5.5', provider: 'anthropic',
  role: 'primary', runtime: CLAUDE_CODE, thinkingLevels: CLAUDE_LEVELS, thinkingDefault: 'medium',
};
const NEON: GatewayModelInfo = {
  id: 'acp-antigravity/gemini-4-neon', label: 'Gemini 4 Neon', provider: 'acp-antigravity', role: 'allowed', runtime: ANTIGRAVITY,
};
// An ordinary model on OpenClaw's own loop whose catalog row carries no levels: OpenClaw applies
// the row's levels itself, so its control stays.
const PLAIN: GatewayModelInfo = {
  id: 'opencode-go/glm-5-3', label: 'GLM 5.3', provider: 'opencode-go', role: 'allowed', runtime: { id: 'openclaw', label: 'OpenCode Go' },
};

const ROOM = 'agent:linus:main';

/** A Claude Opus row, as `sessions.list` reports it. */
const OPUS_ROW = {
  key: ROOM, model: 'claude-opus-5-5', modelProvider: 'anthropic',
  thinkingLevels: CLAUDE_LEVELS, thinkingDefault: 'medium',
};
/** The same room after a switch to Antigravity, as `sessions.list` reports it. */
const NEON_ROW = {
  key: ROOM, model: 'gemini-4-neon', modelProvider: 'acp-antigravity',
  thinkingLevels: GENERIC_LEVELS, thinkingOptions: GENERIC_LEVELS.map((level) => level.id), thinkingDefault: 'off',
};

function jsonResponse(data: unknown) {
  return { ok: true, status: 200, json: async () => data };
}

describe('useModelEffort: effort for a native agent that chooses its own', () => {
  let originalFetch: typeof globalThis.fetch;
  let catalog: GatewayModelInfo[];
  let sessionContext: Record<string, unknown>;

  function openRoom(rpc: ReturnType<typeof vi.fn>, row: Record<string, unknown>) {
    mockUseGateway.mockReturnValue({ rpc, connectionState: 'connected', model: OPUS.id, thinking: 'medium' });
    sessionContext = {
      currentSession: ROOM,
      sessions: [row],
      updateSession: vi.fn(),
      refreshSessions: vi.fn().mockResolvedValue(undefined),
      setCurrentSession: vi.fn(),
    };
    mockUseSessionContext.mockImplementation(() => sessionContext);
  }

  async function loadedHook() {
    const hook = renderHook(() => useModelEffort());
    await waitFor(() => {
      expect(hook.result.current.modelOptions.map((option) => option.value)).toContain(NEON.id);
    });
    return hook;
  }

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    localStorage.clear();
    vi.clearAllMocks();
    catalog = [OPUS, NEON, PLAIN];
    globalThis.fetch = vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url.split('?')[0] === '/api/gateway/models') {
        return Promise.resolve(jsonResponse({ models: catalog, error: null }));
      }
      if (url.startsWith('/api/gateway/session-info?sessionKey=')) return Promise.resolve(jsonResponse({}));
      if (url.startsWith('/api/sessions/runtime?sessionKey=')) {
        return Promise.resolve(jsonResponse({ ok: true, model: null, thinking: null, missing: true }));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('does not read "off" for an Antigravity chat: the control is unavailable and says why', async () => {
    openRoom(vi.fn().mockResolvedValue({ ok: true }), NEON_ROW);
    const { result } = await loadedHook();

    await waitFor(() => expect(result.current.selectedModel).toBe(NEON.id));
    expect(result.current.effortUnavailableReason).toBe(
      'Antigravity chooses its own effort. OpenClaw offers no effort levels for Gemini 4 Neon.',
    );
    expect(result.current.selectedEffortLabel).toBe('Auto');
    expect(result.current.effortOptions).toEqual([{ value: result.current.selectedEffort, label: 'Auto' }]);
    expect(result.current.effortOptions.map((option) => option.label)).not.toContain('off');
  });

  it('does not show a level stored before the switch either', async () => {
    openRoom(vi.fn().mockResolvedValue({ ok: true }), { ...NEON_ROW, thinkingLevel: 'high' });
    const { result } = await loadedHook();

    await waitFor(() => expect(result.current.selectedModel).toBe(NEON.id));
    expect(result.current.effortUnavailableReason).not.toBeNull();
    expect(result.current.selectedEffortLabel).toBe('Auto');
  });

  it('never sends a thinking level for it', async () => {
    const rpc = vi.fn().mockResolvedValue({ ok: true });
    openRoom(rpc, NEON_ROW);
    const { result } = await loadedHook();
    await waitFor(() => expect(result.current.effortUnavailableReason).not.toBeNull());

    await act(async () => {
      await result.current.handleEffortChange('high');
    });

    expect(rpc).not.toHaveBeenCalled();
    expect(result.current.uiError).toBeNull();
    expect(result.current.selectedEffortLabel).toBe('Auto');
  });

  it('keeps the effort control of a Claude chat as it was', async () => {
    const rpc = vi.fn().mockResolvedValue({ ok: true });
    openRoom(rpc, OPUS_ROW);
    const { result } = await loadedHook();

    expect(result.current.effortUnavailableReason).toBeNull();
    expect(result.current.selectedEffortLabel).toBe('medium');
    expect(result.current.effortOptions.map((option) => option.value)).toEqual([
      'thinkingDefault', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra',
    ]);

    await act(async () => {
      await result.current.handleEffortChange('high');
    });

    expect(rpc).toHaveBeenCalledWith('sessions.patch', { key: ROOM, thinkingLevel: 'high' });
    expect(result.current.selectedEffortLabel).toBe('high');
  });

  it('becomes unavailable as soon as Antigravity is picked, and comes back with Claude', async () => {
    const rpc = vi.fn().mockResolvedValue({ ok: true });
    openRoom(rpc, OPUS_ROW);
    const { result } = await loadedHook();
    expect(result.current.effortUnavailableReason).toBeNull();

    await act(async () => {
      await result.current.handleModelChange(NEON.id);
    });
    expect(result.current.selectedModel).toBe(NEON.id);
    expect(result.current.selectedEffortLabel).toBe('Auto');
    expect(result.current.effortUnavailableReason).not.toBeNull();

    await act(async () => {
      await result.current.handleModelChange('primary');
    });
    expect(result.current.effortUnavailableReason).toBeNull();
    expect(result.current.selectedEffortLabel).toBe('medium');
  });

  it('offers the levels the gateway publishes for a native-agent model, once it does', async () => {
    const neonLevels = ['low', 'medium', 'high', 'xhigh'].map((id) => ({ id, label: id }));
    catalog = [OPUS, { ...NEON, thinkingLevels: neonLevels, thinkingDefault: 'high' }, PLAIN];
    const rpc = vi.fn().mockResolvedValue({ ok: true });
    openRoom(rpc, { ...NEON_ROW, thinkingLevels: neonLevels, thinkingOptions: undefined, thinkingDefault: 'high' });
    const { result } = await loadedHook();

    await waitFor(() => expect(result.current.selectedModel).toBe(NEON.id));
    expect(result.current.effortUnavailableReason).toBeNull();
    expect(result.current.selectedEffortLabel).toBe('high');

    await act(async () => {
      await result.current.handleEffortChange('xhigh');
    });
    expect(rpc).toHaveBeenCalledWith('sessions.patch', { key: ROOM, thinkingLevel: 'xhigh' });
  });

  it('keeps the control for an ordinary model whose catalog row carries no levels', async () => {
    const rpc = vi.fn().mockResolvedValue({ ok: true });
    openRoom(rpc, { key: ROOM, model: 'glm-5-3', modelProvider: 'opencode-go', thinkingLevels: GENERIC_LEVELS, thinkingDefault: 'low' });
    const { result } = await loadedHook();

    await waitFor(() => expect(result.current.selectedModel).toBe(PLAIN.id));
    expect(result.current.effortUnavailableReason).toBeNull();
    expect(result.current.selectedEffortLabel).toBe('low');
  });

  it('is unavailable while the room\'s model is unknown and the button shows a native primary', async () => {
    catalog = [{ ...NEON, role: 'primary' }, { ...OPUS, role: 'allowed' }, PLAIN];
    const rpc = vi.fn().mockResolvedValue({ ok: true });
    openRoom(rpc, { key: ROOM });
    mockUseGateway.mockReturnValue({ rpc, connectionState: 'connected', model: undefined, thinking: '--' });
    const { result } = renderHook(() => useModelEffort());

    await waitFor(() => expect(result.current.modelOptions.map((option) => option.value)).toContain(NEON.id));
    expect(result.current.selectedModel).toBe('--');
    expect(result.current.selectedModelLabel).toBe('Antigravity - Gemini 4 Neon');
    expect(result.current.effortUnavailableReason).toBe(
      'Antigravity chooses its own effort. OpenClaw offers no effort levels for Gemini 4 Neon.',
    );
    expect(result.current.selectedEffortLabel).toBe('Auto');
  });

  it('leaves the control as it was for a model the catalog does not have', async () => {
    catalog = [OPUS];
    const rpc = vi.fn().mockResolvedValue({ ok: true });
    openRoom(rpc, NEON_ROW);
    const { result } = renderHook(() => useModelEffort());

    await waitFor(() => expect(result.current.selectedModel).toBe('gemini-4-neon'));
    expect(result.current.effortUnavailableReason).toBeNull();
    expect(result.current.effortOptions.map((option) => option.value)).toContain('high');
  });
});
