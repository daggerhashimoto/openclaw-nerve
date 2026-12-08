import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useKanban } from './useKanban';

describe('useKanban polling', () => {
  const POLL_MS = 5_000;

  let fetchMock: ReturnType<typeof vi.fn>;
  let visibility: 'visible' | 'hidden';

  const taskCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/api/kanban/tasks')).length;

  async function advance(ms: number) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  function setVisibility(next: 'visible' | 'hidden') {
    visibility = next;
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    visibility = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    fetchMock = vi.fn(async (url: string) => {
      const body = String(url).startsWith('/api/kanban/tasks')
        ? { items: [], total: 0, limit: 200, offset: 0, hasMore: false }
        : null;
      return { ok: true, status: 200, json: async () => body };
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('loads the tasks, then asks again every 5 seconds', async () => {
    renderHook(() => useKanban());
    await advance(0);
    expect(taskCalls()).toBe(1);

    await advance(POLL_MS);
    expect(taskCalls()).toBe(2);

    await advance(POLL_MS);
    expect(taskCalls()).toBe(3);
  });

  it('loads once and asks for nothing while its view is hidden', async () => {
    renderHook(() => useKanban({ active: false }));
    await advance(0);
    expect(taskCalls()).toBe(1);

    await advance(POLL_MS * 6);
    expect(taskCalls()).toBe(1);
  });

  it('refreshes at once when its view is shown again, then polls, and stops when it is left', async () => {
    const { rerender } = renderHook(({ active }) => useKanban({ active }), { initialProps: { active: false } });
    await advance(0);
    expect(taskCalls()).toBe(1);

    rerender({ active: true });
    await advance(0);
    expect(taskCalls()).toBe(2);

    await advance(POLL_MS);
    expect(taskCalls()).toBe(3);

    rerender({ active: false });
    await advance(POLL_MS * 6);
    expect(taskCalls()).toBe(3);
  });

  it('asks for nothing while the page is hidden and refreshes when it is shown again', async () => {
    renderHook(() => useKanban());
    await advance(0);
    expect(taskCalls()).toBe(1);

    setVisibility('hidden');
    await advance(POLL_MS * 6);
    expect(taskCalls()).toBe(1);

    setVisibility('visible');
    await advance(0);
    expect(taskCalls()).toBe(2);
  });

  it('uses latest active filters during 409 reorder conflict recovery', async () => {
    let resolveReorder!: (res: Response) => void;
    const seenTaskUrls: string[] = [];
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/reorder') && init?.method === 'POST') {
        return new Promise<Response>((resolve) => { resolveReorder = resolve; });
      }
      if (url.startsWith('/api/kanban/tasks')) {
        seenTaskUrls.push(url);
        return Promise.resolve(new Response(JSON.stringify({ items: [], total: 0 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    }));

    const { result } = renderHook(() => useKanban());
    await advance(0);

    // Start reorder under initial empty filters
    const staleReorder = result.current.reorderTask;
    const reorderPromise = staleReorder('t-1', 1, 'review', 0).catch((err) => err as Error);

    // User narrows search filter while reorder POST is still pending
    await act(async () => {
      result.current.setFilters({ q: 'needle', priority: [], assignee: '', labels: [] });
    });
    await advance(0);

    // Reorder returns 409 -> recovery GET must query with q=needle, not empty filters
    resolveReorder(new Response(JSON.stringify({ error: 'version_conflict' }), {
      status: 409,
      headers: { 'Content-Type': 'application/json' },
    }));
    const err = await reorderPromise;
    expect(err).toBeInstanceOf(Error);
    expect(seenTaskUrls.at(-1)).toContain('q=needle');
  });

  it('marks 409 conflict refreshOutcome as superseded when aborted by a concurrent poll, and failed on HTTP error', async () => {
    let taskFetchCount = 0;
    let mode: 'abort' | 'fail' = 'abort';
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/reorder') && init?.method === 'POST') {
        return Promise.resolve(new Response(JSON.stringify({ error: 'version_conflict' }), {
          status: 409,
          headers: { 'Content-Type': 'application/json' },
        }));
      }
      if (url.startsWith('/api/kanban/tasks')) {
        taskFetchCount += 1;
        // First call is initial mount fetch
        if (taskFetchCount === 1) {
          return Promise.resolve(new Response(JSON.stringify({ items: [], total: 0 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }));
        }
        if (mode === 'abort' && taskFetchCount === 2) {
          // Hang until aborted by the superseding poll fetch
          return new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new DOMException('The operation was aborted.', 'AbortError'));
            });
          });
        }
        if (mode === 'fail') {
          return Promise.resolve(new Response('Server error', { status: 500 }));
        }
        return Promise.resolve(new Response(JSON.stringify({ items: [], total: 0 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    }));

    const { result } = renderHook(() => useKanban());
    await advance(0);

    // Trigger 409 reorder; its recovery GET hangs until a concurrent poll aborts it
    const abortedReorder = result.current.reorderTask('t-1', 1, 'review', 0).catch((err) => err);
    await advance(POLL_MS);
    const supersededErr = await abortedReorder;
    expect(supersededErr).toBeInstanceOf(Error);
    expect((supersededErr as { refreshOutcome?: string }).refreshOutcome).toBe('superseded');

    // Now simulate an actual HTTP 500 retrieval failure on recovery GET
    mode = 'fail';
    const failedErr = await result.current.reorderTask('t-1', 1, 'review', 0).catch((err) => err);
    expect(failedErr).toBeInstanceOf(Error);
    expect((failedErr as { refreshOutcome?: string }).refreshOutcome).toBe('failed');
  });
});
