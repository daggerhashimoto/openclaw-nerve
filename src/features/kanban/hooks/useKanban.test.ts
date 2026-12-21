import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useKanban } from './useKanban';

describe('useKanban workflow errors', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('reports the HTTP status, not a JSON parse error, when retry-result gets a non-JSON 502', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/retry-result')) {
        return { ok: false, status: 502, json: async () => { throw new SyntaxError('Unexpected token <'); } };
      }
      return { ok: true, status: 200, json: async () => ({ items: [], total: 0, limit: 200, offset: 0, hasMore: false }) };
    }));
    const { result } = renderHook(() => useKanban({ active: false }));

    let caught: unknown;
    await act(async () => {
      await result.current.retryResult('task-1', 3, 'kanban-root:task-1').catch((err: unknown) => { caught = err; });
    });

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe('HTTP 502');
  });

  it('sends the reviewed version with a reject', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).includes('/reject')) {
        return { ok: true, status: 200, json: async () => ({ id: 'task-1', status: 'todo' }) };
      }
      return { ok: true, status: 200, json: async () => ({ items: [], total: 0, limit: 200, offset: 0, hasMore: false }) };
    });
    vi.stubGlobal('fetch', fetchMock);
    const { result } = renderHook(() => useKanban({ active: false }));

    await act(async () => {
      await result.current.rejectTask('task-1', 'Redo', 7);
    });

    const call = fetchMock.mock.calls.find(([url]) => String(url).includes('/reject')) as unknown as [string, RequestInit];
    expect(JSON.parse(String(call[1].body))).toEqual({ note: 'Redo', version: 7 });
  });
});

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

  it('asks for nothing while its view is hidden', async () => {
    renderHook(() => useKanban({ active: false }));
    await advance(0);
    expect(taskCalls()).toBe(0);

    await advance(POLL_MS * 6);
    expect(taskCalls()).toBe(0);
  });

  it('refreshes at once when its view is shown again, then polls, and stops when it is left', async () => {
    const { rerender } = renderHook(({ active }) => useKanban({ active }), { initialProps: { active: false } });
    await advance(0);
    expect(taskCalls()).toBe(0);

    rerender({ active: true });
    await advance(0);
    expect(taskCalls()).toBe(1);

    await advance(POLL_MS);
    expect(taskCalls()).toBe(2);

    rerender({ active: false });
    await advance(POLL_MS * 6);
    expect(taskCalls()).toBe(2);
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

  it('allows a conflict refresh to survive a poll and supersedes it on a filter change', async () => {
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
          // Hang until the new filter supersedes this query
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

    // Trigger 409 reorder. Its recovery GET must outlive the poll.
    const abortedReorder = result.current.reorderTask('t-1', 1, 'review', 0).catch((err) => err);
    await advance(POLL_MS);
    expect(taskFetchCount).toBe(2);
    await act(async () => result.current.setFilters({ q: 'new', labels: [], assignee: '', priority: [] }));
    const supersededErr = await abortedReorder;
    expect(supersededErr).toBeInstanceOf(Error);
    expect((supersededErr as { refreshOutcome?: string }).refreshOutcome).toBe('superseded');

    // Now simulate an actual HTTP 500 retrieval failure on recovery GET
    mode = 'fail';
    const failedErr = await result.current.reorderTask('t-1', 1, 'review', 0).catch((err) => err);
    expect(failedErr).toBeInstanceOf(Error);
    expect((failedErr as { refreshOutcome?: string }).refreshOutcome).toBe('failed');
  });

  it('recovers a failed reader even when a sibling keeps receiving 304s', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({
      items: [{ id: 'r', title: 'Review', status: 'review' }], total: 1,
    }, { headers: { ETag: '"board"' } }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockImplementation(async () => new Response(null, { status: 304 }));
    renderHook(() => useKanban());
    await advance(500);
    const { result } = renderHook(() => useKanban());
    await advance(0);
    expect(result.current.error).toBe('HTTP 503');
    await advance(POLL_MS);
    expect(result.current.error).toBeNull();
    expect(result.current.statusCounts.review).toBe(1);
  });

  it('a failed load recovers on an eight second poll, with no overlapping reads', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(
        new Response(JSON.stringify({ items: [{ id: 'r', title: 'Review', status: 'review' }], total: 1 })),
      ), 8_000)));
    const { result } = renderHook(() => useKanban());
    await advance(0);
    expect(result.current.error).toBe('HTTP 503');
    await advance(13_000);
    expect(taskCalls()).toBe(2);
    expect(result.current.error).toBeNull();
    expect(result.current.statusCounts.review).toBe(1);
  });

  it('times out stalled reads, and pauses and resumes online', async () => {
    fetchMock.mockImplementationOnce(() => new Promise(() => {}));
    const { result } = renderHook(() => useKanban());
    await advance(20_000);
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    act(() => { window.dispatchEvent(new Event('offline')); });
    const requests = taskCalls();
    await advance(30_000);
    expect(taskCalls()).toBe(requests);
    online.mockReturnValue(true);
    act(() => { window.dispatchEvent(new Event('online')); });
    await advance(0);
    expect(taskCalls()).toBe(requests + 1);
    expect(result.current.error).toBeNull();
  });

  it('does not publish a late old filter result even if the transport ignores abort', async () => {
    let late!: (res: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { late = resolve; }));
    const { result } = renderHook(() => useKanban());
    await act(async () => result.current.setFilters({ q: 'new', labels: [], assignee: '', priority: [] }));
    await act(async () => late(new Response(JSON.stringify({ items: [{ id: 'old', title: 'Old', status: 'done' }] }))));
    expect(result.current.tasks).toEqual([]);
    expect(result.current.loading).toBe(false);
  });

  it.each([199, 200, 201, 1000])('loads all %d matches and revalidates just the first page for unchanged data', async total => {
    const rows = Array.from({ length: total }, (_, i) => ({
      id: `t${i}`, title: 'Match', columnOrder: i, status: i === total - 1 ? 'review' : 'backlog',
    }));
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      const params = new URL(url, 'https://nerve.invalid').searchParams;
      if (params.get('q') !== 'Match') return new Response(JSON.stringify({ items: [], total: 0 }));
      const offset = Number(params.get('offset') ?? 0);
      if (new Headers(init.headers).get('If-None-Match') === '"r-0"') return new Response(null, { status: 304 });
      return new Response(JSON.stringify({
        items: rows.slice(offset, offset + 200), total, offset, hasMore: offset + 200 < total,
      }), { headers: { ETag: `"r-${offset}"`, 'X-Kanban-Revision': 'r' } });
    });
    const { result } = renderHook(() => useKanban());
    await advance(0);
    await act(async () => result.current.setFilters({ q: 'Match', labels: ['a', 'b'], assignee: '', priority: ['high'] }));
    const first = result.current.tasks;
    expect(result.current.total).toBe(total);
    expect(result.current.statusCounts).toEqual({ backlog: total - 1, review: 1 });
    expect(result.current.tasksByStatus('review')[0].id).toBe(`t${total - 1}`);
    expect(taskCalls()).toBe(1 + Math.ceil(total / 200));
    for (const [url] of fetchMock.mock.calls.slice(1)) {
      const params = new URL(url, 'https://nerve.invalid').searchParams;
      expect(params.getAll('label')).toEqual(['a', 'b']);
      expect(params.get('priority[]')).toBe('high');
    }
    await advance(POLL_MS);
    expect(taskCalls()).toBe(2 + Math.ceil(total / 200));
    expect(result.current.tasks).toBe(first);
  });

  it('restarts a changed page sequence before publishing any rows', async () => {
    const page = (revision: string, offset: number) => new Response(JSON.stringify({
      items: [{ id: revision + offset, title: 'Task', status: 'todo' }], total: 2, hasMore: !offset, offset,
    }), { headers: { 'X-Kanban-Revision': revision } });
    fetchMock.mockResolvedValueOnce(page('a', 0)).mockResolvedValueOnce(page('b', 1))
      .mockResolvedValueOnce(page('b', 0)).mockResolvedValueOnce(page('b', 1));
    const { result } = renderHook(() => useKanban());
    await advance(0);
    expect(result.current.tasks.map(t => t.id)).toEqual(['b0', 'b1']);
  });
});
