import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Memory } from '@/types';
import { useMemories } from './useMemories';

function createJsonResponse(data: unknown, init?: { ok?: boolean; status?: number }): Response {
  return {
    ok: init?.ok ?? true,
    status: init?.status ?? 200,
    json: async () => data,
  } as Response;
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error?: unknown) => void;

  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });

  return { promise, resolve, reject };
}

function getRequestUrl(input: RequestInfo | URL): URL {
  if (typeof input === 'string') return new URL(input, 'http://localhost');
  if (input instanceof URL) return new URL(input.toString(), 'http://localhost');
  return new URL(input.url, 'http://localhost');
}

describe('useMemories', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    global.fetch = vi.fn();
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('drops optimistic rows from the previous agent as soon as the agent changes', async () => {
    const addRequest = createDeferred<Response>();

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/memories' && init?.method === 'POST') {
        return addRequest.promise;
      }

      return createJsonResponse({ ok: false, error: 'Unexpected request' }, { ok: false, status: 500 });
    });

    const mainInitial: Memory[] = [{ type: 'item', text: 'main memory' }];
    const researchInitial: Memory[] = [{ type: 'item', text: 'research memory' }];

    const { result, rerender } = renderHook(
      ({ initialMemories, agentId }) => useMemories(initialMemories, agentId),
      { initialProps: { initialMemories: mainInitial, agentId: 'main' } },
    );

    act(() => {
      void result.current.addMemory('main draft');
    });

    expect(result.current.memories).toEqual([
      { type: 'item', text: 'main memory' },
      expect.objectContaining({ type: 'item', text: 'main draft', pending: true }),
    ]);

    await act(async () => {
      rerender({ initialMemories: researchInitial, agentId: 'research' });
      await Promise.resolve();
    });

    expect(result.current.memories).toEqual(researchInitial);
    expect(result.current.error).toBeNull();

    await act(async () => {
      addRequest.resolve(createJsonResponse({ ok: true }));
      await Promise.resolve();
    });

    expect(result.current.memories).toEqual(researchInitial);
    expect(result.current.error).toBeNull();
  });

  it('ignores late refresh completions from the previous agent', async () => {
    const mainRefresh = createDeferred<Response>();

    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/memories' && url.searchParams.get('agentId') === 'main') {
        return mainRefresh.promise;
      }

      return createJsonResponse({ ok: false, error: 'Unexpected request' }, { ok: false, status: 500 });
    });

    const mainInitial: Memory[] = [{ type: 'item', text: 'main memory' }];
    const researchInitial: Memory[] = [{ type: 'item', text: 'research memory' }];

    const { result, rerender } = renderHook(
      ({ initialMemories, agentId }) => useMemories(initialMemories, agentId),
      { initialProps: { initialMemories: mainInitial, agentId: 'main' } },
    );

    act(() => {
      void result.current.refresh();
    });

    expect(result.current.isLoading).toBe(true);

    await act(async () => {
      rerender({ initialMemories: researchInitial, agentId: 'research' });
      await Promise.resolve();
    });

    expect(result.current.memories).toEqual(researchInitial);
    expect(result.current.isLoading).toBe(false);
    expect(result.current.error).toBeNull();

    await act(async () => {
      mainRefresh.resolve(createJsonResponse([{ type: 'item', text: 'stale main refresh' }]));
      await Promise.resolve();
    });

    expect(result.current.memories).toEqual(researchInitial);
    expect(result.current.isLoading).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it('ignores late delete failures from the previous agent after switching', async () => {
    const deleteRequest = createDeferred<Response>();

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/memories' && init?.method === 'DELETE') {
        return deleteRequest.promise;
      }

      return createJsonResponse({ ok: false, error: 'Unexpected request' }, { ok: false, status: 500 });
    });

    const mainInitial: Memory[] = [{ type: 'item', text: 'main memory' }];
    const researchInitial: Memory[] = [{ type: 'item', text: 'research memory' }];

    const { result, rerender } = renderHook(
      ({ initialMemories, agentId }) => useMemories(initialMemories, agentId),
      { initialProps: { initialMemories: mainInitial, agentId: 'main' } },
    );

    act(() => {
      void result.current.deleteMemory('main memory', 'item');
    });

    expect(result.current.memories[0]).toMatchObject({
      text: 'main memory',
      deleting: true,
    });

    await act(async () => {
      rerender({ initialMemories: researchInitial, agentId: 'research' });
      await Promise.resolve();
    });

    expect(result.current.memories).toEqual(researchInitial);
    expect(result.current.error).toBeNull();

    await act(async () => {
      deleteRequest.resolve(createJsonResponse(
        { ok: false, error: 'delete failed' },
        { ok: false, status: 500 },
      ));
      await Promise.resolve();
    });

    expect(result.current.memories).toEqual(researchInitial);
    expect(result.current.error).toBeNull();
  });

  it('sends the delete even while an earlier memory error is still showing', async () => {
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/memories' && init?.method === 'DELETE') {
        return createJsonResponse({ ok: true });
      }

      return createJsonResponse({ ok: false }, { ok: false, status: 500 });
    });

    const initialMemories: Memory[] = [{ type: 'item', text: 'main memory' }];
    const { result } = renderHook(() => useMemories(initialMemories, 'main'));

    // A failed background refresh leaves its message in state until it is dismissed
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.error).toBe('Failed to fetch memories: 500');

    let deleted = false;
    await act(async () => {
      deleted = await result.current.deleteMemory('main memory', 'item');
    });

    expect(deleted).toBe(true);
    expect(fetch).toHaveBeenCalledWith('/api/memories', expect.objectContaining({ method: 'DELETE' }));
    expect(result.current.error).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(result.current.memories).toEqual([]);
  });

  it('shows the server answer when the memory to delete is not there', async () => {
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/memories' && init?.method === 'DELETE') {
        return createJsonResponse({ ok: false, error: 'Memory not found in MEMORY.md' }, { ok: false, status: 404 });
      }

      return createJsonResponse({ ok: false, error: 'Unexpected request' }, { ok: false, status: 500 });
    });

    const initialMemories: Memory[] = [{ type: 'item', text: 'main memory' }];
    const { result } = renderHook(() => useMemories(initialMemories, 'main'));

    let deleted = true;
    await act(async () => {
      deleted = await result.current.deleteMemory('a memory the file no longer has', 'item');
    });

    expect(deleted).toBe(false);
    expect(fetch).toHaveBeenCalledWith('/api/memories', expect.objectContaining({ method: 'DELETE' }));
    expect(result.current.error).toBe('Memory not found in MEMORY.md');
    expect(result.current.memories).toEqual(initialMemories);

    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
  });

  it('matches exact text/type/date on delete and rolls back cleanly when failure arrives after 300ms', async () => {
    const deleteRequest = createDeferred<Response>();

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/memories' && init?.method === 'DELETE') {
        return deleteRequest.promise;
      }
      return createJsonResponse({ ok: false, error: 'Unexpected request' }, { ok: false, status: 500 });
    });

    const initialMemories: Memory[] = [
      { type: 'item', text: 'deploy checklist full' },
      { type: 'item', text: 'deploy' },
    ];
    const { result } = renderHook(() => useMemories(initialMemories, 'main'));

    let deletePromise!: Promise<boolean>;
    act(() => {
      deletePromise = result.current.deleteMemory('deploy', 'item');
    });

    // Only exact match ('deploy') is dimmed, not 'deploy checklist full'
    expect(result.current.memories[0].deleting).toBeUndefined();
    expect(result.current.memories[1].deleting).toBe(true);

    // Advance past the 300ms optimistic removal delay before server responds
    await act(async () => {
      vi.advanceTimersByTime(350);
    });
    expect(result.current.memories).toHaveLength(1);

    // Server fails after 350ms -> deleted row rolls back into state
    let deleted = true;
    await act(async () => {
      deleteRequest.resolve(createJsonResponse({ ok: false, error: 'Disk full' }, { ok: false, status: 500 }));
      deleted = await deletePromise;
    });

    expect(deleted).toBe(false);
    expect(result.current.error).toBe('Disk full');
    expect(result.current.memories).toHaveLength(2);
    expect(result.current.memories[1]).toMatchObject({ text: 'deploy', failed: true, deleting: false });
  });

  it('preserves unrelated rows added by a concurrent refresh when rolling back a late delete failure', async () => {
    const deleteRequest = createDeferred<Response>();

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/memories' && init?.method === 'DELETE') {
        return deleteRequest.promise;
      }
      if (url.pathname === '/api/memories') {
        return createJsonResponse([
          { type: 'item', text: 'keep me' },
          { type: 'item', text: 'added during delete' },
        ]);
      }
      return createJsonResponse({ ok: false, error: 'Unexpected request' }, { ok: false, status: 500 });
    });

    const initialMemories: Memory[] = [
      { type: 'item', text: 'keep me' },
      { type: 'item', text: 'delete me' },
    ];
    const { result } = renderHook(() => useMemories(initialMemories, 'main'));

    let deletePromise!: Promise<boolean>;
    act(() => {
      deletePromise = result.current.deleteMemory('delete me', 'item');
    });

    await act(async () => {
      vi.advanceTimersByTime(350);
    });
    expect(result.current.memories.map((m) => m.text)).toEqual(['keep me']);

    // A refresh adds a new row while the DELETE is still in flight
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.memories.map((m) => m.text)).toEqual(['keep me', 'added during delete']);

    // Now the DELETE fails: 'delete me' is restored without wiping out 'added during delete'
    await act(async () => {
      deleteRequest.resolve(createJsonResponse({ ok: false, error: 'Write failed' }, { ok: false, status: 500 }));
      await deletePromise;
    });

    expect(result.current.memories.map((m) => m.text)).toContain('keep me');
    expect(result.current.memories.map((m) => m.text)).toContain('added during delete');
    expect(result.current.memories.map((m) => m.text)).toContain('delete me');
  });

  it('distinguishes identical items in different sections and restores failed section deletes on section boundaries', async () => {
    const deleteRequest = createDeferred<Response>();

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/memories' && init?.method === 'DELETE') {
        return deleteRequest.promise;
      }
      if (url.pathname === '/api/memories' && init?.method === 'POST') {
        return new Promise(() => {});
      }
      return createJsonResponse({ ok: false, error: 'Unexpected request' }, { ok: false, status: 500 });
    });

    const initialMemories: Memory[] = [
      { type: 'section', text: 'A' },
      { type: 'item', text: 'shared' },
      { type: 'section', text: 'B' },
      { type: 'item', text: 'shared' },
      { type: 'section', text: 'C' },
      { type: 'item', text: 'c-item' },
    ];
    const { result } = renderHook(() => useMemories(initialMemories, 'main'));

    let deletePromise!: Promise<boolean>;
    act(() => {
      deletePromise = result.current.deleteMemory('B', 'section');
    });
    await act(async () => {
      vi.advanceTimersByTime(350);
    });
    expect(result.current.memories.map((m) => `${m.type}:${m.text}`)).toEqual([
      'section:A', 'item:shared', 'section:C', 'item:c-item',
    ]);

    // Add a new pending item under section A before B's DELETE fails
    act(() => {
      void result.current.addMemory('new-in-A', 'A');
    });
    expect(result.current.memories.map((m) => `${m.type}:${m.text}`)).toEqual([
      'section:A', 'item:shared', 'item:new-in-A', 'section:C', 'item:c-item',
    ]);

    // B's DELETE fails: B and its own 'shared' item restore cleanly right before C, keeping new-in-A under A
    await act(async () => {
      deleteRequest.resolve(createJsonResponse({ ok: false, error: 'Failed' }, { ok: false, status: 500 }));
      await deletePromise;
    });

    expect(result.current.memories.map((m) => `${m.type}:${m.text}`)).toEqual([
      'section:A', 'item:shared', 'item:new-in-A', 'section:B', 'item:shared', 'section:C', 'item:c-item',
    ]);
  });

  it('restores duplicate items in the same section on failed delete without adding a third copy after refresh', async () => {
    const firstDelete = createDeferred<Response>();
    const secondDelete = createDeferred<Response>();
    let deleteCall = 0;

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/memories' && init?.method === 'DELETE') {
        deleteCall += 1;
        return deleteCall === 1 ? firstDelete.promise : secondDelete.promise;
      }
      if (url.pathname === '/api/memories') {
        return createJsonResponse([
          { type: 'section', text: 'A' },
          { type: 'item', text: 'x' },
          { type: 'item', text: 'x' },
        ]);
      }
      return createJsonResponse({ ok: false, error: 'Unexpected request' }, { ok: false, status: 500 });
    });

    const initialMemories: Memory[] = [
      { type: 'section', text: 'A' },
      { type: 'item', text: 'x' },
      { type: 'item', text: 'x' },
    ];
    const { result } = renderHook(() => useMemories(initialMemories, 'main'));

    // Part 1: failed delete after 300ms restores both original copies
    let deletePromise1!: Promise<boolean>;
    act(() => {
      deletePromise1 = result.current.deleteMemory('x', 'item');
    });
    await act(async () => {
      vi.advanceTimersByTime(350);
    });
    expect(result.current.memories.map((m) => `${m.type}:${m.text}`)).toEqual(['section:A', 'item:x']);

    await act(async () => {
      firstDelete.resolve(createJsonResponse({ ok: false, error: 'Write failed' }, { ok: false, status: 500 }));
      await deletePromise1;
    });
    expect(result.current.memories.map((m) => `${m.type}:${m.text}`)).toEqual([
      'section:A', 'item:x', 'item:x',
    ]);

    // Part 2: when a concurrent refresh already restored both copies, rollback must not add a third copy
    let deletePromise2!: Promise<boolean>;
    act(() => {
      deletePromise2 = result.current.deleteMemory('x', 'item');
    });
    await act(async () => {
      vi.advanceTimersByTime(350);
    });
    expect(result.current.memories.map((m) => `${m.type}:${m.text}`)).toEqual(['section:A', 'item:x']);

    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.memories.map((m) => `${m.type}:${m.text}`)).toEqual([
      'section:A', 'item:x', 'item:x',
    ]);

    await act(async () => {
      secondDelete.resolve(createJsonResponse({ ok: false, error: 'Write failed' }, { ok: false, status: 500 }));
      await deletePromise2;
    });
    expect(result.current.memories.map((m) => `${m.type}:${m.text}`)).toEqual([
      'section:A', 'item:x', 'item:x',
    ]);
  });

  it('deduplicates overlapping deletes for the same target and releases the guard after failure for retry', async () => {
    const firstDelete = createDeferred<Response>();
    const retryDelete = createDeferred<Response>();
    let deleteCalls = 0;

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/memories' && init?.method === 'DELETE') {
        deleteCalls += 1;
        return deleteCalls === 1 ? firstDelete.promise : retryDelete.promise;
      }
      return createJsonResponse({ ok: false, error: 'Unexpected request' }, { ok: false, status: 500 });
    });

    const initialMemories: Memory[] = [{ type: 'item', text: 'double click me' }];
    const { result } = renderHook(() => useMemories(initialMemories, 'main'));

    // Overlapping double-click before 300ms must issue only one DELETE request
    let p1!: Promise<boolean>;
    let p2!: Promise<boolean>;
    act(() => {
      p1 = result.current.deleteMemory('double click me', 'item');
      p2 = result.current.deleteMemory('double click me', 'item');
    });
    expect(deleteCalls).toBe(1);

    await act(async () => {
      vi.advanceTimersByTime(350);
    });

    // Fail the first attempt: both callers see false, row rolls back, and guard releases for retry
    let r1 = true;
    let r2 = true;
    await act(async () => {
      firstDelete.resolve(createJsonResponse({ ok: false, error: 'Transient error' }, { ok: false, status: 500 }));
      [r1, r2] = await Promise.all([p1, p2]);
    });
    expect(r1).toBe(false);
    expect(r2).toBe(false);
    expect(result.current.memories.map((m) => m.text)).toEqual(['double click me']);

    // Retry after settlement sends a fresh DELETE and succeeds cleanly
    let retryPromise!: Promise<boolean>;
    act(() => {
      retryPromise = result.current.deleteMemory('double click me', 'item');
    });
    expect(deleteCalls).toBe(2);

    let retryResult = false;
    await act(async () => {
      retryDelete.resolve(createJsonResponse({ ok: true }));
      retryResult = await retryPromise;
      vi.advanceTimersByTime(350);
    });
    expect(retryResult).toBe(true);
    expect(result.current.memories).toEqual([]);
  });
});
