import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Memory } from '@/types';
import { claimMemoryRevision, MEMORIES_SYNC_EVENT, useMemories } from './useMemories';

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

  it('marks the copy in the named section as going, not the first one with that text', async () => {
    vi.mocked(fetch).mockImplementation(async () => createJsonResponse({ ok: true }));
    const initialMemories: Memory[] = [
      { type: 'section', text: 'Work' },
      { type: 'item', text: 'Same text' },
      { type: 'section', text: 'Home' },
      { type: 'item', text: 'Same text' },
    ];
    const { result } = renderHook(() => useMemories(initialMemories, 'main'));

    await act(async () => {
      await result.current.deleteMemory('Same text', 'item', undefined, 'Home');
    });
    await act(async () => {
      vi.advanceTimersByTime(300);
    });

    expect(result.current.memories).toEqual(initialMemories.slice(0, 3));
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

  it('matches exact text/type/date on delete, keeps row dimmed while in flight past 300ms, and un-dims cleanly on failure', async () => {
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

    // Even after 350ms while DELETE is still in flight, the row remains dimmed in place
    await act(async () => {
      vi.advanceTimersByTime(350);
    });
    expect(result.current.memories).toHaveLength(2);
    expect(result.current.memories[1].deleting).toBe(true);

    // Server fails after 350ms -> dimmed row un-dims in place with failed state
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

  it('preserves unrelated rows added by a concurrent refresh while a delete is in flight and rolls back on failure', async () => {
    const deleteRequest = createDeferred<Response>();

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/memories' && init?.method === 'DELETE') {
        return deleteRequest.promise;
      }
      if (url.pathname === '/api/memories') {
        return createJsonResponse([
          { type: 'item', text: 'keep me' },
          { type: 'item', text: 'delete me' },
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

    // A refresh adds a new row while the DELETE is still in flight on the server
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.memories.map((m) => m.text)).toEqual(['keep me', 'delete me', 'added during delete']);
    expect(result.current.memories[1].deleting).toBe(true);

    // Now the DELETE fails: 'delete me' un-dims without wiping out 'added during delete'
    await act(async () => {
      deleteRequest.resolve(createJsonResponse({ ok: false, error: 'Write failed' }, { ok: false, status: 500 }));
      await deletePromise;
    });

    expect(result.current.memories.map((m) => m.text)).toEqual(['keep me', 'delete me', 'added during delete']);
    expect(result.current.memories[1]).toMatchObject({ text: 'delete me', deleting: false, failed: true });
  });

  it('scopes removal and rollback per delete operation when two different deletes overlap', async () => {
    const deleteA = createDeferred<Response>();
    const deleteB = createDeferred<Response>();

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/memories' && init?.method === 'DELETE') {
        const body = JSON.parse(String(init.body)) as { query: string };
        return body.query === 'alpha' ? deleteA.promise : deleteB.promise;
      }
      return createJsonResponse({ ok: false, error: 'Unexpected request' }, { ok: false, status: 500 });
    });

    const initialMemories: Memory[] = [
      { type: 'item', text: 'alpha' },
      { type: 'item', text: 'beta' },
    ];
    const { result } = renderHook(() => useMemories(initialMemories, 'main'));

    let promiseA!: Promise<boolean>;
    let promiseB!: Promise<boolean>;
    act(() => {
      promiseA = result.current.deleteMemory('alpha', 'item');
      promiseB = result.current.deleteMemory('beta', 'item');
    });
    expect(result.current.memories[0].deleting).toBe(true);
    expect(result.current.memories[1].deleting).toBe(true);

    // Delete A succeeds and its 300ms removal timer fires while Delete B is still pending
    await act(async () => {
      deleteA.resolve(createJsonResponse({ ok: true }));
      expect(await promiseA).toBe(true);
      vi.advanceTimersByTime(350);
    });

    // Only alpha is removed; beta stays dimmed in place
    expect(result.current.memories.map((m) => m.text)).toEqual(['beta']);
    expect(result.current.memories[0].deleting).toBe(true);

    // Delete B fails: beta un-dims with failed: true instead of vanishing
    await act(async () => {
      deleteB.resolve(createJsonResponse({ ok: false, error: 'Delete B failed' }, { ok: false, status: 500 }));
      expect(await promiseB).toBe(false);
    });

    expect(result.current.memories).toEqual([
      expect.objectContaining({ type: 'item', text: 'beta', deleting: false, failed: true }),
    ]);
  });

  it('keeps children under their section when adding under a deleting section and the delete fails', async () => {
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
      { type: 'item', text: 'a' },
      { type: 'section', text: 'B' },
      { type: 'item', text: 'b' },
      { type: 'section', text: 'C' },
      { type: 'item', text: 'c' },
    ];
    const { result } = renderHook(() => useMemories(initialMemories, 'main'));

    let deletePromise!: Promise<boolean>;
    act(() => {
      deletePromise = result.current.deleteMemory('B', 'section');
    });
    await act(async () => {
      vi.advanceTimersByTime(350);
    });

    // Add a pending item under B while B's delete is still in flight
    act(() => {
      void result.current.addMemory('new-in-B', 'B');
    });

    // B's DELETE fails: B, b, and new-in-B remain grouped under B before C
    await act(async () => {
      deleteRequest.resolve(createJsonResponse({ ok: false, error: 'Failed' }, { ok: false, status: 500 }));
      await deletePromise;
    });

    expect(result.current.memories.map((m) => `${m.type}:${m.text}`)).toEqual([
      'section:A', 'item:a', 'section:B', 'item:b', 'item:new-in-B', 'section:C', 'item:c',
    ]);
  });

  it('keeps an item under the correct duplicate section heading occurrence when delete fails', async () => {
    const deleteRequest = createDeferred<Response>();

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/memories' && init?.method === 'DELETE') {
        return deleteRequest.promise;
      }
      return createJsonResponse({ ok: false, error: 'Unexpected request' }, { ok: false, status: 500 });
    });

    const initialMemories: Memory[] = [
      { type: 'section', text: 'A' },
      { type: 'item', text: 'x' },
      { type: 'section', text: 'A' },
      { type: 'item', text: 'y' },
    ];
    const { result } = renderHook(() => useMemories(initialMemories, 'main'));

    let deletePromise!: Promise<boolean>;
    act(() => {
      deletePromise = result.current.deleteMemory('y', 'item');
    });
    await act(async () => {
      vi.advanceTimersByTime(350);
    });

    await act(async () => {
      deleteRequest.resolve(createJsonResponse({ ok: false, error: 'Failed' }, { ok: false, status: 500 }));
      await deletePromise;
    });

    expect(result.current.memories.map((m) => `${m.type}:${m.text}`)).toEqual([
      'section:A', 'item:x', 'section:A', 'item:y',
    ]);
    expect(result.current.memories[3]).toMatchObject({ text: 'y', deleting: false, failed: true });
  });

  it('preserves duplicate items in the same section on failed delete without adding a third copy after refresh', async () => {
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

    // Part 1: failed delete after 350ms preserves both original copies
    let deletePromise1!: Promise<boolean>;
    act(() => {
      deletePromise1 = result.current.deleteMemory('x', 'item');
    });
    await act(async () => {
      vi.advanceTimersByTime(350);
    });
    await act(async () => {
      firstDelete.resolve(createJsonResponse({ ok: false, error: 'Write failed' }, { ok: false, status: 500 }));
      await deletePromise1;
    });
    expect(result.current.memories.map((m) => `${m.type}:${m.text}`)).toEqual([
      'section:A', 'item:x', 'item:x',
    ]);

    // Part 2: when a concurrent refresh runs while delete is in flight and delete fails, still exactly 2 copies
    let deletePromise2!: Promise<boolean>;
    act(() => {
      deletePromise2 = result.current.deleteMemory('x', 'item');
    });
    await act(async () => {
      await result.current.refresh();
    });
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

    // Overlapping double-click before response must issue only one DELETE request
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

    // Fail the first attempt: both callers see false, row un-dims, and guard releases for retry
    let r1 = true;
    let r2 = true;
    await act(async () => {
      firstDelete.resolve(createJsonResponse({ ok: false, error: 'Transient error' }, { ok: false, status: 500 }));
      [r1, r2] = await Promise.all([p1, p2]);
    });
    expect(r1).toBe(false);
    expect(r2).toBe(false);
    expect(result.current.memories.map((m) => m.text)).toEqual(['double click me']);

    // Retry after settlement sends a fresh DELETE and removes the row 300ms after confirmation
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

  it('removes the optimistic section header too when adding to a new section fails with a non-JSON error', async () => {
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/memories' && init?.method === 'POST') {
        return {
          ok: false,
          status: 502,
          json: async () => { throw new SyntaxError('Unexpected token < in JSON'); },
        } as unknown as Response;
      }
      return createJsonResponse({ ok: false, error: 'Unexpected request' }, { ok: false, status: 500 });
    });

    const initialMemories: Memory[] = [{ type: 'section', text: 'Existing' }, { type: 'item', text: 'kept' }];
    const { result } = renderHook(() => useMemories(initialMemories, 'main'));

    let added = true;
    await act(async () => {
      added = await result.current.addMemory('new fact', 'Brand New');
    });

    expect(added).toBe(false);
    expect(result.current.error).toBe('HTTP 502');
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    expect(result.current.memories).toEqual(initialMemories);
  });

  it('reconciles with server state and never reinserts a row already deleted on the server when response parsing fails', async () => {
    const deleteRequest = createDeferred<Response>();

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/memories' && init?.method === 'DELETE') {
        return deleteRequest.promise;
      }
      if (url.pathname === '/api/memories') {
        // Server has already committed the delete and no longer has 'gone on server'
        return createJsonResponse([{ type: 'item', text: 'still here' }]);
      }
      return createJsonResponse({ ok: false, error: 'Unexpected request' }, { ok: false, status: 500 });
    });

    const initialMemories: Memory[] = [
      { type: 'item', text: 'still here' },
      { type: 'item', text: 'gone on server' },
    ];
    const { result } = renderHook(() => useMemories(initialMemories, 'main'));

    let deletePromise!: Promise<boolean>;
    act(() => {
      deletePromise = result.current.deleteMemory('gone on server', 'item');
    });
    await act(async () => {
      vi.advanceTimersByTime(350);
    });

    // Response body read fails after server already deleted the row
    const brokenResponse = {
      ok: true,
      status: 200,
      json: async () => {
        throw new Error('Unexpected end of JSON input');
      },
    } as unknown as Response;

    let deleted = true;
    await act(async () => {
      deleteRequest.resolve(brokenResponse);
      deleted = await deletePromise;
    });

    expect(deleted).toBe(false);
    expect(result.current.error).toBe('Unexpected end of JSON input');
    // Wait for non-blocking server reconciliation microtasks to apply
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    // Server reconciliation ensures the already-deleted row is NOT left behind as failed
    expect(result.current.memories).toEqual([{ type: 'item', text: 'still here' }]);
  });

  it('preserves item delete ownership when an item delete overlaps its section delete and the section delete fails', async () => {
    const itemDelete = createDeferred<Response>();
    const sectionDelete = createDeferred<Response>();

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/memories' && init?.method === 'DELETE') {
        const body = JSON.parse(String(init.body)) as { type?: string };
        return body.type === 'section' ? sectionDelete.promise : itemDelete.promise;
      }
      return createJsonResponse({ ok: false, error: 'Unexpected request' }, { ok: false, status: 500 });
    });

    const initialMemories: Memory[] = [
      { type: 'section', text: 'Work' },
      { type: 'item', text: 'x' },
      { type: 'item', text: 'y' },
    ];
    const { result } = renderHook(() => useMemories(initialMemories, 'main'));

    // Start deleting item x, then start deleting its parent section Work
    let itemPromise!: Promise<boolean>;
    let sectionPromise!: Promise<boolean>;
    act(() => {
      itemPromise = result.current.deleteMemory('x', 'item');
      sectionPromise = result.current.deleteMemory('Work', 'section');
    });

    // Item delete succeeds (schedules 300ms removal); section delete fails BEFORE the 300ms timer fires
    await act(async () => {
      itemDelete.resolve(createJsonResponse({ ok: true }));
      expect(await itemPromise).toBe(true);
    });
    await act(async () => {
      sectionDelete.resolve(createJsonResponse({ ok: false, error: 'Section delete failed' }, { ok: false, status: 500 }));
      expect(await sectionPromise).toBe(false);
    });

    // Work and y un-dim with failed: true, while x stays deleting under itemPromise's ownership
    expect(result.current.memories[0]).toMatchObject({ type: 'section', text: 'Work', deleting: false, failed: true });
    expect(result.current.memories[1]).toMatchObject({ type: 'item', text: 'x', deleting: true });
    expect(result.current.memories[2]).toMatchObject({ type: 'item', text: 'y', deleting: false, failed: true });

    // Once the 300ms timer fires, x is removed while Work and y stay visible
    await act(async () => {
      vi.advanceTimersByTime(350);
    });
    expect(result.current.memories.map((m) => `${m.type}:${m.text}`)).toEqual(['section:Work', 'item:y']);
  });

  it('releases the retry guard without waiting for reconciliation and cancels stale reconciliation on retry', async () => {
    const firstDelete = createDeferred<Response>();
    const retryDelete = createDeferred<Response>();
    let reconcileAborted = false;
    let deleteCalls = 0;

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/memories' && init?.method === 'DELETE') {
        deleteCalls += 1;
        return deleteCalls === 1 ? firstDelete.promise : retryDelete.promise;
      }
      if (url.pathname === '/api/memories') {
        // Reconciliation GET hangs until aborted by retry
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reconcileAborted = true;
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }
      return createJsonResponse({ ok: false, error: 'Unexpected request' }, { ok: false, status: 500 });
    });

    const initialMemories: Memory[] = [{ type: 'item', text: 'retry target' }];
    const { result } = renderHook(() => useMemories(initialMemories, 'main'));

    let firstPromise!: Promise<boolean>;
    act(() => {
      firstPromise = result.current.deleteMemory('retry target', 'item');
    });

    // 404 failure resolves immediately even while follow-up reconciliation GET is still pending
    let firstOutcome = true;
    await act(async () => {
      firstDelete.resolve(createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 }));
      firstOutcome = await firstPromise;
    });
    expect(firstOutcome).toBe(false);
    expect(reconcileAborted).toBe(false);

    // Retrying immediately starts a new DELETE request and aborts the pending reconciliation GET
    let retryPromise!: Promise<boolean>;
    act(() => {
      retryPromise = result.current.deleteMemory('retry target', 'item');
    });
    expect(deleteCalls).toBe(2);
    expect(reconcileAborted).toBe(true);

    await act(async () => {
      retryDelete.resolve(createJsonResponse({ ok: true }));
      expect(await retryPromise).toBe(true);
      vi.advanceTimersByTime(350);
    });
    expect(result.current.memories).toEqual([]);
  });

  it('preserves existing memories when reconciliation GET returns HTTP 500', async () => {
    const deleteRequest = createDeferred<Response>();

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/memories' && init?.method === 'DELETE') {
        return deleteRequest.promise;
      }
      if (url.pathname === '/api/memories') {
        return createJsonResponse({ ok: false, error: 'Failed to read MEMORY.md' }, { ok: false, status: 500 });
      }
      return createJsonResponse({ ok: false, error: 'Unexpected request' }, { ok: false, status: 500 });
    });

    const initialMemories: Memory[] = [
      { type: 'item', text: 'unrelated memory' },
      { type: 'item', text: 'target memory' },
    ];
    const { result } = renderHook(() => useMemories(initialMemories, 'main'));

    let deletePromise!: Promise<boolean>;
    act(() => {
      deletePromise = result.current.deleteMemory('target memory', 'item');
    });

    await act(async () => {
      deleteRequest.resolve(createJsonResponse({ ok: false, error: 'Memory not found' }, { ok: false, status: 404 }));
      expect(await deletePromise).toBe(false);
      await Promise.resolve();
      await Promise.resolve();
    });

    // Unrelated memory rows are preserved when reconciliation fails with HTTP 500
    expect(result.current.memories.map((m) => m.text)).toEqual(['unrelated memory', 'target memory']);
  });

  it('does not transfer confirmed-delete ownership to a surviving duplicate header on post-delete refresh', async () => {
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/memories' && init?.method === 'DELETE') {
        return createJsonResponse({ ok: true });
      }
      if (url.pathname === '/api/memories') {
        // Post-delete refresh returns only the surviving second section A and its child y
        return createJsonResponse([
          { type: 'section', text: 'A' },
          { type: 'item', text: 'y' },
        ]);
      }
      return createJsonResponse({ ok: false, error: 'Unexpected request' }, { ok: false, status: 500 });
    });

    const initialMemories: Memory[] = [
      { type: 'section', text: 'A' },
      { type: 'item', text: 'x' },
      { type: 'section', text: 'A' },
      { type: 'item', text: 'y' },
    ];
    const { result } = renderHook(() => useMemories(initialMemories, 'main'));

    // Delete first section A and immediately refresh before the 300ms removal timer fires
    await act(async () => {
      expect(await result.current.deleteMemory('A', 'section')).toBe(true);
      await result.current.refresh();
    });

    expect(result.current.memories).toEqual([
      { type: 'section', text: 'A' },
      { type: 'item', text: 'y' },
    ]);

    // When the 300ms timer fires, the surviving second section A must remain intact
    await act(async () => {
      vi.advanceTimersByTime(350);
    });
    expect(result.current.memories).toEqual([
      { type: 'section', text: 'A' },
      { type: 'item', text: 'y' },
    ]);
  });

  it('drops an older reconciliation response when a newer dashboard refresh supersedes it', async () => {
    const deleteRequest = createDeferred<Response>();
    const reconcileRequest = createDeferred<Response>();
    const syncSpy = vi.fn();
    window.addEventListener(MEMORIES_SYNC_EVENT, syncSpy);

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/memories' && init?.method === 'DELETE') {
        return deleteRequest.promise;
      }
      if (url.pathname === '/api/memories') {
        return reconcileRequest.promise;
      }
      return createJsonResponse({ ok: false, error: 'Unexpected request' }, { ok: false, status: 500 });
    });

    try {
      const initialMemories: Memory[] = [
        { type: 'item', text: 'keep' },
        { type: 'item', text: 'gone' },
      ];
      const { result, rerender } = renderHook(
        ({ rows }) => useMemories(rows, 'main'),
        { initialProps: { rows: initialMemories } },
      );

      let deletePromise!: Promise<boolean>;
      act(() => {
        deletePromise = result.current.deleteMemory('gone', 'item');
      });

      // 404 kicks off reconciliation GET (which hangs)
      await act(async () => {
        deleteRequest.resolve(createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 }));
        expect(await deletePromise).toBe(false);
      });

      // A newer dashboard refresh starts (claiming a newer shared revision) and applies [keep, new]
      act(() => {
        claimMemoryRevision('main');
      });
      await act(async () => {
        rerender({ rows: [{ type: 'item', text: 'keep' }, { type: 'item', text: 'new' }] });
      });
      expect(result.current.memories.map((m) => m.text)).toEqual(['keep', 'new']);

      // Now the older reconciliation GET finishes with [keep]: it must NOT overwrite [keep, new]
      await act(async () => {
        reconcileRequest.resolve(createJsonResponse([{ type: 'item', text: 'keep' }]));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(result.current.memories.map((m) => m.text)).toEqual(['keep', 'new']);
      expect(syncSpy).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(MEMORIES_SYNC_EVENT, syncSpy);
    }
  });

  it('does not transfer unconfirmed deletion ownership to surviving duplicates when a broadcast snapshot arrives before DELETE confirms', async () => {
    const headerDelete = createDeferred<Response>();
    const itemDelete = createDeferred<Response>();

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/memories' && init?.method === 'DELETE') {
        const body = JSON.parse(String(init.body)) as { type?: string };
        return body.type === 'section' ? headerDelete.promise : itemDelete.promise;
      }
      return createJsonResponse({ ok: false, error: 'Unexpected request' }, { ok: false, status: 500 });
    });

    // Case 1: duplicate headers [A, x, A, y] -> broadcast snapshot [A, y] arrives BEFORE DELETE confirms
    const initialHeaders: Memory[] = [
      { type: 'section', text: 'A' },
      { type: 'item', text: 'x' },
      { type: 'section', text: 'A' },
      { type: 'item', text: 'y' },
    ];
    const { result: hdrResult, rerender: rerenderHdr } = renderHook(
      ({ rows }) => useMemories(rows, 'main'),
      { initialProps: { rows: initialHeaders } },
    );

    let headerPromise!: Promise<boolean>;
    act(() => {
      headerPromise = hdrResult.current.deleteMemory('A', 'section');
    });

    // Server broadcasts [A, y] before the DELETE HTTP response arrives
    await act(async () => {
      rerenderHdr({
        rows: [
          { type: 'section', text: 'A' },
          { type: 'item', text: 'y' },
        ],
      });
    });

    // DELETE confirms and 300ms removal timer runs: surviving section A must NOT be removed
    await act(async () => {
      headerDelete.resolve(createJsonResponse({ ok: true }));
      expect(await headerPromise).toBe(true);
      vi.advanceTimersByTime(350);
    });
    expect(hdrResult.current.memories).toEqual([
      { type: 'section', text: 'A' },
      { type: 'item', text: 'y' },
    ]);

    // Case 2: duplicate items [A, dup, dup] -> broadcast snapshot [A, dup] arrives BEFORE DELETE confirms
    const initialItems: Memory[] = [
      { type: 'section', text: 'A' },
      { type: 'item', text: 'dup' },
      { type: 'item', text: 'dup' },
    ];
    const { result: itemResult, rerender: rerenderItem } = renderHook(
      ({ rows }) => useMemories(rows, 'main'),
      { initialProps: { rows: initialItems } },
    );

    let itemPromise!: Promise<boolean>;
    act(() => {
      itemPromise = itemResult.current.deleteMemory('dup', 'item');
    });

    await act(async () => {
      rerenderItem({
        rows: [
          { type: 'section', text: 'A' },
          { type: 'item', text: 'dup' },
        ],
      });
    });

    await act(async () => {
      itemDelete.resolve(createJsonResponse({ ok: true }));
      expect(await itemPromise).toBe(true);
      vi.advanceTimersByTime(350);
    });
    expect(itemResult.current.memories).toEqual([
      { type: 'section', text: 'A' },
      { type: 'item', text: 'dup' },
    ]);
  });
});
