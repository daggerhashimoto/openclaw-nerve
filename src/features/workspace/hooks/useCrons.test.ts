import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { normalizeCronJob, useCrons } from './useCrons';

describe('normalizeCronJob', () => {
  it('does not give a manual spawn the scheduler’s last status or time', () => {
    const job = normalizeCronJob({ id: 'job', state: {
      lastRunAtMs: 2000, lastManualAtMs: 2000, schedulerLastRunAtMs: 1000, lastRunStatus: 'error',
    } });
    expect(job.lastRun).toBe(new Date(1000).toISOString());
    expect(job.lastStatus).toBe('error');
    expect(job.lastManualAtMs).toBe(2000);
  });


  it('preserves explicit root routing fields from the gateway', () => {
    const job = normalizeCronJob({
      id: 'cron-1',
      sessionTarget: 'main',
      sessionKey: 'agent:reviewer:main',
      payload: {
        kind: 'systemEvent',
        text: 'Reminder',
      },
      schedule: {
        kind: 'every',
        everyMs: 300000,
      },
      enabled: true,
    });

    expect(job.sessionTarget).toBe('main');
    expect(job.sessionKey).toBe('agent:reviewer:main');
    expect(job.agentId).toBeUndefined();
    expect(job.payloadKind).toBe('systemEvent');
    expect(job.message).toBe('Reminder');
  });

  it('leaves legacy jobs without a session key unassigned', () => {
    const job = normalizeCronJob({
      id: 'cron-2',
      payload: {
        kind: 'agentTurn',
        message: 'Summarize',
      },
      schedule: {
        kind: 'cron',
        expr: '0 9 * * *',
      },
      enabled: true,
    });

    expect(job.sessionTarget).toBeUndefined();
    expect(job.sessionKey).toBeUndefined();
  });

  it('keeps the agent the gateway runs a job under', () => {
    const job = normalizeCronJob({
      id: 'cron-3',
      agentId: 'linus',
      sessionKey: 'agent:linus:main',
      sessionTarget: 'isolated',
      payload: { kind: 'agentTurn', message: 'Review PRs' },
      schedule: { kind: 'every', everyMs: 3600000 },
      enabled: false,
    });

    expect(job.agentId).toBe('linus');
    expect(job.enabled).toBe(false);
  });
});

describe('useCrons runJob', () => {
  const job = { id: 'cron-1', payload: { kind: 'agentTurn', message: 'go' }, schedule: { kind: 'every', everyMs: 60000 }, enabled: true };

  function mockFetch(runResponse: unknown, state = {}) {
    const fetchMock = vi.fn(async (url: string) => {
      const body = url === '/api/crons' ? { ok: true, result: { jobs: [{ ...job, state }] } } : runResponse;
      return { ok: true, status: 200, json: async () => body };
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps the last completed timestamp and status together while a rerun is queued', async () => {
    const lastRunAtMs = Date.now() - 60_000;
    mockFetch({ ok: true, result: { ok: true, enqueued: true, runId: 'run-1' } }, { lastRunAtMs, lastStatus: 'ok' });
    const { result } = renderHook(() => useCrons());
    await waitFor(() => expect(result.current.jobs).toHaveLength(1));

    let started: boolean | undefined;
    await act(async () => {
      started = await result.current.runJob('cron-1');
    });

    expect(started).toBe(true);
    expect(result.current.jobs[0]).toMatchObject({ lastRun: new Date(lastRunAtMs).toISOString(), lastStatus: 'ok' });
    expect(result.current.error).toBeNull();
  });

  it('leaves lastRun alone and reports it when the job is already running', async () => {
    mockFetch({ ok: true, ran: false, reason: 'already-running', result: { ok: true, ran: false, reason: 'already-running' } });
    const { result } = renderHook(() => useCrons());
    await waitFor(() => expect(result.current.jobs).toHaveLength(1));

    let started: boolean | undefined;
    await act(async () => {
      started = await result.current.runJob('cron-1');
    });

    expect(started).toBe(false);
    expect(result.current.jobs[0].lastRun).toBeUndefined();
    expect(result.current.error).toBe('This job is already running.');
  });

  it('names the reason when the gateway skipped the run for another cause', async () => {
    mockFetch({ ok: true, ran: false, reason: 'not-due', result: { ok: true, ran: false, reason: 'not-due' } });
    const { result } = renderHook(() => useCrons());
    await waitFor(() => expect(result.current.jobs).toHaveLength(1));

    let started: boolean | undefined;
    await act(async () => {
      started = await result.current.runJob('cron-1');
    });

    expect(started).toBe(false);
    expect(result.current.jobs[0].lastRun).toBeUndefined();
    expect(result.current.error).toBe('The job was not started (not-due).');
  });
});

describe('useCrons refreshing', () => {
  const POLL_MS = 30_000;
  const RUN_REFRESH_MS = 5_000;

  const rawJob = (state: Record<string, unknown> = {}) => ({
    id: 'cron-1',
    payload: { kind: 'agentTurn', message: 'go' },
    schedule: { kind: 'every', everyMs: 60000 },
    enabled: true,
    state,
  });

  let jobState: Record<string, unknown>;
  let fetchMock: ReturnType<typeof vi.fn>;
  let visibility: 'visible' | 'hidden';

  const jobsCalls = () => fetchMock.mock.calls.filter(([url]) => url === '/api/crons').length;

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
    jobState = {};
    visibility = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    fetchMock = vi.fn(async (url: string) => {
      const body = url === '/api/crons'
        ? { ok: true, result: { jobs: [rawJob(jobState)] } }
        : { ok: true, result: { ok: true, enqueued: true } };
      return { ok: true, status: 200, json: async () => body };
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('skips a shared badge read but loads immediately on opening the tab', async () => {
    const { result, rerender } = renderHook(
      (active: boolean) => useCrons({ active, loadBadge: false }), { initialProps: false },
    );
    await advance(POLL_MS);
    expect(jobsCalls()).toBe(0);
    rerender(true);
    await advance(0);
    expect(jobsCalls()).toBe(1);
    expect(result.current.jobs).toHaveLength(1);
    rerender(false);
    await advance(POLL_MS);
    expect(jobsCalls()).toBe(1);
  });

  it('fetches its own badge once if the background reader fails', async () => {
    const { rerender } = renderHook(
      (loadBadge: boolean) => useCrons({ loadBadge }), { initialProps: false },
    );
    expect(jobsCalls()).toBe(0);
    rerender(true);
    await advance(0);
    rerender(false);
    rerender(true);
    expect(jobsCalls()).toBe(1);
  });

  it('loads the jobs once when it is not in view, and never polls', async () => {
    const { result } = renderHook(() => useCrons());
    await advance(0);
    expect(result.current.jobs).toHaveLength(1);

    await advance(POLL_MS * 4);
    expect(jobsCalls()).toBe(1);
  });

  it('polls every 30 seconds while the tab is in view, so a run that finished or failed shows up', async () => {
    const { result } = renderHook(() => useCrons({ active: true }));
    await advance(0);
    expect(jobsCalls()).toBe(1);
    expect(result.current.jobs[0].lastStatus).toBeUndefined();

    jobState = { lastStatus: 'error', lastError: 'boom', lastRunAtMs: Date.now(), nextRunAtMs: Date.now() + 60_000 };
    await advance(POLL_MS);

    expect(jobsCalls()).toBe(2);
    expect(result.current.jobs[0].lastStatus).toBe('error');
    expect(result.current.jobs[0].lastError).toBe('boom');

    await advance(POLL_MS);
    expect(jobsCalls()).toBe(3);
  });

  it('does not flash the loading state on a background poll', async () => {
    const { result } = renderHook(() => useCrons({ active: true }));
    await advance(0);

    let release: () => void = () => {};
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve({ ok: true, status: 200, json: async () => ({ ok: true, result: { jobs: [rawJob()] } }) });
    }));
    await advance(POLL_MS);
    expect(result.current.isLoading).toBe(false);

    await act(async () => { release(); });
  });

  it('refetches when the tab becomes active, and stops polling when it is left', async () => {
    const { rerender } = renderHook(({ active }) => useCrons({ active }), { initialProps: { active: false } });
    await advance(0);
    expect(jobsCalls()).toBe(1);

    rerender({ active: true });
    await advance(0);
    expect(jobsCalls()).toBe(2);

    await advance(POLL_MS);
    expect(jobsCalls()).toBe(3);

    rerender({ active: false });
    await advance(POLL_MS * 4);
    expect(jobsCalls()).toBe(3);
  });

  it('stops polling while the page is hidden and refetches when it is shown again', async () => {
    renderHook(() => useCrons({ active: true }));
    await advance(0);
    expect(jobsCalls()).toBe(1);

    setVisibility('hidden');
    await advance(POLL_MS * 4);
    expect(jobsCalls()).toBe(1);

    setVisibility('visible');
    await advance(0);
    expect(jobsCalls()).toBe(2);
  });

  it('waits for a slow answer instead of piling up requests behind it', async () => {
    renderHook(() => useCrons({ active: true }));
    await advance(0);
    expect(jobsCalls()).toBe(1);

    let release: () => void = () => {};
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve({ ok: true, status: 200, json: async () => ({ ok: true, result: { jobs: [rawJob()] } }) });
    }));
    await advance(POLL_MS);
    expect(jobsCalls()).toBe(2);

    await advance(POLL_MS * 3);
    expect(jobsCalls()).toBe(2);

    await act(async () => { release(); });
    await advance(POLL_MS);
    expect(jobsCalls()).toBe(3);
  });

  it('loads the jobs again a few seconds after Run now, whether or not the tab is in view', async () => {
    const { result } = renderHook(() => useCrons());
    await advance(0);
    expect(jobsCalls()).toBe(1);

    await act(async () => {
      await result.current.runJob('cron-1');
    });
    jobState = { lastStatus: 'error', lastError: 'the new run failed' };

    await advance(RUN_REFRESH_MS - 1);
    expect(jobsCalls()).toBe(1);

    await advance(1);
    expect(jobsCalls()).toBe(2);
    expect(result.current.jobs[0].lastError).toBe('the new run failed');
  });

  it('does not reload after an unmount', async () => {
    const { result, unmount } = renderHook(() => useCrons({ active: true }));
    await advance(0);
    await act(async () => {
      await result.current.runJob('cron-1');
    });

    unmount();
    await advance(POLL_MS * 2);
    expect(jobsCalls()).toBe(1);
  });

  it('takes down the banner of a failed poll when the next one works, but not a run error', async () => {
    const { result } = renderHook(() => useCrons({ active: true }));
    await advance(0);

    fetchMock.mockImplementationOnce(async () => ({ ok: false, status: 502, json: async () => ({ ok: false, error: 'gateway down' }) }));
    await advance(POLL_MS);
    expect(result.current.error).toBe('gateway down');
    expect(result.current.jobs).toHaveLength(1);

    await advance(POLL_MS);
    expect(result.current.error).toBeNull();

    // An error about something the operator did is not the poll's to clear.
    fetchMock.mockImplementationOnce(async () => ({ ok: true, status: 200, json: async () => ({ ok: true, ran: false, reason: 'already-running' }) }));
    await act(async () => {
      await result.current.runJob('cron-1');
    });
    expect(result.current.error).toBe('This job is already running.');
    await advance(POLL_MS);
    expect(result.current.error).toBe('This job is already running.');
  });
});
