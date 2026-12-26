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

import { buildModelCatalogUiError, buildSelectableModelList, type GatewayModelInfo, useModelEffort } from './useModelEffort';

const CONFIGURED_MODELS: GatewayModelInfo[] = [
  { id: 'zai/glm-4.7', label: 'glm-4.7', provider: 'zai', role: 'primary' },
  { id: 'ollama/qwen2.5:7b-instruct-q5_K_M', label: 'qwen-local', provider: 'ollama', role: 'fallback' },
];

function jsonResponse(data: unknown, init: { ok?: boolean; status?: number } = {}) {
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    json: async () => data,
  };
}

describe('buildSelectableModelList', () => {
  it('returns configured models unchanged when available', () => {
    expect(buildSelectableModelList(CONFIGURED_MODELS, null)).toEqual(CONFIGURED_MODELS);
  });

  it('returns no fake fallback models when configured catalog is empty', () => {
    expect(buildSelectableModelList([], null)).toEqual([]);
  });

  it('appends the current active model when it is missing from the configured catalog', () => {
    expect(buildSelectableModelList(CONFIGURED_MODELS, 'openrouter/xiaomi/mimo-v2-pro')).toEqual([
      ...CONFIGURED_MODELS,
      { id: 'openrouter/xiaomi/mimo-v2-pro', label: 'xiaomi/mimo-v2-pro', provider: 'openrouter' },
    ]);
  });

  it('does not append a phantom model when a configured option already has the same base name', () => {
    const models: GatewayModelInfo[] = [
      { id: 'openai/gpt-5.4', label: 'gpt-5.4', provider: 'openai' },
    ];

    expect(buildSelectableModelList(models, 'openai-codex/gpt-5.4')).toEqual(models);
  });
});

describe('useModelEffort', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    localStorage.clear();
    vi.clearAllMocks();

    mockUseGateway.mockReturnValue({
      rpc: vi.fn(),
      connectionState: 'connected',
      model: 'zai/glm-4.7',
      thinking: 'medium',
    });

    mockUseSessionContext.mockReturnValue({
      currentSession: 'agent:main:subagent:preview-run',
      sessions: [
        { key: 'agent:main:main', model: 'zai/glm-4.7' },
        { key: 'agent:main:subagent:preview-run', model: 'openrouter/xiaomi/mimo-v2-pro' },
      ],
      updateSession: vi.fn(),
      refreshSessions: vi.fn().mockResolvedValue(undefined),
    });

    globalThis.fetch = vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url.split('?')[0] === '/api/gateway/models') {
        return Promise.resolve(jsonResponse({ models: CONFIGURED_MODELS, error: null }));
      }
      if (url.startsWith('/api/gateway/session-info?sessionKey=')) {
        return Promise.resolve(jsonResponse({}));
      }
      if (url.startsWith('/api/sessions/runtime?sessionKey=')) {
        return Promise.resolve(jsonResponse({ ok: true, model: null, thinking: null, missing: true }));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('keeps the inherited model when a Hermes transcript still names its first model', async () => {
    const key = 'agent:hermes:main';
    mockUseSessionContext.mockReturnValue({
      currentSession: key, sessions: [{ key, modelInherited: true }],
      updateSession: vi.fn(), refreshSessions: vi.fn(),
    });
    const request = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url: string | URL | Request) =>
      String(url).startsWith('/api/sessions/runtime?')
        ? jsonResponse({ ok: true, model: CONFIGURED_MODELS[1].id })
        : request(url)) as typeof globalThis.fetch;
    const { result } = renderHook(() => useModelEffort());
    await waitFor(() => expect(result.current.modelOptions).toHaveLength(3));
    expect(result.current.selectedModel).toBe('primary');
  });

  it('keeps the current session model visible when the gateway context model belongs to a different session', async () => {
    const { result } = renderHook(() => useModelEffort());

    await waitFor(() => {
      expect(result.current.selectedModel).toBe('openrouter/xiaomi/mimo-v2-pro');
    });

    await waitFor(() => {
      expect(result.current.modelOptions.map((option) => option.value)).toContain('openrouter/xiaomi/mimo-v2-pro');
    });

    expect(result.current.modelOptions).toMatchObject([
      { value: 'primary', label: 'Zai - glm-4.7 (primary)' },
      { value: 'zai/glm-4.7', label: 'Zai - glm-4.7' },
      { value: 'ollama/qwen2.5:7b-instruct-q5_K_M', label: 'Ollama - qwen-local' },
      { value: 'openrouter/xiaomi/mimo-v2-pro', label: 'Openrouter - xiaomi/mimo-v2-pro' },
    ]);
  });

  it('shows the model of a row kept over a dropped line and changes nothing until it is listed again', async () => {
    const rpc = vi.fn();
    const row = { key: 'agent:main:main', model: 'openrouter/xiaomi/mimo-v2-pro' };
    mockUseGateway.mockReturnValue({ rpc, connectionState: 'connected', model: '--', thinking: '--' });
    mockUseSessionContext.mockReturnValue({ currentSession: 'agent:main:main', sessions: [row], sessionsStale: true, updateSession: vi.fn() });
    const { result } = renderHook(() => useModelEffort());
    await waitFor(() => expect(result.current.modelOptions.length).toBeGreaterThan(1));
    expect(result.current.selectedModel).toBe('openrouter/xiaomi/mimo-v2-pro');
    expect(result.current.controlsDisabled).toBe(true);
    await act(async () => {
      await result.current.handleModelChange('zai/glm-4.7');
      await result.current.handleEffortChange('high');
    });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('keeps inherited effort selected while displaying the effective default value', async () => {
    mockUseGateway.mockReturnValue({
      rpc: vi.fn(),
      connectionState: 'connected',
      model: 'zai/glm-4.7',
      thinking: 'medium',
    });

    mockUseSessionContext.mockReturnValue({
      currentSession: 'agent:main:main',
      sessions: [
        { key: 'agent:main:main', model: 'openai-codex/gpt-5.4', thinking: 'medium' },
      ],
      updateSession: vi.fn(),
    });

    globalThis.fetch = vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url.split('?')[0] === '/api/gateway/models') {
        return Promise.resolve(jsonResponse({
          models: [
            { id: 'openai/gpt-5.4', label: 'gpt-5.4', provider: 'openai', role: 'primary' },
            { id: 'zai/glm-4.7', label: 'glm-4.7', provider: 'zai', role: 'fallback' },
          ],
          error: null,
        }));
      }
      if (url.startsWith('/api/gateway/session-info?sessionKey=')) {
        return Promise.resolve(jsonResponse({}));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof globalThis.fetch;

    const { result } = renderHook(() => useModelEffort());

    await waitFor(() => {
      expect(result.current.selectedModel).toBe('primary');
      expect(result.current.selectedEffort).toBe('thinkingDefault');
      expect(result.current.selectedEffortLabel).toBe('medium');
      expect(result.current.effortOptions[0]).toEqual({ value: 'thinkingDefault', label: 'medium (default)' });
    });
  });

  it('keeps inherited adaptive effort selected while displaying the effective default value', async () => {
    mockUseGateway.mockReturnValue({
      rpc: vi.fn(),
      connectionState: 'connected',
      model: 'zai/glm-4.7',
      thinking: 'adaptive',
    });

    mockUseSessionContext.mockReturnValue({
      currentSession: 'agent:main:main',
      sessions: [
        { key: 'agent:main:main', model: 'openai-codex/gpt-5.4', thinking: 'adaptive' },
      ],
      updateSession: vi.fn(),
    });

    globalThis.fetch = vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url.split('?')[0] === '/api/gateway/models') {
        return Promise.resolve(jsonResponse({
          models: [
            { id: 'openai/gpt-5.4', label: 'gpt-5.4', provider: 'openai', role: 'primary' },
            { id: 'zai/glm-4.7', label: 'glm-4.7', provider: 'zai', role: 'fallback' },
          ],
          error: null,
        }));
      }
      if (url.startsWith('/api/gateway/session-info?sessionKey=')) {
        return Promise.resolve(jsonResponse({}));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof globalThis.fetch;

    const { result } = renderHook(() => useModelEffort());

    await waitFor(() => {
      expect(result.current.selectedModel).toBe('primary');
      expect(result.current.selectedEffort).toBe('thinkingDefault');
      expect(result.current.selectedEffortLabel).toBe('adaptive');
      expect(result.current.effortOptions[0]).toEqual({ value: 'thinkingDefault', label: 'adaptive (default)' });
      expect(result.current.effortOptions).toContainEqual({ value: 'adaptive', label: 'adaptive' });
    });
  });

  it('uses transcript runtime defaults to label inherited effort when session summaries omit thinking', async () => {
    mockUseGateway.mockReturnValue({
      rpc: vi.fn(),
      connectionState: 'connected',
      model: 'zai/glm-4.7',
      thinking: '--',
    });

    mockUseSessionContext.mockReturnValue({
      currentSession: 'agent:smoke257:main',
      sessions: [
        { key: 'agent:smoke257:main', id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', model: 'zai/glm-4.7' },
      ],
      updateSession: vi.fn(),
    });

    globalThis.fetch = vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url.split('?')[0] === '/api/gateway/models') {
        return Promise.resolve(jsonResponse({ models: CONFIGURED_MODELS, error: null }));
      }
      if (url === '/api/gateway/session-info?sessionKey=agent%3Asmoke257%3Amain') {
        return Promise.resolve(jsonResponse({}));
      }
      if (url === '/api/sessions/runtime?sessionKey=agent%3Asmoke257%3Amain') {
        return Promise.resolve(jsonResponse({ ok: true, model: 'openai-codex/gpt-5.4', thinking: 'medium', missing: false }));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof globalThis.fetch;

    const { result } = renderHook(() => useModelEffort());

    await waitFor(() => {
      expect(result.current.selectedEffort).toBe('thinkingDefault');
      expect(result.current.selectedEffortLabel).toBe('medium');
      expect(result.current.effortOptions[0]).toEqual({ value: 'thinkingDefault', label: 'medium (default)' });
    });
  });

  it('preserves explicit effort overrides when present', async () => {
    mockUseSessionContext.mockReturnValue({
      currentSession: 'agent:main:subagent:explicit',
      sessions: [
        { key: 'agent:main:main', model: 'zai/glm-4.7' },
        { key: 'agent:main:subagent:explicit', model: 'zai/glm-4.7', thinking: 'medium', thinkingLevel: 'high' },
      ],
      updateSession: vi.fn(),
    });

    const { result } = renderHook(() => useModelEffort());

    await waitFor(() => {
      expect(result.current.selectedModel).toBe('primary');
      expect(result.current.selectedEffort).toBe('high');
      expect(result.current.selectedEffortLabel).toBe('high');
    });
  });

  it('preserves explicit adaptive effort overrides when present', async () => {
    mockUseSessionContext.mockReturnValue({
      currentSession: 'agent:main:subagent:explicit-adaptive',
      sessions: [
        { key: 'agent:main:main', model: 'zai/glm-4.7' },
        { key: 'agent:main:subagent:explicit-adaptive', model: 'zai/glm-4.7', thinking: 'medium', thinkingLevel: 'adaptive' },
      ],
      updateSession: vi.fn(),
    });

    const { result } = renderHook(() => useModelEffort());

    await waitFor(() => {
      expect(result.current.selectedModel).toBe('primary');
      expect(result.current.selectedEffort).toBe('adaptive');
      expect(result.current.selectedEffortLabel).toBe('adaptive');
    });
  });

  it('saves persistent as an explicit override and restores it over a stale default on reload', async () => {
    const key = 'agent:main:main';
    const model = 'openai/gpt-6.3-astra';
    const thinkingOptions = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
    const row = {
      key, model, thinkingDefault: 'ultra', thinkingOptions,
      thinkingLevels: thinkingOptions.map((id) => ({ id, label: id })),
    };
    const rpc = vi.fn().mockResolvedValue({ ok: true });
    const updateSession = vi.fn();
    mockUseGateway.mockReturnValue({ rpc, connectionState: 'connected', model, thinking: 'ultra' });
    mockUseSessionContext.mockReturnValue({ currentSession: key, sessions: [row], updateSession });

    const first = renderHook(() => useModelEffort());
    expect(first.result.current.selectedEffort).toBe('thinkingDefault');
    expect(first.result.current.selectedEffortLabel).toBe('ultra');
    expect(first.result.current.effortOptions.map((option) => option.value)).toEqual(['thinkingDefault', ...thinkingOptions]);
    await act(async () => { await first.result.current.handleEffortChange('persistent'); });
    expect(rpc).toHaveBeenCalledWith('sessions.patch', { key, thinkingLevel: 'persistent' });
    expect(updateSession).toHaveBeenCalledWith(key, { thinkingLevel: 'persistent' });
    expect(first.result.current.selectedEffortLabel).toBe('persistent');
    expect(localStorage.getItem(`oc-effort-${key}`)).toBe('persistent');
    first.unmount();

    localStorage.setItem(`oc-effort-${key}`, 'thinkingDefault');
    mockUseSessionContext.mockReturnValue({
      currentSession: key, sessions: [{ ...row, thinkingLevel: 'persistent' }], updateSession,
    });
    const { result } = renderHook(() => useModelEffort());
    await waitFor(() => expect(result.current.selectedEffort).toBe('persistent'));
    expect(result.current.selectedEffortLabel).toBe('persistent');
    expect(result.current.effortOptions[0]).toEqual({ value: 'thinkingDefault', label: 'ultra (default)' });
    expect(localStorage.getItem(`oc-effort-${key}`)).toBe('persistent');
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it('ignores a stale persistent pick and an unknown override on a model without persistent', async () => {
    const key = 'agent:main:main';
    localStorage.setItem(`oc-effort-${key}`, 'persistent');
    mockUseSessionContext.mockReturnValue({
      currentSession: key,
      sessions: [{ key, thinkingDefault: 'high', thinkingLevel: 'turbo', thinkingOptions: ['low', 'high'] }],
      updateSession: vi.fn(),
    });

    const { result } = renderHook(() => useModelEffort());
    await waitFor(() => expect(result.current.selectedEffort).toBe('thinkingDefault'));
    expect(result.current.selectedEffortLabel).toBe('high');
    expect(result.current.effortOptions.map((option) => option.value)).toEqual(['thinkingDefault', 'low', 'high']);
  });

  it('lists only the thinking levels the gateway reports for the session model', async () => {
    mockUseSessionContext.mockReturnValue({
      currentSession: 'agent:linus:main',
      sessions: [
        {
          key: 'agent:linus:main',
          model: 'opencode-go/deepseek-v4.1-flash',
          thinkingLevel: 'high',
          thinkingDefault: 'high',
          thinkingLevels: [
            { id: 'off', label: 'off' },
            { id: 'low', label: 'low' },
            { id: 'high', label: 'high' },
            { id: 'max', label: 'max' },
            { id: 'ultra', label: 'ultra' },
          ],
          thinkingOptions: ['off', 'low', 'high', 'max', 'ultra'],
        },
      ],
      updateSession: vi.fn(),
    });

    const { result } = renderHook(() => useModelEffort());

    await waitFor(() => {
      expect(result.current.selectedEffort).toBe('high');
    });

    expect(result.current.selectedEffortLabel).toBe('high');
    expect(result.current.effortOptions).toEqual([
      { value: 'thinkingDefault', label: 'high (default)' },
      { value: 'off', label: 'off' },
      { value: 'low', label: 'low' },
      { value: 'high', label: 'high' },
      { value: 'max', label: 'max' },
      { value: 'ultra', label: 'ultra' },
    ]);
  });

  it('falls back to thinkingOptions when a gateway row omits thinkingLevels', async () => {
    mockUseSessionContext.mockReturnValue({
      currentSession: 'agent:linus:main',
      sessions: [
        {
          key: 'agent:linus:main',
          model: 'opencode-go/deepseek-v4.1-flash',
          thinkingDefault: 'high',
          thinkingOptions: ['off', 'low', 'high', 'max', 'ultra'],
        },
      ],
      updateSession: vi.fn(),
    });

    const { result } = renderHook(() => useModelEffort());

    await waitFor(() => {
      expect(result.current.effortOptions.map((option) => option.value)).toEqual([
        'thinkingDefault', 'off', 'low', 'high', 'max', 'ultra',
      ]);
    });
  });

  it('sends max and ultra as real thinking overrides', async () => {
    const rpc = vi.fn().mockResolvedValue({ ok: true });
    const updateSession = vi.fn();

    mockUseGateway.mockReturnValue({
      rpc,
      connectionState: 'connected',
      model: 'opencode-go/deepseek-v4.1-flash',
      thinking: 'high',
    });

    mockUseSessionContext.mockReturnValue({
      currentSession: 'agent:linus:main',
      sessions: [
        {
          key: 'agent:linus:main',
          model: 'opencode-go/deepseek-v4.1-flash',
          thinkingLevel: 'high',
          thinkingDefault: 'high',
          thinkingLevels: [
            { id: 'off', label: 'off' },
            { id: 'low', label: 'low' },
            { id: 'high', label: 'high' },
            { id: 'max', label: 'max' },
            { id: 'ultra', label: 'ultra' },
          ],
        },
      ],
      updateSession,
    });

    const { result } = renderHook(() => useModelEffort());

    await waitFor(() => {
      expect(result.current.selectedEffort).toBe('high');
    });

    await act(async () => {
      await result.current.handleEffortChange('ultra');
    });

    expect(rpc).toHaveBeenCalledWith('sessions.patch', { key: 'agent:linus:main', thinkingLevel: 'ultra' });
    expect(updateSession).toHaveBeenCalledWith('agent:linus:main', { thinkingLevel: 'ultra' });
  });

  it('sends explicit off as a real thinking override instead of collapsing it to inherited default', async () => {
    const rpc = vi.fn().mockResolvedValue({ ok: true });
    const updateSession = vi.fn();

    mockUseGateway.mockReturnValue({
      rpc,
      connectionState: 'connected',
      model: 'zai/glm-4.7',
      thinking: 'medium',
    });

    mockUseSessionContext.mockReturnValue({
      currentSession: 'agent:main:main',
      sessions: [
        { key: 'agent:main:main', model: 'zai/glm-4.7', thinking: 'medium' },
      ],
      updateSession,
    });

    const { result } = renderHook(() => useModelEffort());

    await waitFor(() => {
      expect(result.current.selectedEffort).toBe('thinkingDefault');
    });

    await act(async () => {
      await result.current.handleEffortChange('off');
    });

    expect(rpc).toHaveBeenCalledWith('sessions.patch', { key: 'agent:main:main', thinkingLevel: 'off' });
    expect(updateSession).toHaveBeenCalledWith('agent:main:main', { thinkingLevel: 'off' });
  });

  it('omits thinking overrides when the inherited default option is selected', async () => {
    const rpc = vi.fn().mockResolvedValue({ ok: true });
    const updateSession = vi.fn();

    mockUseGateway.mockReturnValue({
      rpc,
      connectionState: 'connected',
      model: 'zai/glm-4.7',
      thinking: 'adaptive',
    });

    mockUseSessionContext.mockReturnValue({
      currentSession: 'agent:main:main',
      sessions: [
        { key: 'agent:main:main', model: 'zai/glm-4.7', thinking: 'adaptive', thinkingLevel: 'off' },
      ],
      updateSession,
    });

    const { result } = renderHook(() => useModelEffort());

    await waitFor(() => {
      expect(result.current.selectedEffort).toBe('off');
    });

    await act(async () => {
      await result.current.handleEffortChange('thinkingDefault');
    });

    expect(rpc).toHaveBeenCalledWith('sessions.patch', { key: 'agent:main:main', thinkingLevel: null });
    expect(updateSession).toHaveBeenCalledWith('agent:main:main', { thinkingLevel: undefined });
  });

  describe('readable inherited effort label', () => {
    const TELEGRAM_SESSION = 'agent:main:telegram:direct:424242';

    function useTelegramSession(row: Record<string, unknown>, gatewayThinking = '--', updateSession = vi.fn()) {
      mockUseGateway.mockReturnValue({
        rpc: vi.fn().mockResolvedValue({ ok: true }),
        connectionState: 'connected',
        model: 'zai/glm-4.7',
        thinking: gatewayThinking,
      });
      mockUseSessionContext.mockReturnValue({
        currentSession: TELEGRAM_SESSION,
        sessions: [{ key: TELEGRAM_SESSION, model: 'zai/glm-4.7', ...row }],
        updateSession,
      });
    }

    it('shows "Default" on the button and in the list when nothing says what the default resolves to', async () => {
      // A direct session with no override, a gateway status without a thinking level, no
      // thinking on the row and no transcript to read one from.
      useTelegramSession({});

      const { result } = renderHook(() => useModelEffort());

      await waitFor(() => {
        expect(result.current.selectedModel).toBe('primary');
      });

      expect(result.current.selectedEffort).toBe('thinkingDefault');
      expect(result.current.selectedEffortLabel).toBe('Default');
      expect(result.current.effortOptions[0]).toEqual({ value: 'thinkingDefault', label: 'Default' });
      expect(result.current.selectedEffortLabel).toBe(result.current.effortOptions[0].label);
      for (const option of result.current.effortOptions) {
        expect(option.label).not.toContain('thinkingDefault');
      }
    });

    it('names the level the gateway reports as the session default on the row', async () => {
      useTelegramSession({ thinkingDefault: 'xhigh' });

      const { result } = renderHook(() => useModelEffort());

      await waitFor(() => {
        expect(result.current.selectedEffortLabel).toBe('xhigh');
      });

      expect(result.current.selectedEffort).toBe('thinkingDefault');
      expect(result.current.effortOptions[0]).toEqual({ value: 'thinkingDefault', label: 'xhigh (default)' });
    });

    it('does not read a row level equal to its own default as an override of the gateway default', async () => {
      useTelegramSession({ thinking: 'xhigh', thinkingDefault: 'xhigh' }, 'medium');

      const { result } = renderHook(() => useModelEffort());

      await waitFor(() => {
        expect(result.current.selectedEffortLabel).toBe('xhigh');
      });

      expect(result.current.selectedEffort).toBe('thinkingDefault');
      expect(result.current.effortOptions[0]).toEqual({ value: 'thinkingDefault', label: 'xhigh (default)' });
    });

    it('shows an explicit level as that level, whatever the default is', async () => {
      useTelegramSession({ thinkingLevel: 'low', thinkingDefault: 'xhigh' });

      const { result } = renderHook(() => useModelEffort());

      await waitFor(() => {
        expect(result.current.selectedEffort).toBe('low');
      });

      expect(result.current.selectedEffortLabel).toBe('low');
      expect(result.current.effortOptions[0]).toEqual({ value: 'thinkingDefault', label: 'xhigh (default)' });
    });

    it('goes back to the readable label when an explicit level is switched back to inherited', async () => {
      const updateSession = vi.fn();
      useTelegramSession({ thinkingLevel: 'high' }, '--', updateSession);

      const { result } = renderHook(() => useModelEffort());

      await waitFor(() => {
        expect(result.current.selectedEffort).toBe('high');
      });
      expect(result.current.selectedEffortLabel).toBe('high');

      await act(async () => {
        await result.current.handleEffortChange('thinkingDefault');
      });

      expect(result.current.selectedEffort).toBe('thinkingDefault');
      expect(result.current.selectedEffortLabel).toBe('Default');
      expect(result.current.selectedEffortLabel).toBe(result.current.effortOptions[0].label);
      expect(result.current.selectedEffortLabel).not.toContain('thinkingDefault');
    });
  });

  describe('readable inherited model label', () => {
    const TELEGRAM_SESSION = 'agent:main:telegram:direct:424242';
    const LUNA = { id: 'openai-codex/gpt-6-luna', label: 'gpt-6-luna', provider: 'openai-codex', role: 'primary' } as const;
    const QWEN = { id: 'ollama/qwen2.5:7b-instruct-q5_K_M', label: 'qwen-local', provider: 'ollama', role: 'fallback' } as const;

    function useModelSession(opts: {
      catalog: unknown[] | 'fails';
      sessionModel: string;
      rpc?: ReturnType<typeof vi.fn>;
    }) {
      mockUseGateway.mockReturnValue({
        rpc: opts.rpc ?? vi.fn().mockResolvedValue({ ok: true }),
        connectionState: 'connected',
        model: opts.sessionModel,
        thinking: '--',
      });
      mockUseSessionContext.mockReturnValue({
        currentSession: TELEGRAM_SESSION,
        sessions: [{ key: TELEGRAM_SESSION, model: opts.sessionModel }],
        updateSession: vi.fn(),
        refreshSessions: vi.fn().mockResolvedValue(undefined),
      });
      globalThis.fetch = vi.fn((input: string | URL | Request) => {
        const url = String(input);
        if (url.split('?')[0] === '/api/gateway/models') {
          return opts.catalog === 'fails'
            ? Promise.resolve(jsonResponse({}, { ok: false, status: 500 }))
            : Promise.resolve(jsonResponse({ models: opts.catalog, error: null }));
        }
        if (url.startsWith('/api/gateway/session-info?sessionKey=')) {
          return Promise.resolve(jsonResponse({}));
        }
        if (url.startsWith('/api/sessions/runtime?sessionKey=')) {
          return Promise.resolve(jsonResponse({ ok: true, model: null, thinking: null, missing: true }));
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }) as typeof globalThis.fetch;
    }

    function expectNoBarePrimary(result: { current: ReturnType<typeof useModelEffort> }) {
      expect(result.current.selectedModelLabel).not.toBe('primary');
      expect(result.current.modelOptions.map((option) => option.label)).not.toContain('primary');
    }

    it('names the primary model on the button and in the list when the catalog says which it is', async () => {
      useModelSession({ catalog: [LUNA, QWEN], sessionModel: LUNA.id });

      const { result } = renderHook(() => useModelEffort());

      await waitFor(() => {
        expect(result.current.selectedModel).toBe('primary');
      });

      expect(result.current.selectedModelLabel).toBe('Openai Codex - gpt-6-luna');
      expect(result.current.selectedModelProvider).toBe(LUNA.provider);
      expect(result.current.modelOptions[0]).toMatchObject({ value: 'primary', label: 'Openai Codex - gpt-6-luna (primary)', source: LUNA });
      // The configured entry for the same model stays beside it, under its own name.
      expect(result.current.modelOptions).toContainEqual({ value: LUNA.id, label: 'Openai Codex - gpt-6-luna', source: LUNA });
      expectNoBarePrimary(result);
    });

    it('reads "Primary" on the button and in the list while the catalog does not say which model is primary', async () => {
      useModelSession({ catalog: [QWEN], sessionModel: QWEN.id });

      const { result } = renderHook(() => useModelEffort());

      await waitFor(() => {
        expect(result.current.modelOptions).toContainEqual({ value: QWEN.id, label: 'Ollama - qwen-local', source: QWEN });
      });

      expect(result.current.modelOptions[0]).toEqual({ value: 'primary', label: 'Primary' });

      await act(async () => {
        await result.current.handleModelChange('primary');
      });

      expect(result.current.selectedModel).toBe('primary');
      expect(result.current.selectedModelLabel).toBe('Primary');
      expect(result.current.selectedModelLabel).toBe(result.current.modelOptions[0].label);
      expectNoBarePrimary(result);
    });

    it('reads "Primary" when the catalog could not be loaded at all', async () => {
      useModelSession({ catalog: 'fails', sessionModel: LUNA.id });

      const { result } = renderHook(() => useModelEffort());

      await waitFor(() => {
        expect(result.current.uiError).toBe('Could not load configured models');
      });

      expect(result.current.modelOptions[0]).toEqual({ value: 'primary', label: 'Primary' });
      expectNoBarePrimary(result);
    });

    it('reads like the inherited option while the session model is not known yet, as the select always has', async () => {
      useModelSession({ catalog: [LUNA, QWEN], sessionModel: '--' });

      const { result } = renderHook(() => useModelEffort());

      await waitFor(() => {
        expect(result.current.modelOptions[0].label).toBe('Openai Codex - gpt-6-luna (primary)');
      });

      expect(result.current.selectedModel).toBe('--');
      expect(result.current.selectedModelLabel).toBe('Openai Codex - gpt-6-luna');
      expectNoBarePrimary(result);
    });

    it('follows the selection between an explicit model and the primary, still patching the primary the same way', async () => {
      const rpc = vi.fn().mockResolvedValue({ ok: true });
      useModelSession({ catalog: [LUNA, QWEN], sessionModel: QWEN.id, rpc });

      const { result } = renderHook(() => useModelEffort());

      await waitFor(() => {
        expect(result.current.selectedModel).toBe(QWEN.id);
        expect(result.current.modelOptions[0].label).toBe('Openai Codex - gpt-6-luna (primary)');
      });
      expect(result.current.selectedModelLabel).toBe('Ollama - qwen-local');
      expectNoBarePrimary(result);

      await act(async () => {
        await result.current.handleModelChange('primary');
      });

      expect(rpc).toHaveBeenLastCalledWith('sessions.patch', { key: TELEGRAM_SESSION, model: null });
      expect(result.current.selectedModel).toBe('primary');
      expect(result.current.selectedModelLabel).toBe('Openai Codex - gpt-6-luna');
      expectNoBarePrimary(result);

      await act(async () => {
        await result.current.handleModelChange(QWEN.id);
      });

      expect(rpc).toHaveBeenLastCalledWith('sessions.patch', { key: TELEGRAM_SESSION, model: QWEN.id });
      expect(result.current.selectedModel).toBe(QWEN.id);
      expect(result.current.selectedModelLabel).toBe('Ollama - qwen-local');
      expectNoBarePrimary(result);
    });
  });

  describe('model after a switch', () => {
    const GLM = CONFIGURED_MODELS[0];
    const QWEN = CONFIGURED_MODELS[1];
    const MAIN = 'agent:main:main';
    const OTHER = 'agent:main:telegram:direct:424242';
    const SUBAGENT = 'agent:main:subagent:preview-run';

    // What /api/sessions/runtime says per session key: the model a transcript opened with.
    function stubRuntime(runtimeModels: Record<string, string | null>) {
      const runtimeCalls: string[] = [];
      globalThis.fetch = vi.fn((input: string | URL | Request) => {
        const url = String(input);
        if (url.split('?')[0] === '/api/gateway/models') {
          return Promise.resolve(jsonResponse({ models: CONFIGURED_MODELS, error: null }));
        }
        if (url.startsWith('/api/gateway/session-info?sessionKey=')) {
          return Promise.resolve(jsonResponse({}));
        }
        if (url.startsWith('/api/sessions/runtime?sessionKey=')) {
          const key = decodeURIComponent(url.split('sessionKey=')[1]);
          runtimeCalls.push(key);
          const model = runtimeModels[key] ?? null;
          return Promise.resolve(jsonResponse({ ok: true, model, thinking: null, missing: model === null }));
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }) as typeof globalThis.fetch;
      return runtimeCalls;
    }

    // The picked model is held against sync-back for a few seconds. Open the other room after that.
    afterEach(() => {
      vi.useRealTimers();
    });
    function afterPickLockExpired() {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 60_000);
    }

    // Wait until the runtime route has been asked about `key` more than `seen` times, then let its answer land.
    async function runtimeAskedAgain(runtimeCalls: string[], key: string, seen: number) {
      await waitFor(() => {
        expect(runtimeCalls.filter((asked) => asked === key).length).toBeGreaterThan(seen);
      });
      await act(async () => {});
    }

    // Session context that keeps its rows, so updateSession lands on the row as it does live.
    // With applyUpdates false the row never changes, as for a row that carries no model.
    function useRooms(rows: Array<{ key: string; model?: string; thinkingLevel?: string }>, rpc: ReturnType<typeof vi.fn>, applyUpdates = true) {
      const state = { currentSession: rows[0].key, sessions: rows.map((row) => ({ ...row })) };
      const updateSession = vi.fn((key: string, updates: Record<string, unknown>) => {
        if (!applyUpdates) return;
        state.sessions = state.sessions.map((row) => (row.key === key ? { ...row, ...updates } : row));
      });
      mockUseGateway.mockReturnValue({ rpc, connectionState: 'connected', model: GLM.id, thinking: '--' });
      const refreshSessions = vi.fn().mockResolvedValue(undefined);
      mockUseSessionContext.mockImplementation(() => ({ ...state, updateSession, refreshSessions }));
      return state;
    }

    it('shows the model the gateway row says when the transcript still opens with the old one', async () => {
      const runtimeCalls = stubRuntime({ [MAIN]: GLM.id });
      useRooms([{ key: MAIN, model: QWEN.id }], vi.fn().mockResolvedValue({ ok: true }));

      const { result } = renderHook(() => useModelEffort());

      await waitFor(() => {
        expect(runtimeCalls).toContain(MAIN);
      });
      await act(async () => {});

      expect(result.current.selectedModel).toBe(QWEN.id);
    });

    it('keeps the picked model after another room is opened and this one is reopened', async () => {
      const runtimeCalls = stubRuntime({ [MAIN]: GLM.id });
      const rpc = vi.fn().mockResolvedValue({ ok: true });
      const rooms = useRooms([{ key: MAIN, model: GLM.id }, { key: OTHER, model: GLM.id }], rpc);

      const { result, rerender } = renderHook(() => useModelEffort());

      await waitFor(() => {
        expect(result.current.selectedModel).toBe('primary');
        expect(result.current.modelOptions.map((option) => option.value)).toContain(QWEN.id);
      });
      await runtimeAskedAgain(runtimeCalls, MAIN, 0);

      await act(async () => {
        await result.current.handleModelChange(QWEN.id);
      });
      expect(rpc).toHaveBeenCalledWith('sessions.patch', { key: MAIN, model: QWEN.id });
      expect(result.current.selectedModel).toBe(QWEN.id);

      afterPickLockExpired();
      rooms.currentSession = OTHER;
      rerender();
      await waitFor(() => {
        expect(result.current.selectedModel).toBe('primary');
      });

      const askedBefore = runtimeCalls.filter((asked) => asked === MAIN).length;
      rooms.currentSession = MAIN;
      rerender();
      await runtimeAskedAgain(runtimeCalls, MAIN, askedBefore);

      expect(result.current.selectedModel).toBe(QWEN.id);
    });

    it('shows the other room\'s model on the render that opens it, even right after a pick', async () => {
      const runtimeCalls = stubRuntime({ [MAIN]: GLM.id });
      const rpc = vi.fn().mockResolvedValue({ ok: true });
      const rooms = useRooms([{ key: MAIN, model: GLM.id }, { key: OTHER, model: GLM.id }], rpc);

      const { result, rerender } = renderHook(() => useModelEffort());

      await waitFor(() => {
        expect(result.current.selectedModel).toBe('primary');
        expect(result.current.modelOptions.map((option) => option.value)).toContain(QWEN.id);
      });
      await runtimeAskedAgain(runtimeCalls, MAIN, 0);

      await act(async () => {
        await result.current.handleModelChange(QWEN.id);
      });
      expect(result.current.selectedModel).toBe(QWEN.id);

      // The pick is still held against sync-back: the other room opens inside the lock window.
      rooms.currentSession = OTHER;
      rerender();
      expect(result.current.selectedModel).toBe('primary');

      const askedBefore = runtimeCalls.filter((asked) => asked === MAIN).length;
      rooms.currentSession = MAIN;
      rerender();
      expect(result.current.selectedModel).toBe(QWEN.id);
      await runtimeAskedAgain(runtimeCalls, MAIN, askedBefore);
      expect(result.current.selectedModel).toBe(QWEN.id);
    });

    it('shows the other room\'s effort on the render that opens it, even right after a pick', async () => {
      const runtimeCalls = stubRuntime({});
      const rpc = vi.fn().mockResolvedValue({ ok: true });
      const rooms = useRooms([
        { key: MAIN, model: GLM.id, thinkingLevel: 'low' },
        { key: OTHER, model: GLM.id, thinkingLevel: 'high' },
      ], rpc);

      const { result, rerender } = renderHook(() => useModelEffort());

      await waitFor(() => {
        expect(result.current.selectedEffort).toBe('low');
      });
      await runtimeAskedAgain(runtimeCalls, MAIN, 0);

      await act(async () => {
        await result.current.handleEffortChange('medium');
      });
      expect(result.current.selectedEffort).toBe('medium');

      rooms.currentSession = OTHER;
      rerender();
      expect(result.current.selectedEffort).toBe('high');
      expect(result.current.selectedEffortLabel).toBe('high');

      rooms.currentSession = MAIN;
      rerender();
      expect(result.current.selectedEffort).toBe('medium');
    });

    it('does not put the picked model on the header of a room opened before the confirmation poll lands', async () => {
      const runtimeCalls = stubRuntime({ [MAIN]: GLM.id });
      const stubbedFetch = globalThis.fetch;
      // The gateway confirms the pick for the room it was made in.
      globalThis.fetch = vi.fn((input: string | URL | Request) => {
        if (String(input) === `/api/gateway/session-info?sessionKey=${encodeURIComponent(MAIN)}`) {
          return Promise.resolve(jsonResponse({ model: QWEN.id }));
        }
        return stubbedFetch(input);
      }) as typeof globalThis.fetch;
      const rpc = vi.fn().mockResolvedValue({ ok: true });
      const rooms = useRooms([{ key: MAIN, model: GLM.id }, { key: OTHER, model: GLM.id }], rpc);

      const { result, rerender } = renderHook(() => useModelEffort());

      await waitFor(() => {
        expect(result.current.selectedModel).toBe('primary');
        expect(result.current.modelOptions.map((option) => option.value)).toContain(QWEN.id);
      });
      await runtimeAskedAgain(runtimeCalls, MAIN, 0);

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await act(async () => {
        await result.current.handleModelChange(QWEN.id);
      });

      rooms.currentSession = OTHER;
      rerender();
      expect(result.current.selectedModel).toBe('primary');

      // The poll the pick scheduled would fire now.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(result.current.selectedModel).toBe('primary');
    });

    // The session-info requests the hook makes for `key` from now on stay pending until the returned
    // function answers them, as a gateway that is slow to reply would.
    function holdSessionInfo(key: string) {
      const stubbedFetch = globalThis.fetch;
      const pending: Array<(model?: string) => void> = [];
      globalThis.fetch = vi.fn((input: string | URL | Request) => {
        if (String(input) === `/api/gateway/session-info?sessionKey=${encodeURIComponent(key)}`) {
          return new Promise((resolve) => {
            pending.push((model) => resolve(jsonResponse(model ? { model } : {})));
          });
        }
        return stubbedFetch(input);
      }) as typeof globalThis.fetch;
      return async (model?: string) => {
        await act(async () => {
          pending.splice(0).forEach((answer) => answer(model));
          await vi.advanceTimersByTimeAsync(0);
        });
      };
    }

    it('does not put the picked model on the header of a room opened while the confirmation request is in flight', async () => {
      const runtimeCalls = stubRuntime({ [MAIN]: GLM.id });
      const rpc = vi.fn().mockResolvedValue({ ok: true });
      const rooms = useRooms([{ key: MAIN, model: GLM.id }, { key: OTHER, model: GLM.id }], rpc);

      const { result, rerender } = renderHook(() => useModelEffort());

      await waitFor(() => {
        expect(result.current.selectedModel).toBe('primary');
        expect(result.current.modelOptions.map((option) => option.value)).toContain(QWEN.id);
      });
      await runtimeAskedAgain(runtimeCalls, MAIN, 0);

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await act(async () => {
        await result.current.handleModelChange(QWEN.id);
      });
      const answerForMain = holdSessionInfo(MAIN);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });

      // The poll has fired and its request is out. The other room opens before it answers.
      rooms.currentSession = OTHER;
      rerender();
      expect(result.current.selectedModel).toBe('primary');

      await answerForMain(QWEN.id);
      expect(result.current.selectedModel).toBe('primary');

      // The other room's own sync still works.
      rooms.sessions = rooms.sessions.map((row) => (row.key === OTHER ? { ...row, model: QWEN.id } : row));
      rerender();
      expect(result.current.selectedModel).toBe(QWEN.id);
    });

    it('keeps the pick made in the room opened while an earlier room\'s confirmation request is in flight', async () => {
      const runtimeCalls = stubRuntime({ [MAIN]: GLM.id });
      const rpc = vi.fn().mockResolvedValue({ ok: true });
      const rooms = useRooms([{ key: MAIN, model: GLM.id }, { key: OTHER, model: GLM.id }], rpc);

      const { result, rerender } = renderHook(() => useModelEffort());

      await waitFor(() => {
        expect(result.current.selectedModel).toBe('primary');
        expect(result.current.modelOptions.map((option) => option.value)).toContain(QWEN.id);
      });
      await runtimeAskedAgain(runtimeCalls, MAIN, 0);

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await act(async () => {
        await result.current.handleModelChange(QWEN.id);
      });
      const answerForMain = holdSessionInfo(MAIN);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });

      rooms.currentSession = OTHER;
      rerender();
      await act(async () => {
        await result.current.handleModelChange(QWEN.id);
      });
      expect(result.current.selectedModel).toBe(QWEN.id);

      // The first room's answer comes back and says nothing about the other room's pick.
      await answerForMain();

      // The other room's pick is still held against a stale poll.
      rooms.sessions = rooms.sessions.map((row) => (row.key === OTHER ? { ...row, model: GLM.id } : row));
      rerender();
      expect(result.current.selectedModel).toBe(QWEN.id);
    });

    it('does not put the picked model on the header of a room opened while the pick is still being patched', async () => {
      const runtimeCalls = stubRuntime({ [MAIN]: GLM.id });
      let finishPatch: () => void = () => {};
      const rpc = vi.fn(() => new Promise((resolve) => { finishPatch = () => resolve({ ok: true }); }));
      const rooms = useRooms([{ key: MAIN, model: GLM.id }, { key: OTHER, model: GLM.id }], rpc);

      const { result, rerender } = renderHook(() => useModelEffort());

      await waitFor(() => {
        expect(result.current.selectedModel).toBe('primary');
        expect(result.current.modelOptions.map((option) => option.value)).toContain(QWEN.id);
      });
      await runtimeAskedAgain(runtimeCalls, MAIN, 0);

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      let pick: Promise<void> = Promise.resolve();
      await act(async () => {
        pick = result.current.handleModelChange(QWEN.id);
      });

      rooms.currentSession = OTHER;
      rerender();
      expect(result.current.selectedModel).toBe('primary');

      const answerForMain = holdSessionInfo(MAIN);
      await act(async () => {
        finishPatch();
        await pick;
        await vi.advanceTimersByTimeAsync(3_000);
      });
      await answerForMain(QWEN.id);
      expect(result.current.selectedModel).toBe('primary');
    });

    it('does not roll back the header of a room opened before a failed pick answers', async () => {
      stubRuntime({ [MAIN]: GLM.id, [OTHER]: QWEN.id });
      let failPatch: () => void = () => {};
      const rpc = vi.fn(() => new Promise((_resolve, reject) => { failPatch = () => reject(new Error('gateway down')); }));
      const rooms = useRooms([{ key: MAIN, model: GLM.id }, { key: OTHER, model: QWEN.id }], rpc);

      const { result, rerender } = renderHook(() => useModelEffort());

      await waitFor(() => {
        expect(result.current.selectedModel).toBe('primary');
        expect(result.current.modelOptions.map((option) => option.value)).toContain(QWEN.id);
      });

      let pick: Promise<void> = Promise.resolve();
      await act(async () => {
        pick = result.current.handleModelChange(QWEN.id);
      });

      rooms.currentSession = OTHER;
      rerender();
      await waitFor(() => {
        expect(result.current.selectedModel).toBe(QWEN.id);
      });

      // Every attempt fails (the HTTP fallback is not stubbed), after the room changed.
      await act(async () => {
        failPatch();
        await pick;
      });
      expect(result.current.selectedModel).toBe(QWEN.id);
    });

    it('does not roll back effort or show an error in a room opened while an earlier effort patch fails', async () => {
      stubRuntime({ [MAIN]: GLM.id, [OTHER]: QWEN.id });
      let failFirst: () => void = () => {};
      const rpc = vi.fn()
        .mockImplementationOnce(() => new Promise((_resolve, reject) => { failFirst = () => reject(new Error('effort failed')); }))
        .mockRejectedValueOnce(new Error('effort retry failed'));
      const rooms = useRooms([
        { key: MAIN, model: GLM.id, thinkingLevel: 'low' },
        { key: OTHER, model: QWEN.id, thinkingLevel: 'high' },
      ], rpc);

      const { result, rerender } = renderHook(() => useModelEffort());
      await waitFor(() => {
        expect(result.current.selectedEffort).toBe('low');
      });

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      let changePromise: Promise<void> = Promise.resolve();
      await act(async () => {
        changePromise = result.current.handleEffortChange('medium');
      });
      expect(result.current.selectedEffort).toBe('medium');

      // Switch rooms while MAIN's effort patch is in flight
      rooms.currentSession = OTHER;
      rerender();
      expect(result.current.selectedEffort).toBe('high');

      await act(async () => {
        failFirst();
        await vi.advanceTimersByTimeAsync(1_100);
        await changePromise;
      });

      // OTHER's effort and error state must remain untouched
      expect(result.current.selectedEffort).toBe('high');
      expect(result.current.uiError).toBeNull();
    });

    it('clears the 3s effort unlock timer when switching rooms so it does not unlock the new room', async () => {
      stubRuntime({ [MAIN]: GLM.id, [OTHER]: QWEN.id });
      const rpc = vi.fn().mockResolvedValue({ ok: true });
      const rooms = useRooms([
        { key: MAIN, model: GLM.id, thinkingLevel: 'low' },
        { key: OTHER, model: QWEN.id, thinkingLevel: 'low' },
      ], rpc);

      const { result, rerender } = renderHook(() => useModelEffort());
      await waitFor(() => {
        expect(result.current.selectedEffort).toBe('low');
      });

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await act(async () => {
        await result.current.handleEffortChange('high');
      });

      // Switch to OTHER at 1s and start a new effort change there
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      rooms.currentSession = OTHER;
      rerender();
      await act(async () => {
        await result.current.handleEffortChange('medium');
      });
      // Commit OTHER's optimistic session update so prevEffortSource records OTHER:medium
      // and the later stale OTHER:low poll must pass through the lock check.
      rerender();
      expect(result.current.selectedEffort).toBe('medium');

      // Advance past MAIN's 3s mark (2.1s more = 3.1s since MAIN's pick, 2.1s since OTHER's pick)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_100);
      });

      // Stale poll on OTHER must still be blocked by OTHER's own optimistic lock
      rooms.sessions = rooms.sessions.map((row) => (row.key === OTHER ? { ...row, thinkingLevel: 'low' } : row));
      rerender();
      expect(result.current.selectedEffort).toBe('medium');
    });

    it('never replays a busy model or effort write via WebSocket or HTTP', async () => {
      stubRuntime({ [MAIN]: GLM.id });
      const busy = new GatewayRequestError('busy', 'UNAVAILABLE', undefined, { retryable: true, retryAfterMs: 40_000 });
      const rpc = vi.fn().mockRejectedValue(busy);
      useRooms([{ key: MAIN, model: GLM.id, thinkingLevel: 'low' }], rpc);
      const { result } = renderHook(() => useModelEffort());
      await waitFor(() => expect(result.current.modelOptions).toHaveLength(3));
      await act(async () => { await result.current.handleModelChange(QWEN.id); });
      await act(async () => { await result.current.handleEffortChange('high'); });
      expect(rpc).toHaveBeenCalledTimes(2);
      expect(vi.mocked(globalThis.fetch).mock.calls.some(([url]) => String(url).includes('/session-patch'))).toBe(false);
      expect(result.current.selectedEffort).toBe('low');
    });

    it('drops a failed earlier pick instead of retrying it over a newer saved choice', async () => {
      stubRuntime({ [MAIN]: GLM.id });
      const rpc = vi.fn().mockRejectedValueOnce(new Error('busy')).mockResolvedValue({ ok: true });
      const rooms = useRooms([{ key: MAIN, model: GLM.id, thinkingLevel: 'low' }], rpc);
      const { result, rerender } = renderHook(() => useModelEffort());
      await waitFor(() => expect(result.current.selectedEffort).toBe('low'));
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      let first: Promise<void> = Promise.resolve();
      await act(async () => { first = result.current.handleEffortChange('medium'); });
      await act(async () => { await result.current.handleEffortChange('high'); });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_000);
        await first;
      });
      expect(rpc).toHaveBeenCalledTimes(2);
      expect(rooms.sessions[0].thinkingLevel).toBe('high');
      rerender();
      expect(result.current.selectedEffort).toBe('high');
      expect(result.current.uiError).toBeNull();
    });

    it('returns to the confirmed effort when both overlapping picks are refused', async () => {
      stubRuntime({ [MAIN]: GLM.id });
      const refusals: Array<() => void> = [];
      const rpc = vi.fn(() => new Promise((_, reject) => {
        refusals.push(() => reject(new GatewayRequestError('refused', 'INVALID_REQUEST')));
      }));
      useRooms([{ key: MAIN, model: GLM.id, thinkingLevel: 'low' }], rpc);
      const { result } = renderHook(() => useModelEffort());
      await waitFor(() => expect(result.current.selectedEffort).toBe('low'));
      act(() => { void result.current.handleEffortChange('medium'); });
      act(() => { void result.current.handleEffortChange('high'); });
      await act(async () => { refusals[1](); refusals[0](); });
      expect(result.current.selectedEffort).toBe('low');
    });

    it('cancels an earlier overlapping effort unlock timer before scheduling a newer one', async () => {
      stubRuntime({ [MAIN]: GLM.id });
      const resolvers: Array<() => void> = [];
      const rpc = vi.fn(() => new Promise<{ ok: boolean }>((resolve) => {
        resolvers.push(() => resolve({ ok: true }));
      }));
      const rooms = useRooms([{ key: MAIN, model: GLM.id, thinkingLevel: 'low' }], rpc);

      const { result, rerender } = renderHook(() => useModelEffort());
      await waitFor(() => {
        expect(result.current.selectedEffort).toBe('low');
      });

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

      // Start two overlapping effort picks in the same room
      let pick1: Promise<void> = Promise.resolve();
      let pick2: Promise<void> = Promise.resolve();
      await act(async () => {
        pick1 = result.current.handleEffortChange('medium');
        pick2 = result.current.handleEffortChange('high');
      });
      expect(resolvers).toHaveLength(2);
      expect(result.current.selectedEffort).toBe('high');

      // Pick 1 finishes first and schedules its 3s unlock timer
      await act(async () => {
        resolvers[0]();
        await pick1;
      });

      // 1s later, Pick 2 finishes and replaces the unlock timer with a fresh 3s timer
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
        resolvers[1]();
        await pick2;
      });
      // Commit MAIN:high into prevEffortSource so the subsequent stale MAIN:low poll
      // must actually evaluate the optimistic lock instead of short-circuiting.
      rerender();

      // Advance 2.1s more (past Pick 1's 3s mark, before Pick 2's 3s mark)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_100);
      });

      // Stale poll must still be blocked because Pick 1's timer was cleared
      rooms.sessions = rooms.sessions.map((row) => (row.key === MAIN ? { ...row, thinkingLevel: 'low' } : row));
      rerender();
      expect(result.current.selectedEffort).toBe('high');

      // Once Pick 2's own 3s unlock timer fires, sync-back resumes normally
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(result.current.selectedEffort).toBe('high');
      rooms.sessions = rooms.sessions.map((row) => (row.key === MAIN ? { ...row, thinkingLevel: 'medium' } : row));
      rerender();
      expect(result.current.selectedEffort).toBe('medium');
    });

    it('syncs a gateway model and effort change that arrived during the optimistic lock once unlocked', async () => {
      const EXTRA: GatewayModelInfo = { id: 'anthropic/claude-sonnet-5-5', label: 'claude-sonnet-5-5', provider: 'anthropic', role: 'allowed' };
      const catalog = [...CONFIGURED_MODELS, EXTRA];
      globalThis.fetch = vi.fn((input: string | URL | Request) => {
        const url = String(input);
        if (url.split('?')[0] === '/api/gateway/models') {
          return Promise.resolve(jsonResponse({ models: catalog, error: null }));
        }
        if (url.startsWith('/api/gateway/session-info?sessionKey=')) {
          return Promise.resolve(jsonResponse({}));
        }
        if (url.startsWith('/api/sessions/runtime?sessionKey=')) {
          return Promise.resolve(jsonResponse({ ok: true, model: null, thinking: null, missing: true }));
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }) as typeof globalThis.fetch;

      const rpc = vi.fn().mockResolvedValue({ ok: true });
      const rooms = useRooms([{ key: MAIN, model: GLM.id, thinkingLevel: 'low' }], rpc);
      const { result, rerender } = renderHook(() => useModelEffort());
      await waitFor(() => {
        expect(result.current.modelOptions).toHaveLength(4);
        expect(result.current.selectedModel).toBe('primary');
        expect(result.current.selectedEffort).toBe('low');
      });

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      await act(async () => {
        await result.current.handleModelChange(QWEN.id);
        await result.current.handleEffortChange('high');
      });
      expect(result.current.selectedModel).toBe(QWEN.id);
      expect(result.current.selectedEffort).toBe('high');

      // While locked, gateway polls report a different model and effort (e.g. clamped or set from another tab).
      rooms.sessions = [{ key: MAIN, model: EXTRA.id, thinkingLevel: 'medium' }];
      rerender();
      expect(result.current.selectedModel).toBe(QWEN.id);
      expect(result.current.selectedEffort).toBe('high');

      // After the lock expires, the next render with the same gateway values must sync back.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(16_000);
      });
      rerender();
      expect(result.current.selectedModel).toBe(EXTRA.id);
      expect(result.current.selectedEffort).toBe('medium');
    });

    it('does not re-fetch session info or runtime when modelOptionsList updates in the same session', async () => {
      let resolveCatalog!: (value: unknown) => void;
      let sessionInfoCalls = 0;
      let runtimeCalls = 0;
      globalThis.fetch = vi.fn((input: string | URL | Request) => {
        const url = String(input);
        if (url.split('?')[0] === '/api/gateway/models') {
          return new Promise((resolve) => {
            resolveCatalog = resolve;
          });
        }
        if (url.startsWith('/api/gateway/session-info?sessionKey=')) {
          sessionInfoCalls += 1;
          return Promise.resolve(jsonResponse({ thinking: 'medium' }));
        }
        if (url.startsWith('/api/sessions/runtime?sessionKey=')) {
          runtimeCalls += 1;
          return Promise.resolve(jsonResponse({ ok: true, model: QWEN.id, thinking: 'medium', missing: false }));
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }) as typeof globalThis.fetch;

      useRooms([{ key: SUBAGENT }], vi.fn().mockResolvedValue({ ok: true }));
      const { result } = renderHook(() => useModelEffort());

      await waitFor(() => expect(runtimeCalls).toBe(1));
      await act(async () => {
        resolveCatalog(jsonResponse({ models: CONFIGURED_MODELS, error: null }));
        await Promise.resolve();
      });
      await waitFor(() => expect(result.current.modelOptions).toHaveLength(3));
      await act(async () => {});

      expect(sessionInfoCalls).toBe(1);
      expect(runtimeCalls).toBe(1);
    });

    it('clears thinking when resetting effort to thinkingDefault so stale effective thinking does not override it', async () => {
      stubRuntime({ [MAIN]: GLM.id });
      const rpc = vi.fn().mockResolvedValue({ ok: true });
      const rooms = useRooms(
        [{ key: MAIN, model: GLM.id, thinkingLevel: 'high', thinking: 'high', thinkingDefault: 'medium' } as { key: string; model?: string; thinkingLevel?: string; thinking?: string; thinkingDefault?: string }],
        rpc,
      );
      const { result, rerender } = renderHook(() => useModelEffort());
      await waitFor(() => expect(result.current.selectedEffort).toBe('high'));

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      await act(async () => {
        await result.current.handleEffortChange('thinkingDefault');
      });
      const updated = rooms.sessions[0] as { thinkingLevel?: string; thinking?: string };
      expect(updated.thinkingLevel).toBeUndefined();
      expect(updated.thinking).toBeUndefined();

      // Advance past lock expiration and re-render with the updated session row.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_000);
      });
      rerender();
      expect(result.current.selectedEffort).toBe('thinkingDefault');
      expect(result.current.selectedEffortLabel).toBe('medium');
    });

    it('keeps an acknowledged Hermes reset even when the session report names an old model', async () => {
      const runtimeCalls = stubRuntime({ [MAIN]: QWEN.id });
      const rpc = vi.fn().mockResolvedValue({ ok: true, entry: { modelInherited: true } });
      const rooms = useRooms([{ key: MAIN, model: QWEN.id }], rpc);
      const { result } = renderHook(() => useModelEffort());
      await runtimeAskedAgain(runtimeCalls, MAIN, 0);
      await waitFor(() => expect(result.current.selectedModel).toBe(QWEN.id));
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await act(async () => { await result.current.handleModelChange('primary'); });
      // Mount already read session-info for its effort. Only a later
      // confirmation poll could replace this selection with the old model.
      vi.mocked(globalThis.fetch).mockClear();
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
      expect(rpc).toHaveBeenCalledWith('sessions.patch', { key: MAIN, model: null });
      expect(rooms.sessions[0]).toMatchObject({ modelInherited: true });
      expect(result.current.selectedModel).toBe('primary');
      expect(vi.mocked(globalThis.fetch).mock.calls.some(([url]) => String(url).startsWith('/api/gateway/session-info'))).toBe(false);
    });

    it('still lets the confirmation poll set the model of the room the pick was made in', async () => {
      const runtimeCalls = stubRuntime({ [MAIN]: GLM.id });
      const rpc = vi.fn().mockResolvedValue({ ok: true });
      useRooms([{ key: MAIN, model: GLM.id }], rpc);

      const { result } = renderHook(() => useModelEffort());

      await waitFor(() => {
        expect(result.current.selectedModel).toBe('primary');
        expect(result.current.modelOptions.map((option) => option.value)).toContain(QWEN.id);
      });
      await runtimeAskedAgain(runtimeCalls, MAIN, 0);

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await act(async () => {
        await result.current.handleModelChange(QWEN.id);
      });
      expect(result.current.selectedModel).toBe(QWEN.id);

      // The gateway says the room ended up on the primary model.
      const answerForMain = holdSessionInfo(MAIN);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      await answerForMain(GLM.id);
      expect(result.current.selectedModel).toBe('primary');
    });

    it('shows the transcript model for a subagent room whose row has none', async () => {
      const runtimeCalls = stubRuntime({ [SUBAGENT]: QWEN.id });
      useRooms([{ key: SUBAGENT }], vi.fn().mockResolvedValue({ ok: true }));

      const { result } = renderHook(() => useModelEffort());

      await waitFor(() => {
        expect(runtimeCalls).toContain(SUBAGENT);
      });
      await waitFor(() => {
        expect(result.current.selectedModel).toBe(QWEN.id);
      });
    });

    it('keeps the picked model in a subagent room whose row has no model to follow it', async () => {
      const runtimeCalls = stubRuntime({});
      const rpc = vi.fn().mockResolvedValue({ ok: true });
      const rooms = useRooms([{ key: SUBAGENT }, { key: OTHER, model: GLM.id }], rpc, false);

      const { result, rerender } = renderHook(() => useModelEffort());

      await waitFor(() => {
        expect(result.current.selectedModel).toBe('primary');
        expect(result.current.modelOptions.map((option) => option.value)).toContain(QWEN.id);
      });
      await runtimeAskedAgain(runtimeCalls, SUBAGENT, 0);

      await act(async () => {
        await result.current.handleModelChange(QWEN.id);
      });
      expect(result.current.selectedModel).toBe(QWEN.id);

      afterPickLockExpired();
      rooms.currentSession = OTHER;
      rerender();
      await waitFor(() => {
        expect(result.current.selectedModel).toBe('primary');
      });

      const askedBefore = runtimeCalls.filter((asked) => asked === SUBAGENT).length;
      rooms.currentSession = SUBAGENT;
      rerender();
      await runtimeAskedAgain(runtimeCalls, SUBAGENT, askedBefore);

      expect(result.current.selectedModel).toBe(QWEN.id);
    });

    it('keeps the picked model when the room is reopened and its transcript still opens with the old one', async () => {
      // The transcript's first model_change is the model from before the switch.
      const runtimeCalls = stubRuntime({ [SUBAGENT]: GLM.id });
      const rpc = vi.fn().mockResolvedValue({ ok: true });
      const rooms = useRooms([{ key: SUBAGENT }, { key: OTHER, model: GLM.id }], rpc, false);

      const { result, rerender } = renderHook(() => useModelEffort());

      await waitFor(() => {
        expect(result.current.selectedModel).toBe('primary');
        expect(result.current.modelOptions.map((option) => option.value)).toContain(QWEN.id);
      });
      await runtimeAskedAgain(runtimeCalls, SUBAGENT, 0);

      await act(async () => {
        await result.current.handleModelChange(QWEN.id);
      });
      expect(result.current.selectedModel).toBe(QWEN.id);

      afterPickLockExpired();
      rooms.currentSession = OTHER;
      rerender();
      await waitFor(() => {
        expect(result.current.selectedModel).toBe('primary');
      });

      const askedBefore = runtimeCalls.filter((asked) => asked === SUBAGENT).length;
      rooms.currentSession = SUBAGENT;
      rerender();
      await runtimeAskedAgain(runtimeCalls, SUBAGENT, askedBefore);

      expect(result.current.selectedModel).toBe(QWEN.id);
    });

    it('offers the picked model\'s own effort levels and default right after the pick, and keeps the pick on the button', async () => {
      stubRuntime({});
      const rpc = vi.fn().mockResolvedValue({ ok: true });
      const level = (id: string) => ({ id, label: id });
      const state = {
        currentSession: MAIN,
        sessions: [{
          key: MAIN,
          model: GLM.id,
          thinkingDefault: 'medium',
          thinkingLevels: ['off', 'low', 'medium', 'high'].map(level),
        }] as Array<Record<string, unknown>>,
      };
      // What the gateway lists once the room runs on the new model: that model's ladder and default
      const refreshSessions = vi.fn(async () => {
        state.sessions = [{
          key: MAIN,
          model: QWEN.id,
          thinkingDefault: 'high',
          thinkingLevels: ['off', 'low', 'high', 'max', 'ultra'].map(level),
        }];
      });
      const updateSession = vi.fn((key: string, updates: Record<string, unknown>) => {
        state.sessions = state.sessions.map((row) => (row.key === key ? { ...row, ...updates } : row));
      });
      mockUseGateway.mockReturnValue({ rpc, connectionState: 'connected', model: GLM.id, thinking: '--' });
      mockUseSessionContext.mockImplementation(() => ({ ...state, updateSession, refreshSessions }));

      const { result, rerender } = renderHook(() => useModelEffort());
      await waitFor(() => {
        expect(result.current.modelOptions.map((option) => option.value)).toContain(QWEN.id);
      });
      expect(result.current.effortOptions[0]).toEqual({ value: 'thinkingDefault', label: 'medium (default)' });

      await act(async () => {
        await result.current.handleModelChange(QWEN.id);
      });
      rerender();

      expect(refreshSessions).toHaveBeenCalled();
      expect(result.current.selectedModel).toBe(QWEN.id);
      expect(result.current.effortOptions).toEqual([
        { value: 'thinkingDefault', label: 'high (default)' },
        { value: 'off', label: 'off' },
        { value: 'low', label: 'low' },
        { value: 'high', label: 'high' },
        { value: 'max', label: 'max' },
        { value: 'ultra', label: 'ultra' },
      ]);
    });
  });
});

describe('useModelEffort harness labels', () => {
  const CLAUDE_CODE = { id: 'claude-cli', label: 'Claude Code' };
  const CODEX = { id: 'codex', label: 'Codex' };
  const OPENCODE_GO = { id: 'openclaw', label: 'OpenCode Go' };
  const ANTIGRAVITY = { id: 'acp-antigravity', label: 'Antigravity' };

  // The catalog as the server builds it on the VPS: the names that exist on two harnesses, and Antigravity.
  const OPUS: GatewayModelInfo = { id: 'anthropic/claude-opus-5-5', label: 'opus', alias: 'opus', name: 'Claude Opus 5.5', provider: 'anthropic', role: 'primary', runtime: CLAUDE_CODE };
  const SONNET: GatewayModelInfo = { id: 'anthropic/claude-sonnet-5-5', label: 'sonnet', alias: 'sonnet', name: 'Claude Sonnet 5.5', provider: 'anthropic', role: 'allowed', runtime: CLAUDE_CODE };
  const HAIKU_CC: GatewayModelInfo = { id: 'anthropic/claude-haiku-5-5', label: 'haiku', alias: 'haiku', name: 'Claude Haiku 5.5', provider: 'anthropic', role: 'allowed', runtime: CLAUDE_CODE };
  const HAIKU_GO: GatewayModelInfo = { id: 'opencode-go/claude-haiku-5-5', label: 'Claude Haiku 5.5', provider: 'opencode-go', role: 'allowed', runtime: OPENCODE_GO };
  const LUNA_CODEX: GatewayModelInfo = { id: 'openai/gpt-6-luna', label: 'GPT-6 Luna', provider: 'openai', role: 'allowed', runtime: CODEX };
  const LUNA_GO: GatewayModelInfo = { id: 'opencode-go/gpt-6-luna', label: 'go-gpt-6-luna', alias: 'go-gpt-6-luna', name: 'GPT-6 Luna', provider: 'opencode-go', role: 'allowed', runtime: OPENCODE_GO };
  const NEON: GatewayModelInfo = { id: 'acp-antigravity/gemini-4-neon', label: 'Gemini 4 Neon', provider: 'acp-antigravity', role: 'allowed', runtime: ANTIGRAVITY };
  const ARGON: GatewayModelInfo = { id: 'opencode-go/gemini-4-argon', label: 'Gemini 4 Argon', provider: 'opencode-go', role: 'allowed', runtime: OPENCODE_GO };
  const CATALOG = [OPUS, SONNET, HAIKU_CC, HAIKU_GO, LUNA_CODEX, LUNA_GO, NEON, ARGON];

  const ROOM = 'agent:main:main';
  let originalFetch: typeof globalThis.fetch;
  let sessionInfoModel: string | undefined;

  function openRoom(sessionModel: string, rpc = vi.fn().mockResolvedValue({ ok: true })) {
    mockUseGateway.mockReturnValue({ rpc, connectionState: 'connected', model: sessionModel, thinking: '--' });
    mockUseSessionContext.mockReturnValue({
      currentSession: ROOM,
      sessions: [{ key: ROOM, model: sessionModel }],
      updateSession: vi.fn(),
      refreshSessions: vi.fn().mockResolvedValue(undefined),
    });
    return rpc;
  }

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    localStorage.clear();
    vi.clearAllMocks();
    sessionInfoModel = undefined;
    globalThis.fetch = vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url.split('?')[0] === '/api/gateway/models') return Promise.resolve(jsonResponse({ models: CATALOG, error: null }));
      if (url.startsWith('/api/gateway/session-info?sessionKey=')) {
        return Promise.resolve(jsonResponse(sessionInfoModel ? { model: sessionInfoModel } : {}));
      }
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

  async function loadedHook(sessionModel: string, rpc?: ReturnType<typeof vi.fn>) {
    openRoom(sessionModel, rpc);
    const hook = renderHook(() => useModelEffort());
    await waitFor(() => {
      expect(hook.result.current.modelOptions.length).toBeGreaterThan(CATALOG.length);
    });
    return hook;
  }

  it('reads every option as <Harness> - <Model>, keeping aliases as a hint', async () => {
    const { result } = await loadedHook(SONNET.id);

    expect(result.current.modelOptions).toMatchObject([
      { value: 'primary', label: 'Claude Code - Claude Opus 5.5 (primary)' },
      { value: OPUS.id, label: 'Claude Code - Claude Opus 5.5 (opus)' },
      { value: SONNET.id, label: 'Claude Code - Claude Sonnet 5.5 (sonnet)' },
      { value: HAIKU_CC.id, label: 'Claude Code - Claude Haiku 5.5 (haiku)' },
      { value: HAIKU_GO.id, label: 'OpenCode Go - Claude Haiku 5.5' },
      { value: LUNA_CODEX.id, label: 'Codex - GPT-6 Luna' },
      { value: LUNA_GO.id, label: 'OpenCode Go - GPT-6 Luna (go-gpt-6-luna)' },
      { value: NEON.id, label: 'Antigravity - Gemini 4 Neon' },
      { value: ARGON.id, label: 'OpenCode Go - Gemini 4 Argon' },
    ]);
  });

  it('tells a model that would read like the inherited option apart from it, keeping the values', async () => {
    const primary: GatewayModelInfo = { id: 'opencode-go/glm-5', label: 'GLM 5', provider: 'opencode-go', role: 'primary', runtime: OPENCODE_GO };
    const lookalike: GatewayModelInfo = { id: 'opencode-go/glm-5-eu', label: 'primary', alias: 'primary', name: 'GLM 5', provider: 'opencode-go', role: 'allowed', runtime: OPENCODE_GO };
    globalThis.fetch = vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url.split('?')[0] === '/api/gateway/models') return Promise.resolve(jsonResponse({ models: [primary, lookalike], error: null }));
      if (url.startsWith('/api/gateway/session-info?sessionKey=')) return Promise.resolve(jsonResponse({}));
      if (url.startsWith('/api/sessions/runtime?sessionKey=')) {
        return Promise.resolve(jsonResponse({ ok: true, model: null, thinking: null, missing: true }));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof globalThis.fetch;
    openRoom(primary.id);

    const { result } = renderHook(() => useModelEffort());

    await waitFor(() => {
      expect(result.current.modelOptions).toHaveLength(3);
    });
    expect(result.current.modelOptions).toMatchObject([
      { value: 'primary', label: 'OpenCode Go - GLM 5 (primary)' },
      { value: primary.id, label: 'OpenCode Go - GLM 5' },
      { value: lookalike.id, label: 'OpenCode Go - GLM 5 (primary) [opencode-go/glm-5-eu]' },
    ]);
  });

  it('gives no two options the same text, though three names exist on two harnesses', async () => {
    const { result } = await loadedHook(SONNET.id);

    const texts = result.current.modelOptions.map((option) => option.label);
    expect(new Set(texts).size).toBe(texts.length);
    const values = result.current.modelOptions.map((option) => option.value);
    expect(new Set(values).size).toBe(values.length);
  });

  it('shows the harness and the model on the button, and the whole list text as its tooltip', async () => {
    const { result } = await loadedHook(LUNA_GO.id);

    await waitFor(() => {
      expect(result.current.selectedModel).toBe(LUNA_GO.id);
    });
    expect(result.current.selectedModelLabel).toBe('OpenCode Go - GPT-6 Luna');
    expect(result.current.selectedModelParts).toEqual({ harness: 'OpenCode Go', name: 'GPT-6 Luna' });
    expect(result.current.selectedModelTitle).toBe('OpenCode Go - GPT-6 Luna (go-gpt-6-luna)');
  });

  it('shows the primary model\'s harness and name on the button while the inherited option is selected', async () => {
    const { result } = await loadedHook(OPUS.id);

    await waitFor(() => {
      expect(result.current.selectedModel).toBe('primary');
    });
    expect(result.current.selectedModelLabel).toBe('Claude Code - Claude Opus 5.5');
    expect(result.current.selectedModelParts).toEqual({ harness: 'Claude Code', name: 'Claude Opus 5.5' });
    expect(result.current.selectedModelTitle).toBe('Claude Code - Claude Opus 5.5 (primary)');
  });

  it.each([
    [HAIKU_CC.id],
    [HAIKU_GO.id],
    [LUNA_CODEX.id],
    [LUNA_GO.id],
    [NEON.id],
  ])('patches the session with the exact provider/model id when %s is picked', async (id) => {
    const rpc = vi.fn().mockResolvedValue({ ok: true });
    const { result } = await loadedHook(SONNET.id, rpc);

    await act(async () => {
      await result.current.handleModelChange(id);
    });

    expect(rpc).toHaveBeenCalledWith('sessions.patch', { key: ROOM, model: id });
    expect(result.current.selectedModel).toBe(id);
  });

  it('keeps the picked twin when the confirmation poll reports it, instead of switching to its twin on the other harness', async () => {
    const { result } = await loadedHook(SONNET.id);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await act(async () => {
      await result.current.handleModelChange(HAIKU_GO.id);
    });
    sessionInfoModel = HAIKU_GO.id;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });

    expect(result.current.selectedModel).toBe(HAIKU_GO.id);
    expect(result.current.selectedModelLabel).toBe('OpenCode Go - Claude Haiku 5.5');
  });

  describe('a session row that names its model as sessions.list does, a bare id and its provider', () => {
    // What OpenClaw lists for a chat moved to OpenCode Go's Claude Haiku 5.5
    const GO_HAIKU_ROW = { model: 'claude-haiku-5-5', modelProvider: 'opencode-go' };

    it('shows the harness the session runs on, after a reload', async () => {
      mockUseGateway.mockReturnValue({ rpc: vi.fn(), connectionState: 'connected', model: SONNET.id, thinking: '--' });
      mockUseSessionContext.mockReturnValue({
        currentSession: ROOM,
        sessions: [{ key: ROOM, ...GO_HAIKU_ROW }],
        updateSession: vi.fn(),
        refreshSessions: vi.fn().mockResolvedValue(undefined),
      });

      const { result } = renderHook(() => useModelEffort());

      await waitFor(() => {
        expect(result.current.selectedModel).toBe(HAIKU_GO.id);
      });
      expect(result.current.selectedModelLabel).toBe('OpenCode Go - Claude Haiku 5.5');
    });

    it('does not read the primary model\'s twin as the inherited primary', async () => {
      globalThis.fetch = vi.fn((input: string | URL | Request) => {
        const url = String(input);
        if (url.split('?')[0] === '/api/gateway/models') {
          return Promise.resolve(jsonResponse({ models: [{ ...HAIKU_CC, role: 'primary' }, HAIKU_GO], error: null }));
        }
        if (url.startsWith('/api/gateway/session-info?sessionKey=')) return Promise.resolve(jsonResponse({}));
        if (url.startsWith('/api/sessions/runtime?sessionKey=')) {
          return Promise.resolve(jsonResponse({ ok: true, model: null, thinking: null, missing: true }));
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }) as typeof globalThis.fetch;
      mockUseGateway.mockReturnValue({ rpc: vi.fn(), connectionState: 'connected', model: HAIKU_CC.id, thinking: '--' });
      mockUseSessionContext.mockReturnValue({
        currentSession: ROOM,
        sessions: [{ key: ROOM, ...GO_HAIKU_ROW }],
        updateSession: vi.fn(),
        refreshSessions: vi.fn().mockResolvedValue(undefined),
      });

      const { result } = renderHook(() => useModelEffort());

      await waitFor(() => {
        expect(result.current.modelOptions).toHaveLength(3);
        expect(result.current.selectedModel).toBe(HAIKU_GO.id);
      });
      expect(result.current.selectedModelLabel).toBe('OpenCode Go - Claude Haiku 5.5');
    });

    it.each([
      ['with its provider', { model: 'claude-haiku-5-5', modelProvider: 'opencode-go' }],
      ['as a bare id only', { model: 'claude-haiku-5-5' }],
    ])('keeps the picked twin on the button after the gateway lists the row and the confirmation poll reports it %s', async (_how, reported) => {
      const rpc = vi.fn().mockResolvedValue({ ok: true });
      const state = { currentSession: ROOM, sessions: [{ key: ROOM, model: SONNET.id }] as Array<Record<string, unknown>> };
      const refreshSessions = vi.fn(async () => { state.sessions = [{ key: ROOM, ...GO_HAIKU_ROW }]; });
      const updateSession = vi.fn((key: string, updates: Record<string, unknown>) => {
        state.sessions = state.sessions.map((row) => (row.key === key ? { ...row, ...updates } : row));
      });
      mockUseGateway.mockReturnValue({ rpc, connectionState: 'connected', model: SONNET.id, thinking: '--' });
      mockUseSessionContext.mockImplementation(() => ({ ...state, updateSession, refreshSessions }));
      globalThis.fetch = vi.fn((input: string | URL | Request) => {
        const url = String(input);
        if (url.split('?')[0] === '/api/gateway/models') return Promise.resolve(jsonResponse({ models: CATALOG, error: null }));
        if (url.startsWith('/api/gateway/session-info?sessionKey=')) return Promise.resolve(jsonResponse(reported));
        if (url.startsWith('/api/sessions/runtime?sessionKey=')) {
          return Promise.resolve(jsonResponse({ ok: true, model: null, thinking: null, missing: true }));
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }) as typeof globalThis.fetch;
      const { result, rerender } = renderHook(() => useModelEffort());
      await waitFor(() => {
        expect(result.current.modelOptions.length).toBeGreaterThan(CATALOG.length);
      });

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await act(async () => {
        await result.current.handleModelChange(HAIKU_GO.id);
      });
      rerender();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      rerender();

      expect(result.current.selectedModel).toBe(HAIKU_GO.id);
      expect(result.current.selectedModelLabel).toBe('OpenCode Go - Claude Haiku 5.5');
    });
  });

  describe('a session that reports its model after a reload', () => {
    it('resolves a provider/model ref to that exact option, for either twin', async () => {
      const first = await loadedHook(HAIKU_GO.id);
      await waitFor(() => {
        expect(first.result.current.selectedModel).toBe(HAIKU_GO.id);
      });
      first.unmount();

      const second = await loadedHook(HAIKU_CC.id);
      await waitFor(() => {
        expect(second.result.current.selectedModel).toBe(HAIKU_CC.id);
      });
    });

    it('does not read the primary model\'s twin on another harness as the inherited primary', async () => {
      // Opus is the primary; a catalog where the primary has a twin must keep the twin its own option.
      const catalog = [
        { ...HAIKU_CC, role: 'primary' as const },
        HAIKU_GO,
      ];
      globalThis.fetch = vi.fn((input: string | URL | Request) => {
        const url = String(input);
        if (url.split('?')[0] === '/api/gateway/models') return Promise.resolve(jsonResponse({ models: catalog, error: null }));
        if (url.startsWith('/api/gateway/session-info?sessionKey=')) return Promise.resolve(jsonResponse({}));
        if (url.startsWith('/api/sessions/runtime?sessionKey=')) {
          return Promise.resolve(jsonResponse({ ok: true, model: null, thinking: null, missing: true }));
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }) as typeof globalThis.fetch;
      openRoom(HAIKU_GO.id);

      const { result } = renderHook(() => useModelEffort());

      // Until the catalog loads the session's own model stands in as an option, so wait for the
      // catalog's two rows (and the inherited option) before reading what the header settled on.
      await waitFor(() => {
        expect(result.current.modelOptions).toHaveLength(3);
      });
      await waitFor(() => {
        expect(result.current.selectedModel).toBe(HAIKU_GO.id);
        expect(result.current.selectedModelLabel).toBe('OpenCode Go - Claude Haiku 5.5');
      });
    });

    it('resolves a bare alias or catalog label to the option that carries it', async () => {
      // `label` (the alias, else the name) is still what a bare model name is matched against.
      const byAlias = await loadedHook('haiku');
      await waitFor(() => {
        expect(byAlias.result.current.selectedModel).toBe(HAIKU_CC.id);
      });
      byAlias.unmount();

      const byGoAlias = await loadedHook('go-gpt-6-luna');
      await waitFor(() => {
        expect(byGoAlias.result.current.selectedModel).toBe(LUNA_GO.id);
      });
      byGoAlias.unmount();

      const byName = await loadedHook('Claude Haiku 5.5');
      await waitFor(() => {
        expect(byName.result.current.selectedModel).toBe(HAIKU_GO.id);
      });
      byName.unmount();

      const byBareId = await loadedHook('claude-sonnet-5-5');
      await waitFor(() => {
        expect(byBareId.result.current.selectedModel).toBe(SONNET.id);
      });
    });

    it('resolves an Antigravity model to its own harness, not the same family on OpenCode Go', async () => {
      const { result } = await loadedHook(NEON.id);

      await waitFor(() => {
        expect(result.current.selectedModel).toBe(NEON.id);
      });
      expect(result.current.selectedModelLabel).toBe('Antigravity - Gemini 4 Neon');
    });
  });

  it('shows a model that is not in the catalog under its provider', async () => {
    const { result } = await loadedHook('openrouter/xiaomi/mimo-v2-pro');

    await waitFor(() => {
      expect(result.current.selectedModel).toBe('openrouter/xiaomi/mimo-v2-pro');
    });
    expect(result.current.modelOptions.at(-1)).toMatchObject({
      value: 'openrouter/xiaomi/mimo-v2-pro',
      label: 'Openrouter - xiaomi/mimo-v2-pro',
    });
  });
});

describe('buildModelCatalogUiError', () => {
  it('returns the backend error when the configured catalog is empty', () => {
    expect(buildModelCatalogUiError([], 'Could not load configured models')).toBe('Could not load configured models');
  });

  it('suppresses the backend error when configured models exist', () => {
    expect(buildModelCatalogUiError(CONFIGURED_MODELS, 'Could not load configured models')).toBeNull();
  });
});
