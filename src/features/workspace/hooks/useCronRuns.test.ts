import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CronJob } from './useCrons';
import type { SourceStatus } from '@/features/attention/types';
import { useCronRuns } from './useCronRuns';

const NOW = new Date(2026, 11, 7, 16, 0, 0).getTime();
const MINUTE = 60_000;
const HOUR = 3_600_000;
const LIVE: SourceStatus = { state: 'live', checkedAt: NOW };

function makeResponse(body: unknown, status = 200): Response {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => JSON.parse(raw),
    text: async () => raw,
  } as Response;
}

function makeCron(id: string, name: string, lastRunMs: number): CronJob {
  return {
    id,
    name,
    enabled: true,
    scheduleKind: 'every',
    payloadKind: 'agentTurn',
    lastRun: new Date(lastRunMs).toISOString(),
    lastStatus: 'ok',
  };
}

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

async function flush(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe('useCronRuns fault tolerance & accuracy', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    Reflect.deleteProperty(document, 'visibilityState');
    Reflect.deleteProperty(navigator, 'onLine');
  });

  it('does not expect a receipt for a skipped tick, but still checks manual and actual runs', async () => {
    const fetchMock = vi.fn(async () => makeResponse({ ok: true, result: { entries: [] } }));
    vi.stubGlobal('fetch', fetchMock);
    const job = { ...makeCron('watch', 'Watch', NOW - MINUTE), lastStatus: 'skipped' };
    const { result, rerender } = renderHook(
      ({ cron }: { cron: CronJob }) => useCronRuns({ active: true, crons: [cron], cronsStatus: LIVE, dayStart: NOW - HOUR }),
      { initialProps: { cron: job as CronJob } },
    );
    await flush(60_000);
    expect(result.current.dayStatus.state).toBe('live');
    expect(result.current.status.state).toBe('live');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    rerender({ cron: { ...job, lastManualAtMs: NOW - 2 * MINUTE } });
    await flush(50);
    expect(result.current.dayStatus.state).toBe('error');
    rerender({ cron: { ...job, lastStatus: 'ok' } });
    await flush(50);
    expect(result.current.dayStatus.state).toBe('error');
    vi.unstubAllGlobals();
  });

  it('rejects { ok: true, result: {} } without overwriting previous good runs[id] and surfaces error status', async () => {
    let call = 0;
    global.fetch = vi.fn(async () => {
      call += 1;
      if (call === 1) {
        return makeResponse({ ok: true, result: { entries: [{ ts: NOW - 10 * MINUTE, status: 'ok', summary: 'Good run' }] } });
      }
      return makeResponse({ ok: true, result: {} });
    }) as unknown as typeof fetch;

    const job1 = makeCron('c1', 'Health ping', NOW - 10 * MINUTE);
    const { result, rerender } = renderHook(
      ({ crons }) => useCronRuns({ active: true, crons, cronsStatus: LIVE, dayStart: NOW - HOUR }),
      { initialProps: { crons: [job1] } },
    );
    await flush(50);
    expect(result.current.runs.c1).toHaveLength(1);
    expect(result.current.status.state).toBe('live');

    rerender({ crons: [makeCron('c1', 'Health ping', NOW - 5 * MINUTE)] });
    await flush(50);

    expect(result.current.status.state).toBe('error');
    expect(result.current.runs.c1).toHaveLength(1);
  });

  it('loads all jobs that ran today, more than one batch of them', async () => {
    const dayStart = new Date(2026, 11, 7, 4, 0, 0).getTime();
    const crons = Array.from({ length: 35 }, (_, i) =>
      makeCron(`cron-${i + 1}`, `Cron Job ${i + 1}`, NOW - (i + 1) * MINUTE),
    );

    global.fetch = vi.fn(async () =>
      makeResponse({ ok: true, result: { entries: [{ ts: NOW - MINUTE, status: 'ok' }] } }),
    ) as unknown as typeof fetch;

    const { result } = renderHook(() =>
      useCronRuns({ active: true, crons, cronsStatus: LIVE, dayStart }),
    );
    await flush(100);

    expect(Object.keys(result.current.runs)).toHaveLength(35);
    expect(result.current.status.state).toBe('live');
  });

  it('times out a single hung cron /runs request independently so healthy sibling runs still settle', async () => {
    const signals: Record<string, AbortSignal> = {};
    global.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/c-hang/runs')) {
        if (init?.signal) signals.hang = init.signal;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        });
      }
      return Promise.resolve(makeResponse({ ok: true, result: { entries: [{ ts: NOW - 5 * MINUTE, status: 'ok', summary: 'Fast run' }] } }));
    }) as unknown as typeof fetch;

    const crons = [
      makeCron('c-hang', 'Hung job', NOW - 5 * MINUTE),
      makeCron('c-ok', 'Fast job', NOW - 5 * MINUTE),
    ];

    const { result } = renderHook(() =>
      useCronRuns({ active: true, crons, cronsStatus: LIVE, dayStart: NOW - HOUR }),
    );
    await flush(20_000);

    expect(signals.hang?.aborted).toBe(true);
    expect(result.current.runs['c-ok']).toHaveLength(1);
    expect(result.current.status.state).toBe('error');
    expect(result.current.status.error).toContain('Hung job');
  });

  it('pauses fetching while hidden or offline and catches up once when visible and online', async () => {
    const fetchMock = vi.fn(async () =>
      makeResponse({ ok: true, result: { entries: [{ ts: NOW - 5 * MINUTE, status: 'ok' }] } }),
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    setVisibility('hidden');
    const crons = [makeCron('c1', 'Health ping', NOW - 5 * MINUTE)];
    renderHook(() => useCronRuns({ active: true, crons, cronsStatus: LIVE, dayStart: NOW - HOUR }));
    await flush(50);
    expect(fetchMock).toHaveBeenCalledTimes(0);

    // Go offline while hidden, then become visible while still offline: must stay paused
    setOnline(false);
    setVisibility('visible');
    await flush(50);
    expect(fetchMock).toHaveBeenCalledTimes(0);

    // Coming online triggers single catch-up
    setOnline(true);
    await flush(50);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('publishes accepted job history together with error status on partial initial batch failure and retries only the failed job', async () => {
    let callsA = 0;
    let callsB = 0;
    global.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/crons/c-a/runs')) {
        callsA += 1;
        return makeResponse({
          ok: true,
          result: { entries: [{ ts: NOW - 5 * MINUTE, status: 'ok', summary: 'Recovered A' }] },
        });
      }
      if (url.includes('/api/crons/c-b/runs')) {
        callsB += 1;
        if (callsB === 1) return makeResponse({ ok: false, error: 'temporary' }, 500);
        return makeResponse({
          ok: true,
          result: { entries: [{ ts: NOW - 4 * MINUTE, status: 'ok', summary: 'Recovered B' }] },
        });
      }
      throw new Error(`Unexpected url: ${url}`);
    }) as unknown as typeof fetch;

    const crons = [
      makeCron('c-a', 'Job A', NOW - 5 * MINUTE),
      makeCron('c-b', 'Job B', NOW - 4 * MINUTE),
    ];

    const snapshots: Array<{ state: string; hasA: boolean; hasB: boolean }> = [];
    const { result } = renderHook(() => {
      const state = useCronRuns({ active: true, crons, cronsStatus: LIVE, dayStart: NOW - HOUR });
      snapshots.push({
        state: state.status.state,
        hasA: Boolean(state.runs['c-a']?.length),
        hasB: Boolean(state.runs['c-b']?.length),
      });
      return state;
    });

    await flush(50);

    // When error status lands, Job A's accepted run must already be present in the same commit.
    expect(result.current.status.state).toBe('error');
    expect(result.current.runs['c-a']).toHaveLength(1);
    expect(snapshots.some((snap) => snap.state === 'error' && !snap.hasA)).toBe(false);

    // Retry fires for Job B only, leaving Job A cached.
    await flush(15_100);
    expect(callsA).toBe(1);
    expect(callsB).toBe(2);
    expect(result.current.status.state).toBe('live');
    expect(result.current.runs['c-b']).toHaveLength(1);
  });

  it('names a job whose history broke off, keeps its receipts and completes them on retry', async () => {
    const ok = { ts: NOW - 5 * MINUTE, status: 'ok' };
    const failed = { ts: NOW - 50 * MINUTE, status: 'error' };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(makeResponse({ ok: true, result: { entries: [ok], partial: true, interrupted: true } }))
      .mockResolvedValueOnce(makeResponse({ ok: true, result: { entries: [ok, failed], partial: false } }));
    global.fetch = fetchMock as unknown as typeof fetch;
    const crons = [makeCron('one', 'Health ping', NOW - 6 * MINUTE)];
    const { result } = renderHook(() => useCronRuns({ active: true, crons, cronsStatus: LIVE, dayStart: NOW - HOUR }));
    await flush(50);
    expect(result.current.status).toEqual({ state: 'error', error: 'Health ping' });
    expect(result.current.runs.one).toHaveLength(1);
    await flush(15_100);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.current.status.state).toBe('live');
    expect(result.current.runs.one).toHaveLength(2);
    expect(result.current.partialJobs.size).toBe(0);
  });

  it('keeps the older receipts it has when a later read breaks off before them', async () => {
    const receipt = (minutes: number, status: string, extra = {}) => ({ ts: NOW - minutes * MINUTE, status, ...extra });
    const manual = receipt(55, 'ok', { manual: true });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(makeResponse({ ok: true, result: { entries: [receipt(5, 'ok', { runId: 'b' }), receipt(5, 'error', { runId: 'a' }), receipt(50, 'error'), manual], partial: false } }))
      .mockResolvedValueOnce(makeResponse({ ok: true, result: { entries: [receipt(1, 'ok'), receipt(5, 'ok', { runId: 'b' }), manual], partial: true, interrupted: true } }));
    global.fetch = fetchMock as unknown as typeof fetch;
    const { result, rerender } = renderHook(({ ran }) =>
      useCronRuns({ active: true, crons: [makeCron('one', 'Health ping', NOW - ran * MINUTE)], cronsStatus: LIVE, dayStart: NOW - HOUR }),
    { initialProps: { ran: 6 } });
    await flush(50);
    rerender({ ran: 2 });
    await flush(50);
    expect(result.current.status.state).toBe('error');
    expect(result.current.runs.one.map((entry) => (NOW - entry.at) / MINUTE).sort((a, b) => a - b)).toEqual([1, 5, 5, 50, 55]);
  });

  it('keeps today whole when only history before today could not be read', async () => {
    const page = (minutes: number[], gaps = ['history unavailable']) => makeResponse({ ok: true, result: {
      entries: minutes.map((ago) => ({ ts: NOW - ago * MINUTE, status: 'ok' })), partial: true, interrupted: true, gaps } });
    const read = async (...answers: Response[]) => {
      const fetchMock = vi.fn();
      for (const answer of answers) fetchMock.mockResolvedValueOnce(answer);
      fetchMock.mockResolvedValue(makeResponse({ ok: false, error: 'down' }, 502));
      global.fetch = fetchMock as unknown as typeof fetch;
      const crons = [makeCron('one', 'Health ping', NOW - 6 * MINUTE)];
      const { result } = renderHook(() =>
        useCronRuns({ active: true, crons, cronsStatus: LIVE, dayStart: NOW - HOUR, since: NOW - 24 * HOUR }));
      await flush(50);
      return { result, fetchMock };
    };

    const past = await read(page([5, 90]));
    expect(past.result.current.status).toEqual({ state: 'error', error: 'Health ping' });
    expect(past.result.current.dayStatus.state).toBe('live');
    expect(past.result.current.partialJobs.size).toBe(0);
    await flush(15_100);
    expect(past.fetchMock).toHaveBeenCalledTimes(2);
    expect(past.result.current.dayStatus).toEqual({ state: 'error', error: 'Health ping' });

    for (const answer of [page([5, 50]), page([5, 60]), page([5, 90], ['history unavailable', 'head not verified'])]) {
      const { result } = await read(answer);
      expect(result.current.dayStatus).toEqual({ state: 'error', error: 'Health ping' });
      expect(result.current.partialJobs.has('one')).toBe(true);
    }
  });

  it('does not answer for a new day until it is read, also when midnight passed while hidden', async () => {
    const fetchMock = vi.fn(async () => makeResponse({ ok: true, result: { entries: [{ ts: NOW }], partial: false } }));
    global.fetch = fetchMock as unknown as typeof fetch;
    const crons = [makeCron('one', 'Health ping', NOW)];
    const { result, rerender } = renderHook(({ dayStart }) =>
      useCronRuns({ active: true, crons, cronsStatus: LIVE, dayStart }),
    { initialProps: { dayStart: NOW - HOUR } });
    await flush();
    expect(result.current.status.state).toBe('live');

    let answer: (response: Response) => void = () => {};
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { answer = resolve; }));
    rerender({ dayStart: NOW + 8 * HOUR });
    await flush();
    expect(result.current.status.state).toBe('loading');
    expect(result.current.runs.one).toHaveLength(1);
    answer(makeResponse({ ok: true, result: { entries: [], partial: false } }));
    await flush();
    expect(result.current.status.state).toBe('live');

    setVisibility('hidden');
    rerender({ dayStart: NOW + 32 * HOUR });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.current.status.state).toBe('loading');
    setVisibility('visible');
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(result.current.status.state).toBe('live');
  });

  it('reports disappeared jobs, drops their receipts and resets coverage at midnight', async () => {
    const job = makeCron('one', 'One shot', NOW);
    const fetchMock = vi.fn(async () => makeResponse({ ok: true, result: { entries: [{ ts: NOW }], partial: false } }));
    global.fetch = fetchMock as unknown as typeof fetch;
    const { result, rerender } = renderHook(({ crons, dayStart }) =>
      useCronRuns({ active: true, crons, cronsStatus: LIVE, dayStart }),
    { initialProps: { crons: [job], dayStart: NOW - HOUR } });
    await flush();
    expect(fetchMock).toHaveBeenCalledWith('/api/crons/one/runs', expect.objectContaining({
      headers: { 'X-Nerve-Run-Since': String(NOW - HOUR) },
    }));
    expect(result.current.runs.one).toHaveLength(1);
    rerender({ crons: [], dayStart: NOW - HOUR });
    expect(result.current.runs).toEqual({});
    expect(result.current.missingJobs).toBe(true);
    rerender({ crons: [], dayStart: NOW + 8 * HOUR });
    expect(result.current.missingJobs).toBe(false);
  });
});
