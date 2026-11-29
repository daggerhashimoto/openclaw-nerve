import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { normalizeCronJob, useCrons } from './useCrons';

describe('normalizeCronJob', () => {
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

  function mockFetch(runResponse: unknown) {
    const fetchMock = vi.fn(async (url: string) => {
      const body = url === '/api/crons' ? { ok: true, result: { jobs: [job] } } : runResponse;
      return { ok: true, status: 200, json: async () => body };
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('marks lastRun when the gateway started the run', async () => {
    mockFetch({ ok: true, result: { ok: true, enqueued: true, runId: 'run-1' } });
    const { result } = renderHook(() => useCrons());
    await waitFor(() => expect(result.current.jobs).toHaveLength(1));
    expect(result.current.jobs[0].lastRun).toBeUndefined();

    let started: boolean | undefined;
    await act(async () => {
      started = await result.current.runJob('cron-1');
    });

    expect(started).toBe(true);
    expect(result.current.jobs[0].lastRun).toBeDefined();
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
