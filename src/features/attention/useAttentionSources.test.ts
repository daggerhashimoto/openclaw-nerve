import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KanbanTask } from '@/features/kanban/types';
import type { KanbanProposal } from '@/features/kanban/hooks/useProposals';
import { useAttentionSources } from './useAttentionSources';
import { useKanban } from '@/features/kanban/hooks/useKanban';
import { useProposals } from '@/features/kanban/hooks/useProposals';

const NOW = Date.UTC(2026, 10, 27, 8, 22);

const TASK: KanbanTask = {
  id: 't1',
  title: 'Fix the backup',
  status: 'review',
  priority: 'normal',
  createdBy: 'operator',
  createdAt: NOW - 86_400_000,
  updatedAt: NOW - 3_600_000,
  version: 1,
  labels: [],
  columnOrder: 0,
  feedback: [],
};

const PROPOSAL: KanbanProposal = {
  id: 'p1',
  type: 'create',
  payload: { title: 'Write release notes' },
  proposedBy: 'agent:kim',
  proposedAt: NOW - 3_600_000,
  status: 'pending',
  version: 1,
};

const RAW_CRON = {
  id: 'c1',
  name: 'Nightly backup',
  enabled: true,
  schedule: { kind: 'cron', expr: '0 2 * * *' },
  state: { lastStatus: 'ok', lastRunAtMs: NOW - 3_600_000 },
};

function jsonResponse(data: unknown, init?: { ok?: boolean; status?: number }): Response {
  return {
    ok: init?.ok ?? true,
    status: init?.status ?? 200,
    json: async () => data,
  } as Response;
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function pathOf(input: RequestInfo | URL): string {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  return raw;
}

interface Routes {
  tasks: (url: string) => Response | Promise<Response>;
  proposals: () => Response | Promise<Response>;
  crons: () => Response | Promise<Response>;
}

function installFetch(overrides: Partial<Routes> = {}) {
  const routes: Routes = {
    tasks: () => jsonResponse({ items: [TASK], total: 1, limit: 200, offset: 0, hasMore: false }),
    proposals: () => jsonResponse({ proposals: [PROPOSAL] }),
    crons: () => jsonResponse({ ok: true, result: { jobs: [RAW_CRON] } }),
    ...overrides,
  };
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    void init;
    const url = pathOf(input);
    if (url.startsWith('/api/kanban/tasks')) return routes.tasks(url);
    if (url.startsWith('/api/kanban/proposals')) return routes.proposals();
    if (url.startsWith('/api/crons')) return routes.crons();
    return jsonResponse({ error: 'Unexpected request' }, { ok: false, status: 500 });
  });
  global.fetch = mock as unknown as typeof fetch;
  return mock;
}

function urls(mock: ReturnType<typeof installFetch>): string[] {
  return mock.mock.calls.map(([input]) => pathOf(input));
}

function countOf(mock: ReturnType<typeof installFetch>, prefix: string): number {
  return urls(mock).filter((url) => url.startsWith(prefix)).length;
}

async function flush(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe('useAttentionSources', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('fetches all three when active and none when inactive', async () => {
    const fetchMock = installFetch();

    const { rerender } = renderHook(
      ({ active }) => useAttentionSources({ active, kanbanEnabled: true }),
      { initialProps: { active: false } },
    );
    await flush(120_000);

    expect(fetchMock).not.toHaveBeenCalled();

    rerender({ active: true });
    await flush();

    expect(urls(fetchMock).sort()).toEqual([
      '/api/crons',
      '/api/kanban/proposals?status=pending',
      '/api/kanban/tasks?limit=200',
    ]);
  });

  it('shares the same unfiltered board reads with Tasks and keeps fleet counts independent of search', async () => {
    const fetchMock = installFetch({
      tasks: url => jsonResponse({ items: url.includes('q=missing') ? [] : [TASK], hasMore: false }),
    });
    const { result } = renderHook(() => ({
      fleet: useAttentionSources({ active: true, kanbanEnabled: true, countsOnly: true, kanbanPollMs: 15_000 }),
      board: useKanban(),
      inbox: useProposals(),
    }));
    await flush();
    expect(countOf(fetchMock, '/api/kanban/tasks')).toBe(1);
    expect(countOf(fetchMock, '/api/kanban/proposals')).toBe(1);
    expect(result.current.fleet.tasks).toBe(result.current.board.tasks);
    expect(result.current.fleet.proposals).toBe(result.current.inbox.proposals);
    act(() => result.current.board.setFilters({ q: 'missing', labels: [], priority: [], assignee: '' }));
    await flush();
    expect(result.current.board.tasks).toEqual([]);
    expect(result.current.fleet.tasks).toEqual([TASK]);
  });

  it.each([450, 2_500, 4_200])('shares board ticks staggered by %i ms while letting a manual refresh through', async (offset) => {
    const fetchMock = installFetch();
    const fleet = renderHook(() => useAttentionSources({ active: true, kanbanEnabled: true, countsOnly: true, kanbanPollMs: 15_000 }));
    await flush(offset);
    renderHook(() => useKanban());
    renderHook(() => useProposals());
    await flush();
    fetchMock.mockClear();
    await flush(15_000);
    expect(countOf(fetchMock, '/api/kanban/tasks')).toBe(3);
    expect(countOf(fetchMock, '/api/kanban/proposals')).toBe(3);
    act(() => fleet.result.current.refresh());
    await flush();
    expect(countOf(fetchMock, '/api/kanban/tasks')).toBe(4);
    expect(countOf(fetchMock, '/api/kanban/proposals')).toBe(4);
  });

  it('exposes the fetched tasks, proposals and crons as live', async () => {
    installFetch();

    const { result } = renderHook(() => useAttentionSources({ active: true, kanbanEnabled: true }));
    await flush();

    expect(result.current.tasks).toEqual([TASK]);
    expect(result.current.proposals).toEqual([PROPOSAL]);
    expect(result.current.crons).toHaveLength(1);
    expect(result.current.crons[0]).toMatchObject({ id: 'c1', name: 'Nightly backup', enabled: true });
    expect(result.current.sources).toEqual({
      tasks: { state: 'live', checkedAt: NOW },
      proposals: { state: 'live', checkedAt: NOW },
      crons: { state: 'live', checkedAt: NOW },
    });
  });

  it('starts every source as loading until the first response', async () => {
    const pending = createDeferred<Response>();
    installFetch({ tasks: () => pending.promise });

    const { result } = renderHook(() => useAttentionSources({ active: true, kanbanEnabled: true }));

    expect(result.current.sources.tasks).toEqual({ state: 'loading' });
    expect(result.current.sources.proposals).toEqual({ state: 'loading' });
    expect(result.current.sources.crons).toEqual({ state: 'loading' });

    await flush();

    expect(result.current.sources.tasks).toEqual({ state: 'loading' });
    expect(result.current.sources.proposals.state).toBe('live');
    expect(result.current.sources.crons.state).toBe('live');

    pending.resolve(jsonResponse({ items: [TASK], total: 1, limit: 200, offset: 0, hasMore: false }));
    await flush();

    expect(result.current.sources.tasks.state).toBe('live');
  });

  it('polls tasks every 5s and crons every 60s', async () => {
    const fetchMock = installFetch();

    renderHook(() => useAttentionSources({ active: true, kanbanEnabled: true }));
    await flush();

    expect(countOf(fetchMock, '/api/kanban/tasks')).toBe(1);
    expect(countOf(fetchMock, '/api/kanban/proposals')).toBe(1);
    expect(countOf(fetchMock, '/api/crons')).toBe(1);

    await flush(5_000);

    expect(countOf(fetchMock, '/api/kanban/tasks')).toBe(2);
    expect(countOf(fetchMock, '/api/kanban/proposals')).toBe(2);
    expect(countOf(fetchMock, '/api/crons')).toBe(1);

    await flush(55_000);

    expect(countOf(fetchMock, '/api/kanban/tasks')).toBe(13);
    expect(countOf(fetchMock, '/api/kanban/proposals')).toBe(13);
    expect(countOf(fetchMock, '/api/crons')).toBe(2);
  });

  it('follows tasks pagination and merges every page', async () => {
    const second: KanbanTask = { ...TASK, id: 't2', title: 'Rotate the logs' };
    const fetchMock = installFetch({
      tasks: (url) => (url.includes('offset=1')
        ? jsonResponse({ items: [second], total: 2, limit: 1, offset: 1, hasMore: false })
        : jsonResponse({ items: [TASK], total: 2, limit: 1, offset: 0, hasMore: true })),
    });

    const { result } = renderHook(() => useAttentionSources({ active: true, kanbanEnabled: true }));
    await flush();

    expect(urls(fetchMock).filter((url) => url.startsWith('/api/kanban/tasks'))).toEqual([
      '/api/kanban/tasks?limit=200',
      '/api/kanban/tasks?limit=200&offset=1',
    ]);
    expect(result.current.tasks).toEqual([TASK, second]);
    expect(result.current.sources.tasks).toEqual({ state: 'live', checkedAt: NOW });
  });

  it('a poll tick does not abort a request that is still pending', async () => {
    const pending = createDeferred<Response>();
    const signals: AbortSignal[] = [];
    const fetchMock = installFetch({ tasks: () => pending.promise });
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (pathOf(input).startsWith('/api/kanban/tasks') && init?.signal) signals.push(init.signal);
      return base(input, init);
    });

    const { result } = renderHook(() => useAttentionSources({ active: true, kanbanEnabled: true }));
    await flush(15_000);

    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(false);
    expect(countOf(fetchMock, '/api/kanban/proposals')).toBe(4);

    pending.resolve(jsonResponse({ items: [TASK], total: 1, limit: 200, offset: 0, hasMore: false }));
    await flush();

    expect(result.current.tasks).toEqual([TASK]);
    expect(result.current.sources.tasks.state).toBe('live');

    await flush(5_000);
    expect(signals).toHaveLength(2);
  });

  it('a failed crons request marks crons error and keeps previous jobs', async () => {
    let failCrons = false;
    installFetch({
      crons: () =>
        failCrons
          ? jsonResponse({ ok: false, error: 'gateway down' }, { ok: false, status: 502 })
          : jsonResponse({ ok: true, result: { jobs: [RAW_CRON] } }),
    });

    const { result } = renderHook(() => useAttentionSources({ active: true, kanbanEnabled: true }));
    await flush();

    expect(result.current.crons).toHaveLength(1);
    expect(result.current.sources.crons.state).toBe('live');

    failCrons = true;
    await flush(60_000);

    expect(result.current.sources.crons).toEqual({ state: 'error', error: 'gateway down' });
    expect(result.current.crons).toHaveLength(1);
    expect(result.current.sources.tasks.state).toBe('live');
    expect(result.current.sources.proposals.state).toBe('live');
  });

  it('a failed tasks request reports the HTTP status and keeps previous tasks', async () => {
    let failTasks = false;
    installFetch({
      tasks: () =>
        failTasks
          ? jsonResponse({}, { ok: false, status: 503 })
          : jsonResponse({ items: [TASK], total: 1, limit: 200, offset: 0, hasMore: false }),
    });

    const { result } = renderHook(() => useAttentionSources({ active: true, kanbanEnabled: true }));
    await flush();

    failTasks = true;
    await flush(5_000);

    expect(result.current.sources.tasks).toEqual({ state: 'error', error: 'HTTP 503' });
    expect(result.current.tasks).toEqual([TASK]);

    failTasks = false;
    await flush(5_000);

    expect(result.current.sources.tasks).toEqual({ state: 'live', checkedAt: NOW + 10_000 });
  });

  it('a network failure marks the source error with the message', async () => {
    installFetch({
      proposals: () => {
        throw new Error('Failed to fetch');
      },
    });

    const { result } = renderHook(() => useAttentionSources({ active: true, kanbanEnabled: true }));
    await flush();

    expect(result.current.sources.proposals).toEqual({ state: 'error', error: 'Failed to fetch' });
    expect(result.current.proposals).toEqual([]);
  });

  it('kanban disabled marks tasks and proposals off and skips their requests', async () => {
    const fetchMock = installFetch();

    const { result } = renderHook(() => useAttentionSources({ active: true, kanbanEnabled: false }));
    await flush(10_000);

    expect(result.current.sources.tasks).toEqual({ state: 'off' });
    expect(result.current.sources.proposals).toEqual({ state: 'off' });
    expect(result.current.sources.crons.state).toBe('live');
    expect(countOf(fetchMock, '/api/kanban')).toBe(0);
    expect(countOf(fetchMock, '/api/crons')).toBe(1);
  });

  it('turning kanban back on fetches tasks and proposals again', async () => {
    const fetchMock = installFetch();

    const { result, rerender } = renderHook(
      ({ kanbanEnabled }) => useAttentionSources({ active: true, kanbanEnabled }),
      { initialProps: { kanbanEnabled: false } },
    );
    await flush();

    expect(countOf(fetchMock, '/api/kanban')).toBe(0);

    rerender({ kanbanEnabled: true });
    await flush();

    expect(countOf(fetchMock, '/api/kanban/tasks')).toBe(1);
    expect(countOf(fetchMock, '/api/kanban/proposals')).toBe(1);
    expect(result.current.sources.tasks.state).toBe('live');
    expect(result.current.sources.proposals.state).toBe('live');
  });

  it('refresh fetches every enabled source at once and does nothing while inactive', async () => {
    const fetchMock = installFetch();

    const { result, rerender } = renderHook(
      ({ active }) => useAttentionSources({ active, kanbanEnabled: true }),
      { initialProps: { active: true } },
    );
    await flush();
    fetchMock.mockClear();

    act(() => {
      result.current.refresh();
    });
    await flush();

    expect(urls(fetchMock).sort()).toEqual([
      '/api/crons',
      '/api/kanban/proposals?status=pending',
      '/api/kanban/tasks?limit=200',
    ]);

    rerender({ active: false });
    fetchMock.mockClear();

    act(() => {
      result.current.refresh();
    });
    await flush();

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('stops polling and aborts in-flight requests when deactivated', async () => {
    const signals: AbortSignal[] = [];
    const never = new Promise<Response>(() => {});
    const fetchMock = installFetch({ tasks: () => never, proposals: () => never, crons: () => never });
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (init?.signal) signals.push(init.signal);
      return base(input, init);
    });

    const { rerender } = renderHook(
      ({ active }) => useAttentionSources({ active, kanbanEnabled: true }),
      { initialProps: { active: true } },
    );
    await flush();

    expect(signals.length).toBe(3);
    expect(signals.every((signal) => !signal.aborted)).toBe(true);

    rerender({ active: false });
    await flush();

    expect(signals.every((signal) => signal.aborted)).toBe(true);

    fetchMock.mockClear();
    await flush(120_000);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('aborts in-flight requests on unmount', async () => {
    const signals: AbortSignal[] = [];
    const never = new Promise<Response>(() => {});
    const fetchMock = installFetch({ tasks: () => never, proposals: () => never, crons: () => never });
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (init?.signal) signals.push(init.signal);
      return base(input, init);
    });

    const { unmount } = renderHook(() => useAttentionSources({ active: true, kanbanEnabled: true }));
    await flush();

    unmount();

    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });

  it('ignores a response that arrives after the request was aborted', async () => {
    const late = createDeferred<Response>();
    installFetch({ tasks: () => late.promise });

    const { result, rerender } = renderHook(
      ({ active }) => useAttentionSources({ active, kanbanEnabled: true }),
      { initialProps: { active: true } },
    );
    await flush();

    rerender({ active: false });
    late.resolve(jsonResponse({ items: [TASK], total: 1, limit: 200, offset: 0, hasMore: false }));
    await flush();

    expect(result.current.tasks).toEqual([]);
    expect(result.current.sources.tasks).toEqual({ state: 'loading' });
  });

  describe('fault tolerance & pagination accuracy', () => {
    function setVisibility(state: 'visible' | 'hidden') {
      act(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
        document.dispatchEvent(new Event('visibilitychange'));
      });
    }

    function setOnline(online: boolean) {
      act(() => {
        Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => online });
        window.dispatchEvent(new Event(online ? 'online' : 'offline'));
      });
    }

    afterEach(() => {
      Reflect.deleteProperty(document, 'visibilityState');
      Reflect.deleteProperty(navigator, 'onLine');
    });

    it('rejects null or malformed elements in tasks and proposals arrays, preserving last good data and surfacing error', async () => {
      let badTasks = false;
      let badProposals = false;
      installFetch({
        tasks: () => badTasks
          ? jsonResponse({ items: [null], total: 1, limit: 200, offset: 0, hasMore: false })
          : jsonResponse({ items: [TASK], total: 1, limit: 200, offset: 0, hasMore: false }),
        proposals: () => badProposals
          ? jsonResponse({ proposals: [null] })
          : jsonResponse({ proposals: [PROPOSAL] }),
      });

      const { result } = renderHook(() => useAttentionSources({ active: true, kanbanEnabled: true }));
      await flush();
      expect(result.current.tasks).toEqual([TASK]);
      expect(result.current.proposals).toEqual([PROPOSAL]);

      badTasks = true;
      badProposals = true;
      await flush(5_000);

      expect(result.current.sources.tasks.state).toBe('error');
      expect(result.current.sources.proposals.state).toBe('error');
      expect(result.current.tasks).toEqual([TASK]);
      expect(result.current.proposals).toEqual([PROPOSAL]);
    });

    it('rejects /api/crons 200 { ok: true, result: {} } (missing jobs array), preserving last good crons and surfacing error', async () => {
      let missingJobs = false;
      installFetch({
        crons: () => missingJobs
          ? jsonResponse({ ok: true, result: {} })
          : jsonResponse({ ok: true, result: { jobs: [RAW_CRON] } }),
      });

      const { result } = renderHook(() => useAttentionSources({ active: true, kanbanEnabled: true }));
      await flush();
      expect(result.current.crons).toHaveLength(1);
      expect(result.current.sources.crons.state).toBe('live');

      missingJobs = true;
      await flush(60_000);

      expect(result.current.sources.crons).toEqual({ state: 'error', error: 'Unexpected response' });
      expect(result.current.crons).toHaveLength(1);
    });

    it('rejects /api/crons non-record job entries like [null], preserving last good crons and surfacing error', async () => {
      let badEntry = false;
      installFetch({
        crons: () => badEntry
          ? jsonResponse({ ok: true, result: { jobs: [null] } })
          : jsonResponse({ ok: true, result: { jobs: [RAW_CRON] } }),
      });

      const { result } = renderHook(() => useAttentionSources({ active: true, kanbanEnabled: true }));
      await flush();
      expect(result.current.crons).toHaveLength(1);

      badEntry = true;
      await flush(60_000);

      expect(result.current.sources.crons).toEqual({ state: 'error', error: 'Unexpected response' });
      expect(result.current.crons).toHaveLength(1);
    });

    it.each([
      ['top-level array', [RAW_CRON], undefined],
      ['result.jobs', { jobs: [RAW_CRON] }, undefined],
      ['result.details.jobs', { details: { jobs: [RAW_CRON] } }, undefined],
      ['top-level partial', { jobs: [RAW_CRON], partial: true }, true],
      ['top-level hasMore', { jobs: [RAW_CRON], hasMore: true }, true],
      ['details hasMore', { details: { jobs: [RAW_CRON], hasMore: true } }, true],
    ])('decodes /api/crons %s shape and preserves listPartial metadata', async (_label, cronResult, expectedPartial) => {
      installFetch({
        crons: () => jsonResponse({ ok: true, result: cronResult }),
      });

      const { result } = renderHook(() => useAttentionSources({ active: true, kanbanEnabled: true }));
      await flush();

      expect(result.current.sources.crons.state).toBe('live');
      expect(result.current.crons).toHaveLength(1);
      expect(result.current.crons[0]).toMatchObject({ id: 'c1', name: 'Nightly backup' });
      expect(result.current.crons[0].listPartial).toBe(expectedPartial);
    });

    it('clears prior crons and stays live on a genuine empty /api/crons response', async () => {
      let empty = false;
      installFetch({
        crons: () => jsonResponse({ ok: true, result: { jobs: empty ? [] : [RAW_CRON] } }),
      });

      const { result } = renderHook(() => useAttentionSources({ active: true, kanbanEnabled: true }));
      await flush();
      expect(result.current.crons).toHaveLength(1);
      expect(result.current.sources.crons.state).toBe('live');

      empty = true;
      await flush(60_000);

      expect(result.current.crons).toEqual([]);
      expect(result.current.sources.crons.state).toBe('live');
    });

    it('deduplicates tasks that shift across page boundaries during >200 task pagination', async () => {
      const page1 = Array.from({ length: 200 }, (_, i) => ({ ...TASK, id: `t-${i + 1}`, title: `Task ${i + 1}` }));
      const page2 = [
        { ...TASK, id: 't-200', title: 'Task 200' },
        ...Array.from({ length: 34 }, (_, i) => ({ ...TASK, id: `t-${201 + i}`, title: `Task ${201 + i}` })),
      ];
      installFetch({
        tasks: (url) => (url.includes('offset=200')
          ? jsonResponse({ items: page2, total: 235, limit: 200, offset: 200, hasMore: false })
          : jsonResponse({ items: page1, total: 235, limit: 200, offset: 0, hasMore: true })),
      });

      const { result } = renderHook(() => useAttentionSources({ active: true, kanbanEnabled: true }));
      await flush();

      const ids = result.current.tasks.map((t) => t.id);
      expect(ids.length).toBe(new Set(ids).size);
      expect(ids).toHaveLength(234);
    });

    it('times out and aborts hung requests, preserves last good data, exposes error, and recovers when responses return', async () => {
      let hangTasks = false;
      const taskSignals: AbortSignal[] = [];
      const fetchMock = installFetch({
        tasks: () => jsonResponse({ items: [TASK], total: 1, limit: 200, offset: 0, hasMore: false }),
      });
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => {
        if (pathOf(input).startsWith('/api/kanban/tasks')) {
          if (init?.signal) taskSignals.push(init.signal);
          if (hangTasks) {
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => {
                reject(new DOMException('The operation was aborted.', 'AbortError'));
              });
            });
          }
        }
        return base(input, init);
      });

      const { result } = renderHook(() => useAttentionSources({ active: true, kanbanEnabled: true }));
      await flush();
      expect(result.current.sources.tasks.state).toBe('live');

      hangTasks = true;
      await flush(5_000);
      const hungSignal = taskSignals.at(-1);
      expect(hungSignal).toBeDefined();

      await flush(20_000);
      expect(hungSignal!.aborted).toBe(true);
      expect(result.current.sources.tasks.state).toBe('error');
      expect(result.current.tasks).toEqual([TASK]);

      hangTasks = false;
      await flush(5_000);
      expect(result.current.sources.tasks.state).toBe('live');
    });

    it('pauses polling while hidden and runs exactly one coalesced catch-up refresh on return even if refresh() also fires', async () => {
      const fetchMock = installFetch();
      const { result } = renderHook(() => useAttentionSources({ active: true, kanbanEnabled: true }));
      await flush();

      setVisibility('hidden');
      fetchMock.mockClear();
      await flush(6 * 60_000);

      expect(countOf(fetchMock, '/api/kanban/tasks')).toBe(0);
      expect(countOf(fetchMock, '/api/kanban/proposals')).toBe(0);
      expect(countOf(fetchMock, '/api/crons')).toBe(0);

      setVisibility('visible');
      act(() => { result.current.refresh(); });
      await flush(50);

      expect(countOf(fetchMock, '/api/kanban/tasks')).toBe(1);
      expect(countOf(fetchMock, '/api/kanban/proposals')).toBe(1);
      expect(countOf(fetchMock, '/api/crons')).toBe(1);
    });

    it('pauses polling while offline and triggers one immediate recovery fetch on online', async () => {
      const fetchMock = installFetch();
      renderHook(() => useAttentionSources({ active: true, kanbanEnabled: true }));
      await flush();

      setOnline(false);
      fetchMock.mockClear();
      await flush(20_000);

      expect(countOf(fetchMock, '/api/kanban/tasks')).toBe(0);
      expect(countOf(fetchMock, '/api/kanban/proposals')).toBe(0);
      expect(countOf(fetchMock, '/api/crons')).toBe(0);

      setOnline(true);
      await flush(50);

      expect(countOf(fetchMock, '/api/kanban/tasks')).toBe(1);
      expect(countOf(fetchMock, '/api/kanban/proposals')).toBe(1);
      expect(countOf(fetchMock, '/api/crons')).toBe(1);
    });
  });

  it('never issues a non-GET request', async () => {
    const fetchMock = installFetch();

    const { result } = renderHook(() => useAttentionSources({ active: true, kanbanEnabled: true }));
    await flush(120_000);
    act(() => {
      result.current.refresh();
    });
    await flush();

    expect(fetchMock.mock.calls.length).toBeGreaterThan(3);
    for (const [, init] of fetchMock.mock.calls) {
      const method = (init as RequestInit | undefined)?.method;
      expect(method === undefined || method === 'GET').toBe(true);
      expect((init as RequestInit | undefined)?.body).toBeUndefined();
    }
  });

  it('stamps fresh source statuses on visibility resume even when data is unchanged, while interval polls stay no-op', async () => {
    installFetch();
    const { result } = renderHook(() => useAttentionSources({ active: true, kanbanEnabled: true }));
    await flush();

    const initialTasks = result.current.sources.tasks;
    const initialProposals = result.current.sources.proposals;
    const initialCrons = result.current.sources.crons;
    expect(initialTasks.state).toBe('live');

    // Unchanged 5s interval poll must preserve status object identities (0 re-render churn).
    await flush(5_000);
    expect(result.current.sources.tasks).toBe(initialTasks);
    expect(result.current.sources.proposals).toBe(initialProposals);

    // Hide for 30 minutes and resume: status must stamp fresh checkedAt so a resume gate disarms.
    const setVis = (state: 'visible' | 'hidden') => {
      act(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
        document.dispatchEvent(new Event('visibilitychange'));
      });
    };
    setVis('hidden');
    await flush(30 * 60_000);
    setVis('visible');
    await flush(50);

    expect(result.current.sources.tasks).not.toBe(initialTasks);
    expect(result.current.sources.proposals).not.toBe(initialProposals);
    expect(result.current.sources.crons).not.toBe(initialCrons);
    expect(result.current.sources.tasks.checkedAt).toBeGreaterThan(initialTasks.checkedAt ?? 0);
  });

  it('stamps a fresh error status on repeated HTTP 500 during explicit refresh while skipping unchanged interval poll errors', async () => {
    global.fetch = vi.fn(async () => jsonResponse({ error: 'down' }, { ok: false, status: 500 })) as unknown as typeof fetch;

    const { result } = renderHook(() => useAttentionSources({ active: true, kanbanEnabled: true }));
    await flush();

    const firstError = result.current.sources.tasks;
    expect(firstError.state).toBe('error');

    // Unchanged interval poll failure keeps the same status object (0 extra commits).
    await flush(5_000);
    expect(result.current.sources.tasks).toBe(firstError);

    // Explicit refresh stamps a fresh error status object so an armed refresh gate completes.
    act(() => {
      result.current.refresh();
    });
    await flush();
    expect(result.current.sources.tasks.state).toBe('error');
    expect(result.current.sources.tasks).not.toBe(firstError);
  });
});
