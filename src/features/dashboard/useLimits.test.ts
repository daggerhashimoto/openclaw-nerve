import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useLimits, type ProviderLimits } from './useLimits';

function jsonResponse(body: ProviderLimits): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
  } as Response;
}

describe('useLimits', () => {
  let visibility: DocumentVisibilityState;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    visibility = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function flush(ms = 0) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  it('pauses polling while hidden and resumes when visible again', async () => {
    fetchMock.mockImplementation(async () =>
      jsonResponse({
        available: true,
        source: 'gateway',
        windows: [{ label: '5h', used_percent: 25, left_percent: 75, resets_at_epoch: null }],
      }),
    );

    renderHook(() => useLimits());
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    visibility = 'hidden';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await flush(180_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    visibility = 'visible';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(4);

    await flush(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it('does not start polling when mounted on a hidden page', async () => {
    visibility = 'hidden';
    fetchMock.mockImplementation(async () => jsonResponse({ available: false, reason: 'no-source' }));

    renderHook(() => useLimits());
    await flush(120_000);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('aborts in-flight requests on unmount', async () => {
    const signals: AbortSignal[] = [];
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return new Promise(() => {});
    });

    const { unmount } = renderHook(() => useLimits());
    expect(signals).toHaveLength(2);
    expect(signals.every((s) => !s.aborted)).toBe(true);

    unmount();
    expect(signals.every((s) => s.aborted)).toBe(true);
  });

  it('clears stale limits on reason=no-source while keeping last good limits on transient error', async () => {
    const availablePayload: ProviderLimits = {
      available: true,
      source: 'gateway',
      windows: [{ label: '5h', used_percent: 40, left_percent: 60, resets_at_epoch: null }],
    };

    fetchMock.mockImplementation(async () => jsonResponse(availablePayload));

    const { result } = renderHook(() => useLimits());
    await flush();
    expect(result.current.codexLimits?.available).toBe(true);
    expect(result.current.claudeLimits?.available).toBe(true);
    expect(result.current.codexLastChecked).not.toBeNull();
    expect(result.current.claudeLastChecked).not.toBeNull();

    // Transient error keeps the previous available limits.
    fetchMock.mockImplementation(async () =>
      jsonResponse({ available: false, reason: 'error', error: 'Gateway timeout' }),
    );
    await flush(60_000);
    expect(result.current.codexLimits?.available).toBe(true);
    expect(result.current.claudeLimits?.available).toBe(true);

    // Explicit no-source clears the stale limits and resets lastChecked.
    fetchMock.mockImplementation(async () =>
      jsonResponse({ available: false, reason: 'no-source', error: 'No source' }),
    );
    await flush(60_000);
    expect(result.current.codexLimits).toEqual({ available: false, reason: 'no-source', error: 'No source' });
    expect(result.current.claudeLimits).toEqual({ available: false, reason: 'no-source', error: 'No source' });
    expect(result.current.codexLastChecked).toBeNull();
    expect(result.current.claudeLastChecked).toBeNull();
  });
});
