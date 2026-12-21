import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { GatewayRequestError } from '@/lib/gatewayRequestError';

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
 * Picking a native-agent model (Antigravity's Gemini 4 Neon) in a room of an agent other than the
 * gateway's default: what OpenClaw 2026.12.2 answers, and what the picker does with each answer.
 */

const CLAUDE_CODE = { id: 'claude-cli', label: 'Claude Code' };
const ANTIGRAVITY = { id: 'acp-antigravity', label: 'Antigravity' };
const OPUS: GatewayModelInfo = { id: 'anthropic/claude-opus-5-5', label: 'opus', alias: 'opus', name: 'Claude Opus 5.5', provider: 'anthropic', role: 'primary', runtime: CLAUDE_CODE };
const NEON: GatewayModelInfo = { id: 'acp-antigravity/gemini-4-neon', label: 'Gemini 4 Neon', provider: 'acp-antigravity', role: 'allowed', runtime: ANTIGRAVITY };
// A model with the same bare id on another harness: the old fallback would have switched to it.
const NEON_TWIN: GatewayModelInfo = { id: 'opencode-go/gemini-4-neon', label: 'Gemini 4 Neon', provider: 'opencode-go', role: 'allowed', runtime: { id: 'openclaw', label: 'OpenCode Go' } };

const ROOM = 'agent:linus:main';
const UNKNOWN_PROVIDER = 'Unknown provider "acp-antigravity". Use /models to list providers.';

function jsonResponse(data: unknown) {
  return { ok: true, status: 200, json: async () => data };
}

describe('useModelEffort: native-agent models', () => {
  let originalFetch: typeof globalThis.fetch;
  let catalogUrls: string[];
  let catalog: GatewayModelInfo[];
  let httpPatches: number;
  // When set, a catalog request is answered by this instead of by `catalog`, so a test can order the answers.
  let catalogResponder: (() => Promise<unknown>) | null;
  let sessionContext: Record<string, unknown>;

  function openRoom(rpc: ReturnType<typeof vi.fn>, row: Record<string, unknown> = {}) {
    mockUseGateway.mockReturnValue({ rpc, connectionState: 'connected', model: OPUS.id, thinking: '--' });
    sessionContext = {
      currentSession: ROOM,
      sessions: [{ key: ROOM, model: 'claude-opus-5-5', modelProvider: 'anthropic', ...row }],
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
    catalogUrls = [];
    catalog = [OPUS, NEON, NEON_TWIN];
    httpPatches = 0;
    catalogResponder = null;
    globalThis.fetch = vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url.split('?')[0] === '/api/gateway/models') {
        catalogUrls.push(url);
        if (catalogResponder) return catalogResponder();
        return Promise.resolve(jsonResponse({ models: catalog, error: null }));
      }
      if (url === '/api/gateway/session-patch') {
        httpPatches += 1;
        return Promise.resolve(jsonResponse({ ok: true }));
      }
      if (url.startsWith('/api/gateway/session-info?sessionKey=')) return Promise.resolve(jsonResponse({}));
      if (url.startsWith('/api/sessions/runtime?sessionKey=')) {
        return Promise.resolve(jsonResponse({ ok: true, model: null, thinking: null, missing: true }));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof globalThis.fetch;
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
  });

  it('asks for the catalog of the open room\'s agent', async () => {
    openRoom(vi.fn().mockResolvedValue({ ok: true }));
    await loadedHook();

    expect(catalogUrls[0]).toBe('/api/gateway/models?agentId=linus');
  });

  it('asks for the agent\'s catalog again once the gateway has had time to find its native models', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    catalog = [OPUS];
    openRoom(vi.fn().mockResolvedValue({ ok: true }));
    const { result } = renderHook(() => useModelEffort());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.modelOptions.map((option) => option.value)).not.toContain(NEON.id);

    // The gateway has found Antigravity's models for the agent by the follow-up request.
    catalog = [OPUS, NEON];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });

    expect(catalogUrls).toEqual(['/api/gateway/models?agentId=linus', '/api/gateway/models?agentId=linus']);
    expect(result.current.modelOptions.map((option) => option.value)).toContain(NEON.id);
  });

  describe('catalog requests answered out of order', () => {
    const FAILED = { ok: false, status: 500, json: async () => ({}) };

    /** Every catalog request waits for the test to answer it; the answers are indexed in request order. */
    function heldCatalogRequests() {
      const held: Array<(response: unknown) => void> = [];
      catalogResponder = () => new Promise((resolve) => { held.push(resolve); });
      return held;
    }

    it('keeps the native models when the 3 s answer arrives after the 10 s one', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const held = heldCatalogRequests();
      openRoom(vi.fn().mockResolvedValue({ ok: true }));
      const { result } = renderHook(() => useModelEffort());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
        held[0](jsonResponse({ models: [OPUS], error: null }));
        await vi.advanceTimersByTimeAsync(3_000);
        await vi.advanceTimersByTimeAsync(7_000);
      });
      expect(held).toHaveLength(3);

      await act(async () => {
        held[2](jsonResponse({ models: [OPUS, NEON], error: null }));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(result.current.modelOptions.map((option) => option.value)).toContain(NEON.id);

      // The older request answers last, without the models the newer one found.
      await act(async () => {
        held[1](jsonResponse({ models: [OPUS], error: null }));
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(result.current.modelOptions.map((option) => option.value)).toContain(NEON.id);
    });

    it('ignores an older failure that arrives after a newer answer', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const held = heldCatalogRequests();
      openRoom(vi.fn().mockResolvedValue({ ok: true }));
      const { result } = renderHook(() => useModelEffort());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(held).toHaveLength(2);

      await act(async () => {
        held[1](jsonResponse({ models: [OPUS, NEON], error: null }));
        await vi.advanceTimersByTimeAsync(0);
        held[0](FAILED);
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(result.current.modelOptions.map((option) => option.value)).toContain(NEON.id);
      expect(result.current.uiError).toBeNull();
    });

    it('drops the answers of the agent the room no longer belongs to', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const held = heldCatalogRequests();
      openRoom(vi.fn().mockResolvedValue({ ok: true }));
      const { result, rerender } = renderHook(() => useModelEffort());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(held).toHaveLength(1);

      sessionContext = { ...sessionContext, currentSession: 'agent:other:main', sessions: [] };
      rerender();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
        held[0](jsonResponse({ models: [OPUS, NEON], error: null }));
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(held).toHaveLength(2);
      expect(result.current.modelOptions.map((option) => option.value)).not.toContain(NEON.id);
    });

    it('clears the catalog error once a follow-up request gets the models', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const held = heldCatalogRequests();
      openRoom(vi.fn().mockResolvedValue({ ok: true }));
      const { result } = renderHook(() => useModelEffort());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
        held[0](FAILED);
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(result.current.uiError).toBe('Could not load configured models');

      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
        held[1](jsonResponse({ models: [OPUS, NEON], error: null }));
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(result.current.modelOptions.map((option) => option.value)).toContain(NEON.id);
      expect(result.current.uiError).toBeNull();
    });

    it('does not clear the refusal of a pick when a follow-up request gets the models', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const held = heldCatalogRequests();
      openRoom(vi.fn().mockResolvedValue({ ok: true }), { modelSelectionLocked: true });
      const { result } = renderHook(() => useModelEffort());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
        held[0](FAILED);
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(result.current.uiError).toBe('Could not load configured models');

      await act(async () => {
        await result.current.handleModelChange(NEON.id);
      });
      const refusal = 'This chat\'s model is fixed by its harness, so it can\'t switch to gemini-4-neon.';
      expect(result.current.uiError).toBe(refusal);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
        held[1](jsonResponse({ models: [OPUS, NEON], error: null }));
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(result.current.modelOptions.map((option) => option.value)).toContain(NEON.id);
      expect(result.current.uiError).toBe(refusal);
    });
  });

  it('drops a pick\'s refusal when another room is opened', async () => {
    openRoom(vi.fn().mockResolvedValue({ ok: true }), { modelSelectionLocked: true });
    const { result, rerender } = await loadedHook();

    await act(async () => {
      await result.current.handleModelChange(NEON.id);
    });
    expect(result.current.uiError).toBe('This chat\'s model is fixed by its harness, so it can\'t switch to Gemini 4 Neon.');

    // Another room of an agent this page already asked about: no new catalog answer clears anything.
    const OTHER_ROOM = 'agent:linus:subagent:other';
    sessionContext = {
      ...sessionContext,
      currentSession: OTHER_ROOM,
      sessions: [...(sessionContext.sessions as unknown[]), { key: OTHER_ROOM, model: 'claude-opus-5-5', modelProvider: 'anthropic' }],
    };
    rerender();

    expect(result.current.uiError).toBeNull();
    expect(result.current.newChatOffer).toBeNull();
  });

  it('picks Antigravity with a plain sessions.patch, as the Control UI does', async () => {
    const rpc = vi.fn().mockResolvedValue({ ok: true });
    openRoom(rpc);
    const { result } = await loadedHook();

    await act(async () => {
      await result.current.handleModelChange(NEON.id);
    });

    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith('sessions.patch', { key: ROOM, model: NEON.id });
    expect(sessionContext.updateSession).toHaveBeenCalledWith(ROOM, { model: NEON.id });
    expect(result.current.selectedModel).toBe(NEON.id);
    expect(result.current.uiError).toBeNull();
  });

  it('tries again while the gateway finds the agent\'s native models, and gets the switch', async () => {
    const rpc = vi.fn()
      .mockRejectedValueOnce(new GatewayRequestError(UNKNOWN_PROVIDER, 'INVALID_REQUEST'))
      .mockResolvedValueOnce({ ok: true });
    openRoom(rpc);
    const { result } = await loadedHook();
    const catalogRequestsBefore = catalogUrls.length;

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await act(async () => {
      const pick = result.current.handleModelChange(NEON.id);
      await vi.advanceTimersByTimeAsync(1_500);
      await pick;
    });

    expect(rpc).toHaveBeenCalledTimes(2);
    expect(rpc).toHaveBeenNthCalledWith(2, 'sessions.patch', { key: ROOM, model: NEON.id });
    // Asking for the agent's catalog is what starts the gateway's search.
    expect(catalogUrls.slice(catalogRequestsBefore)).toContain('/api/gateway/models?agentId=linus');
    expect(httpPatches).toBe(0);
    expect(result.current.selectedModel).toBe(NEON.id);
    expect(result.current.uiError).toBeNull();
  });

  it('says plainly when the agent still does not have the model, without a fallback', async () => {
    const rpc = vi.fn().mockRejectedValue(new GatewayRequestError(UNKNOWN_PROVIDER, 'INVALID_REQUEST'));
    openRoom(rpc);
    const { result } = await loadedHook();

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await act(async () => {
      const pick = result.current.handleModelChange(NEON.id);
      await vi.advanceTimersByTimeAsync(10_000);
      await pick;
    });

    expect(rpc).toHaveBeenCalledTimes(4);
    // Never the same name on another harness, and never the HTTP fallback.
    expect(rpc).not.toHaveBeenCalledWith('sessions.patch', { key: ROOM, model: NEON_TWIN.id });
    expect(httpPatches).toBe(0);
    expect(result.current.selectedModel).toBe('primary');
    expect(result.current.uiError).toBe(
      'Gemini 4 Neon isn\'t available to this agent yet: OpenClaw hasn\'t found Antigravity\'s models for it. Try again in a moment.',
    );
    expect(result.current.newChatOffer).toBeNull();
  });

  it('shows the gateway\'s reason for refusing a native agent and offers a new chat on the model', async () => {
    const rpc = vi.fn().mockRejectedValue(new GatewayRequestError('Runtime selection is owned by this ACP session.', 'INVALID_REQUEST'));
    openRoom(rpc);
    const { result } = await loadedHook();

    await act(async () => {
      await result.current.handleModelChange(NEON.id);
    });

    expect(rpc).toHaveBeenCalledTimes(1);
    expect(httpPatches).toBe(0);
    expect(result.current.selectedModel).toBe('primary');
    expect(result.current.uiError).toBe('Model: Runtime selection is owned by this ACP session.');
    expect(result.current.newChatOffer).toEqual({ model: NEON.id, name: 'Gemini 4 Neon' });
  });

  it('starts a chat with the room\'s agent on the offered model and opens it', async () => {
    const rpc = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === 'sessions.patch') throw new GatewayRequestError('This session cannot change harness.', 'INVALID_REQUEST');
      if (method === 'sessions.create') return { ok: true, key: params.key };
      return {};
    });
    openRoom(rpc);
    const { result } = await loadedHook();
    await act(async () => {
      await result.current.handleModelChange(NEON.id);
    });

    await act(async () => {
      await result.current.startNewChatOnModel();
    });

    const create = rpc.mock.calls.find(([method]) => method === 'sessions.create');
    expect(create?.[1]).toEqual({
      key: expect.stringMatching(/^agent:linus:subagent:.+/),
      parentSessionKey: 'agent:linus:main',
      model: NEON.id,
    });
    expect(sessionContext.refreshSessions).toHaveBeenCalled();
    expect(sessionContext.setCurrentSession).toHaveBeenCalledWith(create?.[1].key);
    expect(result.current.newChatOffer).toBeNull();
    expect(result.current.uiError).toBeNull();
  });

  describe('a new chat that fails to start', () => {
    const REFUSAL = 'This session cannot change harness.';

    /** Offers a new chat on Antigravity's model, and holds the creation until the test settles it. */
    async function offeredNewChat() {
      let failCreation: (error: Error) => void = () => {};
      const rpc = vi.fn(async (method: string) => {
        if (method === 'sessions.patch') throw new GatewayRequestError(REFUSAL, 'INVALID_REQUEST');
        if (method === 'sessions.create') return new Promise((_resolve, reject) => { failCreation = reject; });
        return {};
      });
      openRoom(rpc);
      const hook = await loadedHook();
      await act(async () => {
        await hook.result.current.handleModelChange(NEON.id);
      });
      expect(hook.result.current.newChatOffer).toEqual({ model: NEON.id, name: 'Gemini 4 Neon' });
      return { ...hook, failCreation: (error: Error) => failCreation(error) };
    }

    it('gives the offer back, with the reason, while the room it came up in is still open', async () => {
      const { result, failCreation } = await offeredNewChat();

      let start: Promise<void> = Promise.resolve();
      await act(async () => {
        start = result.current.startNewChatOnModel();
      });
      expect(result.current.newChatOffer).toBeNull();
      await act(async () => {
        failCreation(new Error('no capacity'));
        await start;
      });

      expect(result.current.uiError).toBe('New chat on Gemini 4 Neon: no capacity');
      expect(result.current.newChatOffer).toEqual({ model: NEON.id, name: 'Gemini 4 Neon' });
    });

    it('does not put the offer or the reason in the header of another agent\'s room', async () => {
      const { result, rerender, failCreation } = await offeredNewChat();

      let start: Promise<void> = Promise.resolve();
      await act(async () => {
        start = result.current.startNewChatOnModel();
      });
      sessionContext = { ...sessionContext, currentSession: 'agent:other:main', sessions: [] };
      rerender();
      await act(async () => {
        failCreation(new Error('no capacity'));
        await start;
      });

      expect(result.current.newChatOffer).toBeNull();
      expect(result.current.uiError).toBeNull();
    });
  });

  it('does not try to switch a chat whose model the gateway fixed, and offers a new chat instead', async () => {
    const rpc = vi.fn().mockResolvedValue({ ok: true });
    openRoom(rpc, { modelSelectionLocked: true });
    const { result } = await loadedHook();

    await act(async () => {
      await result.current.handleModelChange(NEON.id);
    });

    expect(rpc).not.toHaveBeenCalled();
    expect(result.current.uiError).toBe('This chat\'s model is fixed by its harness, so it can\'t switch to Gemini 4 Neon.');
    expect(result.current.newChatOffer).toEqual({ model: NEON.id, name: 'Gemini 4 Neon' });
  });

  describe('native permissions', () => {
    const restricted = (recovery?: Record<string, unknown>) => new GatewayRequestError(
      'Antigravity can’t enforce this session’s current execution permissions.',
      'INVALID_REQUEST',
      {
        code: 'AGENT_RUNTIME_RESTRICTED',
        runtimeId: 'acp-antigravity',
        runtimeLabel: 'Antigravity',
        reason: 'permission-mode',
        ...(recovery ? { recovery } : {}),
      },
    );
    const RECOVERY = {
      action: 'use-native-permissions',
      sessionId: 'sess-1',
      lifecycleRevision: 'rev-1',
      expectedPermissionMode: null,
      expectedSandboxMode: null,
      expectedNativeRuntimeConsent: null,
    };

    it('asks before moving the chat to the agent\'s own permissions, and sends what the Control UI sends', async () => {
      const rpc = vi.fn()
        .mockRejectedValueOnce(restricted(RECOVERY))
        .mockResolvedValueOnce({ ok: true });
      openRoom(rpc);
      const { result } = await loadedHook();

      await act(async () => {
        await result.current.handleModelChange(NEON.id);
      });

      expect(result.current.nativePermissionsPrompt).toEqual({
        title: 'Use Antigravity’s native permissions?',
        message: expect.stringContaining('Antigravity can’t enforce this session’s current execution permissions.'),
        confirmLabel: 'Continue for this chat',
      });
      expect(result.current.selectedModel).toBe('primary');
      expect(httpPatches).toBe(0);

      await act(async () => {
        await result.current.confirmNativePermissions();
      });

      expect(rpc).toHaveBeenLastCalledWith('sessions.patch', {
        key: ROOM,
        model: NEON.id,
        agentRuntime: 'acp-antigravity',
        nativeRuntimeConsent: 'acp-antigravity',
        sandboxMode: 'off',
        permissionMode: 'full',
        expectedSessionId: 'sess-1',
        expectedLifecycleRevision: 'rev-1',
        expectedPermissionMode: null,
        expectedSandboxMode: null,
        expectedNativeRuntimeConsent: null,
      });
      expect(result.current.nativePermissionsPrompt).toBeNull();
      expect(result.current.selectedModel).toBe(NEON.id);
      expect(sessionContext.updateSession).toHaveBeenCalledWith(ROOM, { model: NEON.id });
    });

    it('keeps the chat as it is when the operator declines, and says why', async () => {
      const rpc = vi.fn().mockRejectedValueOnce(restricted(RECOVERY));
      openRoom(rpc);
      const { result } = await loadedHook();
      await act(async () => {
        await result.current.handleModelChange(NEON.id);
      });

      act(() => {
        result.current.declineNativePermissions();
      });

      expect(rpc).toHaveBeenCalledTimes(1);
      expect(result.current.nativePermissionsPrompt).toBeNull();
      expect(result.current.selectedModel).toBe('primary');
      expect(result.current.uiError).toBe(
        'Antigravity can’t enforce this session’s current execution permissions. Choose another model to keep this chat\'s current execution restrictions.',
      );
    });

    it('says why without asking when the gateway offers no way out', async () => {
      const rpc = vi.fn().mockRejectedValueOnce(restricted());
      openRoom(rpc);
      const { result } = await loadedHook();

      await act(async () => {
        await result.current.handleModelChange(NEON.id);
      });

      expect(result.current.nativePermissionsPrompt).toBeNull();
      expect(result.current.uiError).toBe(
        'Antigravity can’t enforce this session’s current execution permissions. Choose another model to keep this chat\'s current execution restrictions.',
      );
    });

    it('unlocks immediately when confirmNativePermissions fails', async () => {
      const rpc = vi.fn()
        .mockRejectedValueOnce(restricted(RECOVERY))
        .mockRejectedValueOnce(new Error('consent rejected'));
      openRoom(rpc);
      const { result, rerender } = await loadedHook();

      await act(async () => {
        await result.current.handleModelChange(NEON.id);
      });
      await act(async () => {
        await result.current.confirmNativePermissions();
      });

      expect(result.current.selectedModel).toBe('primary');
      expect(result.current.uiError).toMatch(/consent rejected/);

      // Because the lock cleared immediately on catch, a gateway update syncs without waiting 3s.
      sessionContext = {
        ...sessionContext,
        sessions: [{ key: ROOM, model: NEON_TWIN.id }],
      };
      rerender();
      expect(result.current.selectedModel).toBe(NEON_TWIN.id);
    });

    it('cancels the confirmNativePermissions unlock timer when a subsequent model pick runs', async () => {
      const rpc = vi.fn()
        .mockRejectedValueOnce(restricted(RECOVERY))
        .mockResolvedValue({ ok: true });
      openRoom(rpc);
      const { result, rerender } = await loadedHook();

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await act(async () => {
        await result.current.handleModelChange(NEON.id);
      });
      await act(async () => {
        await result.current.confirmNativePermissions();
      });
      expect(result.current.selectedModel).toBe(NEON.id);

      // 1s later, pick a second model; its own 3s confirmation timer must replace the first unlock timer.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
        await result.current.handleModelChange(NEON_TWIN.id);
      });
      expect(result.current.selectedModel).toBe(NEON_TWIN.id);

      // Advance 2.1s more (past confirmNativePermissions's 3s mark, before the second pick's 3s mark).
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_100);
      });
      sessionContext = {
        ...sessionContext,
        sessions: [{ key: ROOM, model: OPUS.id }],
      };
      rerender();
      expect(result.current.selectedModel).toBe(NEON_TWIN.id);
    });
  });

  it('keeps the old fallbacks for an ordinary model, but never falls back onto a native agent', async () => {
    const rpc = vi.fn(async (_method: string, params: Record<string, unknown>) => {
      if (params.model === NEON_TWIN.id) throw new GatewayRequestError('model not allowed: opencode-go/gemini-4-neon', 'INVALID_REQUEST');
      return { ok: true };
    });
    openRoom(rpc);
    const { result } = await loadedHook();

    await act(async () => {
      await result.current.handleModelChange(NEON_TWIN.id);
    });

    // Antigravity's model of the same name runs under its own permissions: a fallback must not
    // move the chat there unasked. The HTTP fallback still runs for the ordinary pick.
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).not.toHaveBeenCalledWith('sessions.patch', { key: ROOM, model: NEON.id });
    expect(httpPatches).toBe(1);
    expect(result.current.uiError).toBeNull();
  });

  it('does not switch to the newly created chat if the operator already moved to another room', async () => {
    let resolveCreate: (value: { key: string }) => void = () => {};
    const rpc = vi.fn(async (method: string) => {
      if (method === 'sessions.create') {
        return new Promise<{ key: string }>((resolve) => {
          resolveCreate = resolve;
        });
      }
      return { ok: true };
    });
    openRoom(rpc, { modelSelectionLocked: true });
    const { result, rerender } = await loadedHook();

    await act(async () => {
      await result.current.handleModelChange(NEON.id);
    });
    expect(result.current.newChatOffer?.model).toBe(NEON.id);

    let startPromise: Promise<void> = Promise.resolve();
    await act(async () => {
      startPromise = result.current.startNewChatOnModel();
    });

    const OTHER_ROOM = 'agent:linus:subagent:other';
    sessionContext = {
      ...sessionContext,
      currentSession: OTHER_ROOM,
      sessions: [...(sessionContext.sessions as unknown[]), { key: OTHER_ROOM, model: 'claude-opus-5-5', modelProvider: 'anthropic' }],
    };
    rerender();

    await act(async () => {
      resolveCreate({ key: 'agent:linus:subagent:created-new' });
      await startPromise;
    });

    expect(sessionContext.setCurrentSession).not.toHaveBeenCalled();
  });
});
