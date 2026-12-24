import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { decodeCronJobs, normalizeCronJob, useCrons } from './useCrons';

describe('normalizeCronJob', () => {
  it('does not give a manual spawn the scheduler’s last status or time', () => {
    const job = normalizeCronJob({ id: 'job', state: {
      lastRunAtMs: 2000, lastManualAtMs: 2000, schedulerLastRunAtMs: 1000, lastRunStatus: 'error',
    } });
    expect(job.lastRun).toBe(new Date(1000).toISOString());
    expect(job.lastStatus).toBe('error');
    expect(job.lastManualAtMs).toBe(2000);
  });

  it('keeps what tells a failing job from one whose checks have gone well since', () => {
    const job = normalizeCronJob({ id: 'job', state: { lastRunStatus: 'error', lastRunAtMs: 1000, consecutiveErrors: 0, lastTriggerEvalAtMs: 2000 } });
    expect(job).toMatchObject({ lastStatus: 'error', consecutiveErrors: 0, lastTriggerEvalAtMs: 2000 });
    const bare = normalizeCronJob({ id: 'job', state: {} });
    expect([bare.consecutiveErrors, bare.lastTriggerEvalAtMs]).toEqual([undefined, undefined]);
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

  it('keeps what Nerve cannot edit, so the dialog can tell and leave it alone', () => {
    expect(normalizeCronJob({
      id: 'cron-9', configRevision: 'r1', sessionTarget: 'session:diary', schedule: { kind: 'on-exit' },
      payload: { kind: 'command', argv: ['node', 'check.mjs'] }, delivery: { mode: 'announce', target: 'owner' },
    })).toMatchObject({
      configRevision: 'r1', sessionTarget: 'session:diary', scheduleKind: 'on-exit', payloadKind: 'command', command: 'node check.mjs',
      delivery: { mode: 'announce', target: 'owner' },
    });
    expect(normalizeCronJob({ id: 'cron-10', payload: { kind: 'script', script: 'return 1' } })).toMatchObject({ payloadKind: 'script', command: 'return 1' });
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

  it('keeps the fields an edit must send back: thinking, timeout, best-effort delivery and anchor', () => {
    const job = normalizeCronJob({
      id: 'cron-4',
      schedule: { kind: 'every', everyMs: 60_000, anchorMs: 1_700_000_000_000 },
      payload: { kind: 'agentTurn', message: 'go', thinking: 'high', timeoutSeconds: 900 },
      delivery: { mode: 'announce', channel: 'slack', to: '#ops', bestEffort: true },
    });

    expect(job).toMatchObject({
      anchorMs: 1_700_000_000_000,
      thinking: 'high',
      timeoutSeconds: 900,
      delivery: { mode: 'announce', channel: 'slack', to: '#ops', bestEffort: true },
    });
  });

  it('does not throw on a malformed timestamp, so one bad job cannot break the whole list', () => {
    const decode = () => decodeCronJobs({ jobs: [
      { id: 'bad', state: { nextRunAtMs: 'not-a-date', lastRunAtMs: Number.POSITIVE_INFINITY } },
      { id: 'good', state: { nextRunAtMs: 1_000 } },
    ] });

    expect(decode).not.toThrow();
    const [bad, good] = decode();
    expect(bad.nextRun).toBeUndefined();
    expect(bad.lastRun).toBeUndefined();
    expect(good.nextRun).toBe(new Date(1_000).toISOString());
  });
});

describe('decodeCronJobs', () => {
  const rawJob = {
    id: 'cron-1',
    name: 'Nightly sync',
    enabled: true,
    schedule: { kind: 'cron', expr: '0 2 * * *' },
    payload: { kind: 'agentTurn', message: 'Sync' },
  };

  it('decodes top-level array, result.jobs, and result.details.jobs shapes', () => {
    const fromArray = decodeCronJobs([rawJob]);
    const fromJobs = decodeCronJobs({ jobs: [rawJob] });
    const fromDetails = decodeCronJobs({ details: { jobs: [rawJob] } });

    expect(fromArray).toHaveLength(1);
    expect(fromArray[0]).toMatchObject({ id: 'cron-1', name: 'Nightly sync', enabled: true });
    expect(fromArray[0].listPartial).toBeUndefined();
    expect(fromJobs).toEqual(fromArray);
    expect(fromDetails).toEqual(fromArray);
  });

  it('propagates partial and hasMore metadata as listPartial on top-level and details shapes', () => {
    expect(decodeCronJobs({ jobs: [rawJob], partial: true })[0].listPartial).toBe(true);
    expect(decodeCronJobs({ jobs: [rawJob], hasMore: true })[0].listPartial).toBe(true);
    expect(decodeCronJobs({ details: { jobs: [rawJob] }, partial: true })[0].listPartial).toBe(true);
    expect(decodeCronJobs({ details: { jobs: [rawJob], partial: true } })[0].listPartial).toBe(true);
    expect(decodeCronJobs({ details: { jobs: [rawJob], hasMore: true } })[0].listPartial).toBe(true);

    const complete = decodeCronJobs({ jobs: [rawJob], partial: false, hasMore: false });
    expect(complete[0].listPartial).toBeUndefined();
    expect('listPartial' in complete[0]).toBe(false);

    const topLevelJobsIgnoreDetailsFlag = decodeCronJobs({ jobs: [rawJob], details: { partial: true } });
    expect(topLevelJobsIgnoreDetailsFlag[0].listPartial).toBeUndefined();
  });

  it('decodes genuine empty lists to an empty array', () => {
    expect(decodeCronJobs([])).toEqual([]);
    expect(decodeCronJobs({ jobs: [] })).toEqual([]);
    expect(decodeCronJobs({ details: { jobs: [] } })).toEqual([]);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['empty object', {}],
    ['non-array jobs', { jobs: 'nope' }],
    ['null job entry', { jobs: [null] }],
    ['primitive job entry', { jobs: ['bad'] }],
    ['array job entry', { jobs: [[]] }],
    ['details without jobs', { details: {} }],
    ['details with non-record job entry', { details: { jobs: [123] } }],
  ])('throws Unexpected response for %s', (_label, payload) => {
    expect(() => decodeCronJobs(payload)).toThrow('Unexpected response');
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

  it('tells every other reader of a run that was started here', async () => {
    const fetchMock = mockFetch({ ok: true, result: { ok: true, enqueued: true, runId: 'run-1' } });
    const box = renderHook(() => useCrons({ active: true }));
    const panel = renderHook(() => useCrons({ active: true }));
    const away = renderHook(() => useCrons());
    await waitFor(() => expect(panel.result.current.jobs).toHaveLength(1));
    fetchMock.mockClear();
    await act(async () => { await box.result.current.runJob('cron-1'); });
    // The panel reads the jobs again at once, and a hidden one when it is next in view
    expect(fetchMock.mock.calls.filter(([url]) => url === '/api/crons')).toHaveLength(1);
    for (const { result } of [box, panel, away]) expect(result.current.started['cron-1']).toMatchObject({ runId: 'run-1' });
  });

  it('keeps the last completed timestamp and status together while a rerun is queued', async () => {
    const lastRunAtMs = Date.now() - 60_000;
    mockFetch({ ok: true, result: { ok: true, enqueued: true, runId: 'run-1' } }, { lastRunAtMs, lastStatus: 'ok' });
    const { result } = renderHook(() => useCrons({ active: true }));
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
    const { result } = renderHook(() => useCrons({ active: true }));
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
    const { result } = renderHook(() => useCrons({ active: true }));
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

  it('reads nothing until the tab opens, then at once', async () => {
    const { result, rerender } = renderHook(
      (active: boolean) => useCrons({ active }), { initialProps: false },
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
    expect(jobsCalls()).toBe(0);

    rerender({ active: true });
    await advance(0);
    expect(jobsCalls()).toBe(1);

    await advance(POLL_MS);
    expect(jobsCalls()).toBe(2);

    rerender({ active: false });
    await advance(POLL_MS * 4);
    expect(jobsCalls()).toBe(2);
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

  describe('while a list is on its way', () => {
    type Raw = ReturnType<typeof rawJob> & { name?: string };
    let jobs: Raw[];
    let held: Array<() => void>;
    let holding: boolean;

    beforeEach(() => {
      jobs = [{ ...rawJob(), name: 'Old name' }, { ...rawJob(), id: 'cron-2' }];
      held = [];
      holding = false;
      fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        const answer = (result: unknown) => ({ ok: true, status: 200, json: async () => ({ ok: true, result }) });
        if (url === '/api/crons') {
          // What the gateway has at this moment, however long the answer takes
          const list = { jobs: structuredClone(jobs) };
          if (holding) await new Promise<void>((go) => { held.push(go); });
          return answer(list);
        }
        const body = init?.body ? JSON.parse(String(init.body)) as { enabled?: boolean; patch?: Partial<Raw> } : {};
        if (init?.method === 'DELETE') jobs = jobs.filter(({ id }) => id !== 'cron-1');
        else jobs = jobs.map((job) => (job.id === 'cron-1' ? { ...job, ...body.patch, enabled: body.enabled ?? job.enabled } : job));
        return answer({});
      });
    });

    /** The tab with its first list, and a second one that was asked for and does not come yet. */
    async function withPollOut() {
      const { result } = renderHook(() => useCrons({ active: true }));
      await advance(0);
      holding = true;
      await advance(POLL_MS);
      expect(held).toHaveLength(1);
      holding = false;
      return result;
    }
    const letIn = () => act(async () => { held.shift()!(); });

    it('keeps a cron off that was turned off after the list was asked for', async () => {
      const result = await withPollOut();
      await act(async () => { await result.current.toggleJob('cron-1', false); });
      // News that the late list has not got either
      jobs = [...jobs, { ...rawJob(), id: 'cron-3' }];
      const asked = jobsCalls();
      await letIn();
      expect(result.current.jobs[0].enabled).toBe(false);
      // So it was asked for once more, and not again after that
      expect(jobsCalls()).toBe(asked + 1);
      expect(result.current.jobs.map(({ id }) => id)).toEqual(['cron-1', 'cron-2', 'cron-3']);
    });

    it('does not bring a deleted cron back', async () => {
      const result = await withPollOut();
      await act(async () => { await result.current.deleteJob('cron-1'); });
      await letIn();
      expect(result.current.jobs.map(({ id }) => id)).toEqual(['cron-2']);
    });

    it('keeps the new name of a cron', async () => {
      const result = await withPollOut();
      await act(async () => { await result.current.updateJob('cron-1', { name: 'New name' }); });
      expect(result.current.jobs[0].name).toBe('New name');
      const asked = jobsCalls();
      await letIn();
      expect(result.current.jobs[0].name).toBe('New name');
      // The save has read the list itself
      expect(jobsCalls()).toBe(asked);
    });

    it('does not let an older list replace a newer one', async () => {
      const result = await withPollOut();
      jobs = jobs.slice(1);
      await act(async () => { await result.current.fetchJobs(); });
      expect(result.current.jobs).toHaveLength(1);
      await letIn();
      expect(result.current.jobs).toHaveLength(1);
    });
  });

  it('loads the jobs again a few seconds after Run now, whether or not the tab is in view', async () => {
    const { result } = renderHook(() => useCrons({ active: true }));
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

  it('retains previous jobs and surfaces Unexpected response on a malformed background poll, then recovers on a valid poll', async () => {
    const { result } = renderHook(() => useCrons({ active: true }));
    await advance(0);
    expect(result.current.jobs).toHaveLength(1);
    expect(result.current.error).toBeNull();

    fetchMock.mockImplementationOnce(async () => ({ ok: true, status: 200, json: async () => ({ ok: true, result: {} }) }));
    await advance(POLL_MS);

    expect(result.current.jobs).toHaveLength(1);
    expect(result.current.jobs[0].id).toBe('cron-1');
    expect(result.current.error).toBe('Unexpected response');

    jobState = { lastStatus: 'ok' };
    await advance(POLL_MS);

    expect(result.current.error).toBeNull();
    expect(result.current.jobs).toHaveLength(1);
    expect(result.current.jobs[0].lastStatus).toBe('ok');
  });

  it('retains previous jobs and surfaces Unexpected response on a malformed explicit fetchJobs refresh', async () => {
    const { result } = renderHook(() => useCrons({ active: true }));
    await advance(0);
    expect(result.current.jobs).toHaveLength(1);

    fetchMock.mockImplementationOnce(async () => ({ ok: true, status: 200, json: async () => ({ ok: true, result: { jobs: [null] } }) }));
    await act(async () => {
      await result.current.fetchJobs();
    });

    expect(result.current.jobs).toHaveLength(1);
    expect(result.current.jobs[0].id).toBe('cron-1');
    expect(result.current.error).toBe('Unexpected response');
    expect(result.current.isLoading).toBe(false);
  });

  it('leaves jobs empty and sets Unexpected response on an initial malformed load, then recovers on a valid load', async () => {
    fetchMock.mockImplementationOnce(async () => ({ ok: true, status: 200, json: async () => ({ ok: true, result: { jobs: 'nope' } }) }));

    const { result } = renderHook(() => useCrons({ active: true }));
    await advance(0);

    expect(result.current.jobs).toEqual([]);
    expect(result.current.error).toBe('Unexpected response');

    await act(async () => {
      await result.current.fetchJobs();
    });

    expect(result.current.jobs).toHaveLength(1);
    expect(result.current.error).toBeNull();
  });

  it('clears jobs cleanly with no error on a genuine empty list', async () => {
    const { result } = renderHook(() => useCrons({ active: true }));
    await advance(0);
    expect(result.current.jobs).toHaveLength(1);

    fetchMock.mockImplementationOnce(async () => ({ ok: true, status: 200, json: async () => ({ ok: true, result: { jobs: [] } }) }));
    await advance(POLL_MS);

    expect(result.current.jobs).toEqual([]);
    expect(result.current.error).toBeNull();
  });

  describe('saving a job', () => {
    const answer = (status: number, body: unknown) => fetchMock.mockImplementationOnce(async () => ({ ok: status < 400, status, json: async () => body }));

    it('sends a change with the revision it was made from', async () => {
      const { result } = renderHook(() => useCrons({ active: true }));
      await advance(0);
      answer(200, { ok: true });
      let saved: unknown;
      await act(async () => { saved = await result.current.updateJob('job/1', { name: 'Mine' }, 'r1'); });
      expect(saved).toEqual({ ok: true });
      const [url, init] = fetchMock.mock.calls.find(([, options]) => options?.method === 'PATCH')!;
      expect(url).toBe('/api/crons/job%2F1');
      expect(JSON.parse(String(init?.body))).toEqual({ patch: { name: 'Mine' }, expectedConfigRevision: 'r1' });
    });

    it('hands back the job as it is now when somebody changed it, without an error banner', async () => {
      const { result } = renderHook(() => useCrons({ active: true }));
      await advance(0);
      answer(409, { ok: false, error: 'changed', job: { ...rawJob(), name: 'Theirs', configRevision: 'r2' } });
      let saved: unknown;
      await act(async () => { saved = await result.current.updateJob('job-1', { name: 'Mine' }, 'r1'); });
      expect(saved).toMatchObject({ ok: false, error: 'changed', latest: { name: 'Theirs', configRevision: 'r2' } });
      expect(result.current.error).toBeNull();
    });

    it('says why a save was refused', async () => {
      const { result } = renderHook(() => useCrons({ active: true }));
      await advance(0);
      let saved: unknown;
      answer(502, { ok: false, error: 'bad time zone' });
      await act(async () => { saved = await result.current.updateJob('job-1', { name: 'Mine' }); });
      expect(saved).toEqual({ ok: false, error: 'bad time zone' });
      answer(502, { ok: false, error: 'no such agent' });
      await act(async () => { saved = await result.current.addJob({ name: 'New' }); });
      expect(saved).toEqual({ ok: false, error: 'no such agent' });
      expect(result.current.error).toBe('no such agent');
    });
  });

  it('propagates listPartial when the gateway reports partial or hasMore', async () => {
    fetchMock.mockImplementationOnce(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, result: { details: { jobs: [rawJob()], hasMore: true } } }),
    }));

    const { result } = renderHook(() => useCrons({ active: true }));
    await advance(0);

    expect(result.current.jobs).toHaveLength(1);
    expect(result.current.jobs[0].listPartial).toBe(true);
  });
});
