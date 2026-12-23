import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, render, waitFor, act } from '@testing-library/react';
import { createElement } from 'react';
import { useDashboardData } from './useDashboardData';
import type { ServerEvent } from '@/hooks/useServerEvents';

type FetchResponse = {
  ok: boolean;
  status?: number;
  json: () => Promise<unknown>;
};

function jsonResponse(data: unknown, init: { ok?: boolean; status?: number } = {}): FetchResponse {
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    json: async () => data,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let gatewayHandler: ((msg: { event: string; payload?: unknown }) => void) | undefined;
let gatewayState = 'disconnected';
const subscribeMock = vi.fn((handler: (msg: { event: string; payload?: unknown }) => void) => {
  gatewayHandler = handler;
  return () => {};
});
let sseHandler: ((event: ServerEvent) => void) | undefined;
let sseOptions: { onReconnect?: () => void } | undefined;

vi.mock('@/contexts/GatewayContext', () => ({
  useGateway: () => ({
    subscribe: subscribeMock,
    connectionState: gatewayState,
  }),
}));

vi.mock('@/hooks/useServerEvents', () => ({
  useServerEvents: (handler: (event: ServerEvent) => void, options?: { onReconnect?: () => void }) => {
    sseHandler = handler;
    sseOptions = options;
    return { connected: true, reconnectAttempts: 0 };
  },
}));

function DashboardDataRenderObserver({
  agentId,
  onFileChanged,
  emitDuringRender,
}: {
  agentId: string;
  onFileChanged?: (...args: unknown[]) => void;
  emitDuringRender?: () => void;
}) {
  useDashboardData({
    agentId,
    onFileChanged: onFileChanged as unknown as (path: string, targetAgentId: string) => void,
  });

  emitDuringRender?.();
  return null;
}

describe('useDashboardData', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    subscribeMock.mockClear();
    gatewayHandler = undefined;
    gatewayState = 'disconnected';
    sseHandler = undefined;
    sseOptions = undefined;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('reuses only the returning agent’s memories while a fresh copy is pending', async () => {
    const fresh = deferred<FetchResponse>();
    const reads = vi.fn().mockResolvedValueOnce(jsonResponse([{ type: 'item', text: 'alpha' }]))
      .mockResolvedValueOnce(jsonResponse([{ type: 'item', text: 'bravo' }])).mockReturnValueOnce(fresh.promise);
    globalThis.fetch = vi.fn(input => String(input).startsWith('/api/memories')
      ? reads() : Promise.resolve(jsonResponse({}))) as typeof globalThis.fetch;
    const { result, rerender } = renderHook((agentId: string) => useDashboardData({ agentId }), { initialProps: 'a' });
    await waitFor(() => expect(result.current.memories[0]?.text).toBe('alpha'));
    rerender('b');
    await waitFor(() => expect(result.current.memories[0]?.text).toBe('bravo'));
    rerender('a');
    expect(result.current.memories[0]?.text).toBe('alpha');
    await act(async () => { fresh.resolve(jsonResponse([{ type: 'item', text: 'updated' }])); });
    expect(result.current.memories[0]?.text).toBe('updated');
  });

  it('ignores a previous workspace callback while the new agent loads an empty list', async () => {
    const fresh = deferred<FetchResponse>();
    const reads = vi.fn().mockResolvedValueOnce(jsonResponse([])).mockReturnValueOnce(fresh.promise);
    globalThis.fetch = vi.fn(input => String(input).startsWith('/api/memories')
      ? reads() : Promise.resolve(jsonResponse({}))) as typeof globalThis.fetch;
    const { result, rerender } = renderHook((agentId: string) => useDashboardData({ agentId }), { initialProps: 'a' });
    await waitFor(() => expect(result.current.memoriesLoading).toBe(false));
    const stale = result.current.refreshMemories;
    rerender('b');
    await act(async () => { await stale(); fresh.resolve(jsonResponse([])); });
    expect(reads).toHaveBeenCalledTimes(2);
    expect(result.current.memoriesLoading).toBe(false);
  });

  it('waits for the latest read and lets a failed memory request recover', async () => {
    const first = deferred<FetchResponse>();
    const second = deferred<FetchResponse>();
    const memories = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
      .mockResolvedValueOnce(jsonResponse([]));
    globalThis.fetch = vi.fn((url) => String(url).startsWith('/api/memories')
      ? memories() : Promise.resolve(jsonResponse({}))) as typeof globalThis.fetch;
    const { result } = renderHook(() => useDashboardData({ agentId: 'alpha' }));
    act(() => { void result.current.refreshMemories(); });
    await act(async () => { first.resolve(jsonResponse([{ type: 'section', text: 'Old' }])); });
    expect(result.current.memoriesLoading).toBe(true);
    expect(result.current.memories).toEqual([]);
    await act(async () => { second.resolve(jsonResponse({}, { ok: false, status: 503 })); });
    expect(result.current.memoriesLoading).toBe(false);
    expect(result.current.memoriesFailed).toBe(true);
    await act(async () => { await result.current.refreshMemories(); });
    expect(result.current.memoriesFailed).toBe(false);
    expect(result.current.memories).toEqual([]);
  });

  it('keeps the initial memory read pending across a hidden tab without flashing an empty state', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const first = deferred<FetchResponse>();
    const second = deferred<FetchResponse>();
    const reads = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    globalThis.fetch = vi.fn(url => String(url).startsWith('/api/memories')
      ? reads() : Promise.resolve(jsonResponse({}))) as typeof fetch;
    const { result } = renderHook(() => useDashboardData({ agentId: 'alpha' }));
    visibility.mockReturnValue('hidden');
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await act(async () => { first.resolve(jsonResponse([])); });
    visibility.mockReturnValue('visible');
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(reads).toHaveBeenCalledTimes(2);
    expect(result.current.memoriesLoading).toBe(true);
    await act(async () => { second.resolve(jsonResponse([])); });
    expect(result.current.memoriesLoading).toBe(false);
  });

  it('pauses dashboard reads while hidden and refreshes the selected agent once on return', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async url => {
      calls.push(String(url));
      return Response.json(String(url).startsWith('/api/memories') ? [] : {});
    });
    renderHook(() => useDashboardData({ agentId: 'alpha', usageOpen: true }));
    act(() => { sseHandler?.({ event: 'memory.changed', data: { agentId: 'alpha' }, ts: 0 }); });
    expect(calls).toHaveLength(0);
    visibility.mockReturnValue('visible');
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(calls.filter(url => url.startsWith('/api/memories'))).toEqual(['/api/memories?agentId=alpha']);
    expect(calls.filter(url => url.startsWith('/api/tokens'))).toHaveLength(1);
  });

  it('threads scoped memory fetches and ignores stale responses from the previous agent', async () => {
    const alphaMemories = deferred<FetchResponse>();
    const bravoMemories = deferred<FetchResponse>();

    globalThis.fetch = vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith('/api/tokens')) {
        return Promise.resolve(jsonResponse({ totalTokens: 0 }));
      }
      if (url === '/api/memories?agentId=alpha') {
        return alphaMemories.promise;
      }
      if (url === '/api/memories?agentId=bravo') {
        return bravoMemories.promise;
      }
      if (url.startsWith('/api/workspace')) {
        return Promise.resolve(jsonResponse({ ok: true, files: [], remoteWorkspace: false }));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof globalThis.fetch;

    const { result, rerender } = renderHook(
      ({ agentId }) => useDashboardData({ agentId }),
      { initialProps: { agentId: 'alpha' } },
    );

    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith('/api/memories?agentId=alpha', expect.any(Object));
    });

    rerender({ agentId: 'bravo' });

    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith('/api/memories?agentId=bravo', expect.any(Object));
    });

    await act(async () => {
      bravoMemories.resolve(jsonResponse([{ type: 'section', text: 'Bravo memory' }]));
    });

    await waitFor(() => {
      expect(result.current.memories).toEqual([{ type: 'section', text: 'Bravo memory' }]);
      expect(result.current.memoriesLoading).toBe(false);
    });

    await act(async () => {
      alphaMemories.resolve(jsonResponse([{ type: 'section', text: 'Alpha memory' }]));
    });

    await waitFor(() => {
      expect(result.current.memories).toEqual([{ type: 'section', text: 'Bravo memory' }]);
    });
  });

  it('keeps usage live but defers scoped reads, including event refreshes, until there is an agent', async () => {
    gatewayState = 'connected';
    globalThis.fetch = vi.fn(async () => jsonResponse([])) as typeof fetch;
    const { result, rerender } = renderHook((agentId: string) => useDashboardData({ agentId, usageOpen: true }), { initialProps: '' });

    await act(async () => {
      sseHandler?.({ event: 'memory.changed', data: {} });
      gatewayHandler?.({ event: 'memory.stored' });
      await result.current.refreshMemories();
    });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^\/api\/tokens/), expect.any(Object));

    await act(async () => rerender('ops'));
    expect(fetch).toHaveBeenCalledWith('/api/memories?agentId=ops', expect.any(Object));
    expect(fetch).toHaveBeenCalledWith('/api/workspace?agentId=ops', expect.any(Object));
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('drops old-agent file.changed events that arrive during the workspace switch render gap', async () => {
    const alphaOnFileChanged = vi.fn();
    const bravoOnFileChanged = vi.fn();
    const tokens = deferred<FetchResponse>();
    const alphaMemories = deferred<FetchResponse>();
    const bravoMemories = deferred<FetchResponse>();

    globalThis.fetch = vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith('/api/tokens')) {
        return tokens.promise;
      }
      if (url === '/api/memories?agentId=alpha') {
        return alphaMemories.promise;
      }
      if (url === '/api/memories?agentId=bravo') {
        return bravoMemories.promise;
      }
      if (url.startsWith('/api/workspace')) {
        return Promise.resolve(jsonResponse({ ok: true, files: [], remoteWorkspace: false }));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof globalThis.fetch;

    const { rerender } = render(createElement(DashboardDataRenderObserver, {
      agentId: 'alpha',
      onFileChanged: alphaOnFileChanged,
    }));

    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith('/api/memories?agentId=alpha', expect.any(Object));
    });

    alphaOnFileChanged.mockClear();
    bravoOnFileChanged.mockClear();

    act(() => {
      rerender(createElement(DashboardDataRenderObserver, {
        agentId: 'bravo',
        onFileChanged: bravoOnFileChanged,
        emitDuringRender: () => {
          sseHandler?.({ event: 'file.changed', data: { path: 'shared.md', agentId: 'alpha' }, ts: Date.now() });
        },
      }));
    });

    expect(alphaOnFileChanged).not.toHaveBeenCalled();
    expect(bravoOnFileChanged).not.toHaveBeenCalled();
  });

  it('refreshes memories only for matching SSE agent scopes and forwards file.changed with its agent id', async () => {
    const onFileChanged = vi.fn();
    const onOtherFileChanged = vi.fn();

    globalThis.fetch = vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith('/api/tokens')) {
        return Promise.resolve(jsonResponse({ totalTokens: 0 }));
      }
      if (url === '/api/memories?agentId=alpha') {
        return Promise.resolve(jsonResponse([{ type: 'section', text: 'Alpha memory' }]));
      }
      if (url.startsWith('/api/workspace')) {
        return Promise.resolve(jsonResponse({ ok: true, files: [], remoteWorkspace: false }));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof globalThis.fetch;

    renderHook(() => useDashboardData({ agentId: 'alpha', onFileChanged, onOtherFileChanged }));

    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith('/api/memories?agentId=alpha', expect.any(Object));
    });

    const fetchMock = vi.mocked(globalThis.fetch);
    fetchMock.mockClear();
    onFileChanged.mockClear();

    act(() => {
      sseHandler?.({ event: 'memory.changed', data: { agentId: 'bravo' }, ts: Date.now() });
      sseHandler?.({ event: 'file.changed', data: { path: 'memory/2026-03-19.md', agentId: 'bravo' }, ts: 11 });
      sseHandler?.({ event: 'file.changed', data: { path: 'memory/2026-03-19.md' }, ts: Date.now() });
    });

    expect(fetchMock).not.toHaveBeenCalledWith('/api/memories?agentId=alpha', expect.any(Object));
    expect(onFileChanged).not.toHaveBeenCalled();
    // The side panel may have a file of that agent open
    expect(onOtherFileChanged.mock.calls).toEqual([['memory/2026-03-19.md', 'bravo', 11]]);

    act(() => {
      sseHandler?.({ event: 'memory.changed', data: { agentId: 'alpha' }, ts: Date.now() });
      sseHandler?.({ event: 'file.changed', data: { path: 'memory/2026-03-19.md', agentId: 'alpha' }, ts: 12 });
    });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/api/memories?agentId=alpha', expect.any(Object));
    });
    expect(onFileChanged).toHaveBeenCalledWith('memory/2026-03-19.md', 'alpha', 12);
    expect(onOtherFileChanged).toHaveBeenCalledTimes(1);
  });

  it('reads usage only while its panel shows: as it opens, every minute, and not once it is closed', async () => {
    const reads: string[] = [];
    let cost = 0;
    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (!url.startsWith('/api/tokens?')) return jsonResponse(url.startsWith('/api/memories') ? [] : {});
      reads.push(url);
      cost += 1;
      return jsonResponse({ range: '30d', totalCost: cost });
    }) as typeof globalThis.fetch;
    vi.useFakeTimers();
    try {
      const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
      const { result, rerender } = renderHook(
        (usageOpen: boolean) => useDashboardData({ agentId: 'alpha', usageOpen }),
        { initialProps: false },
      );
      await pass(5 * 60_000);
      expect(reads).toHaveLength(0);

      rerender(true);
      await pass(0);
      expect(reads).toHaveLength(1);
      expect(result.current.tokenData?.totalCost).toBe(1);
      await pass(60_000);
      expect(reads).toHaveLength(2);

      rerender(false);
      await pass(5 * 60_000);
      expect(reads).toHaveLength(2);
      // Kept for the next time the panel opens, which shows it at once and reads again.
      expect(result.current.tokenData?.totalCost).toBe(2);
      rerender(true);
      expect(result.current.tokenData?.totalCost).toBe(2);
      await pass(0);
      expect(result.current.tokenData?.totalCost).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves spend to its own poll: a finished reply or a usage event does not fetch it again', async () => {
    gatewayState = 'connected';
    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith('/api/memories')) return jsonResponse([]);
      return jsonResponse({ ok: true, files: [], remoteWorkspace: false, totalCost: 1 });
    }) as typeof globalThis.fetch;

    renderHook(() => useDashboardData({ agentId: 'alpha', usageOpen: true }));
    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith(expect.stringMatching(/^\/api\/tokens\?/), expect.any(Object));
      expect(gatewayHandler).toBeDefined();
    });

    const fetchMock = vi.mocked(globalThis.fetch);
    fetchMock.mockClear();
    vi.useFakeTimers();
    try {
      act(() => {
        gatewayHandler?.({ event: 'chat', payload: { state: 'final' } });
        gatewayHandler?.({ event: 'tokens.update' });
        gatewayHandler?.({ event: 'cost.update' });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
    } finally {
      vi.useRealTimers();
    }

    expect(fetchMock).not.toHaveBeenCalledWith(expect.stringMatching(/^\/api\/tokens/), expect.anything());
  });

  it('tells the caller when the SSE stream is back after a drop, with the latest callback', async () => {
    globalThis.fetch = vi.fn(async () => jsonResponse({ ok: true, files: [], remoteWorkspace: false })) as typeof globalThis.fetch;

    const first = vi.fn();
    const second = vi.fn();
    const { rerender } = renderHook(
      ({ onReconnect }) => useDashboardData({ agentId: 'alpha', onReconnect }),
      { initialProps: { onReconnect: first } },
    );

    rerender({ onReconnect: second });
    act(() => {
      sseOptions?.onReconnect?.();
    });

    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('asks for the last 30 days on the browser\'s calendar, and loads a new range without letting the old one land late', async () => {
    const thirty = deferred<FetchResponse>();
    const seven = deferred<FetchResponse>();

    globalThis.fetch = vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith('/api/tokens?')) {
        const params = new URL(url, 'http://localhost').searchParams;
        expect(params.get('tz')).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
        return params.get('range') === '30d' ? thirty.promise : seven.promise;
      }
      if (url.startsWith('/api/memories')) return Promise.resolve(jsonResponse([]));
      if (url.startsWith('/api/workspace')) {
        return Promise.resolve(jsonResponse({ ok: true, files: [], remoteWorkspace: false }));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof globalThis.fetch;

    const { result } = renderHook(() => useDashboardData({ agentId: 'alpha', usageOpen: true }));
    expect(result.current.tokenRange).toBe('30d');

    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith(expect.stringContaining('range=30d'), expect.any(Object));
    });

    act(() => result.current.setTokenRange('7d'));
    expect(result.current.tokenRange).toBe('7d');
    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith(expect.stringContaining('range=7d'), expect.any(Object));
    });

    await act(async () => {
      seven.resolve(jsonResponse({ range: '7d', totalCost: 7 }));
    });
    await waitFor(() => expect(result.current.tokenData?.totalCost).toBe(7));

    await act(async () => {
      thirty.resolve(jsonResponse({ range: '30d', totalCost: 30 }));
    });
    expect(result.current.tokenData?.totalCost).toBe(7);
  });

  it('leaves the numbers on screen when the range already selected is chosen again', async () => {
    const tokenCalls = vi.fn();
    globalThis.fetch = vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith('/api/tokens?')) {
        tokenCalls(url);
        return Promise.resolve(jsonResponse({ range: '30d', totalCost: 30 }));
      }
      if (url.startsWith('/api/memories')) return Promise.resolve(jsonResponse([]));
      if (url.startsWith('/api/workspace')) {
        return Promise.resolve(jsonResponse({ ok: true, files: [], remoteWorkspace: false }));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof globalThis.fetch;

    const { result } = renderHook(() => useDashboardData({ agentId: 'alpha', usageOpen: true }));
    await waitFor(() => expect(result.current.tokenData?.totalCost).toBe(30));
    const fetched = tokenCalls.mock.calls.length;

    act(() => result.current.setTokenRange('30d'));

    expect(result.current.tokenRange).toBe('30d');
    expect(result.current.tokenData?.totalCost).toBe(30);
    expect(tokenCalls).toHaveBeenCalledTimes(fetched);
  });

  it('resolves the browser time zone on every token refresh so tz changes take effect immediately', async () => {
    let activeTimeZone = 'America/New_York';
    const dtfSpy = vi.spyOn(Intl, 'DateTimeFormat').mockImplementation((() => ({
      resolvedOptions: () => ({ timeZone: activeTimeZone }),
    })) as unknown as typeof Intl.DateTimeFormat);
    const tokenUrls: string[] = [];

    global.fetch = vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith('/api/tokens?')) {
        tokenUrls.push(url);
        return Promise.resolve(jsonResponse({ range: '30d', totalCost: 12 }));
      }
      if (url.startsWith('/api/memories')) return Promise.resolve(jsonResponse([]));
      if (url.startsWith('/api/workspace')) {
        return Promise.resolve(jsonResponse({ ok: true, files: [], remoteWorkspace: false }));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof globalThis.fetch;

    try {
      const { result } = renderHook(() => useDashboardData({ agentId: 'alpha', usageOpen: true }));
      await waitFor(() => expect(tokenUrls.length).toBeGreaterThanOrEqual(1));
      expect(tokenUrls[0]).toContain('tz=America%2FNew_York');

      activeTimeZone = 'Europe/Berlin';
      await act(async () => {
        await result.current.refreshTokens();
      });
      expect(tokenUrls[tokenUrls.length - 1]).toContain('tz=Europe%2FBerlin');
    } finally {
      dtfSpy.mockRestore();
    }
  });

  it('ignores stale memory poll responses that started before a memory reconciliation event', async () => {
    let resolveStalePoll!: (res: Response) => void;
    let memoryFetchCount = 0;

    global.fetch = vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith('/api/memories')) {
        memoryFetchCount += 1;
        if (memoryFetchCount === 1) {
          return Promise.resolve(jsonResponse([{ type: 'item', text: 'item-1' }]));
        }
        return new Promise<Response>((resolve) => {
          resolveStalePoll = resolve;
        });
      }
      if (url.startsWith('/api/tokens?')) {
        return Promise.resolve(jsonResponse({ range: '7d', totalCost: 0 }));
      }
      if (url.startsWith('/api/workspace')) {
        return Promise.resolve(jsonResponse({ ok: true, files: [], remoteWorkspace: false }));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof globalThis.fetch;

    const { result } = renderHook(() => useDashboardData({ agentId: 'alpha' }));
    await waitFor(() => expect(result.current.memories).toEqual([{ type: 'item', text: 'item-1' }]));

    // Start a poll before reconciliation runs
    let stalePollPromise!: Promise<void>;
    act(() => {
      stalePollPromise = result.current.refreshMemories();
    });
    expect(memoryFetchCount).toBe(2);

    // Reconciliation completes with empty list after deleting item-1
    act(() => {
      window.dispatchEvent(new CustomEvent('nerve:memories-sync', {
        detail: { agentId: 'alpha', memories: [] },
      }));
    });
    expect(result.current.memories).toEqual([]);

    // Stale poll from before reconciliation resolves later with old data -> must be ignored
    await act(async () => {
      resolveStalePoll(jsonResponse([{ type: 'item', text: 'item-1' }]));
      await stalePollPromise;
    });
    expect(result.current.memories).toEqual([]);
  });
});
