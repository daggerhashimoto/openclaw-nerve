import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useCronFailure } from './useCronFailure';

const CHAT = 'agent:ada:cron:job-1';
const job = (status: string, lastRunAtMs: number) => ({ id: 'job-1', name: 'Inbox triage', enabled: true, state: { lastRunStatus: status, lastRunAtMs, nextRunAtMs: lastRunAtMs + 1_800_000, lastError: status === 'error' ? 'No answer' : undefined } });

describe('the failed run of a cron, in its chat', () => {
  let jobs: object[];
  let run: object;
  const asked: string[] = [];
  beforeEach(() => {
    vi.useFakeTimers();
    asked.length = 0;
    jobs = [job('error', 1_000_000)];
    run = { ok: true, ran: true };
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      asked.push(`${init?.method ?? 'GET'} ${url}`);
      return new Response(JSON.stringify(init?.method === 'POST' ? run : { ok: true, result: { jobs } }), { headers: { 'Content-Type': 'application/json' } });
    }));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const open = (key = CHAT) => renderHook(({ running }) => useCronFailure(key, { active: true, running }), { initialProps: { running: false } });

  it('is known once the job was read, and nothing is asked for another kind of chat', async () => {
    const { result } = open();
    await pass(10);
    expect(result.current).toMatchObject({ what: 'Inbox triage', at: 1_000_000, reason: 'No answer', again: { label: 'Run now' } });
    asked.length = 0;
    const other = open('agent:ada:main');
    await pass(60_000);
    expect(other.result.current).toBeNull();
  });

  it('leads to the cron’s page, unless that stands beside the chat already', async () => {
    const onOpenCron = vi.fn();
    const { result, rerender } = renderHook(({ shown }) => useCronFailure(CHAT, { active: true, running: false, onOpenCron, shown }), { initialProps: { shown: null as string | null } });
    await pass(10);
    result.current!.see!.press();
    expect(onOpenCron).toHaveBeenCalledWith('job-1');
    rerender({ shown: 'job-1' });
    expect(result.current!.see).toBeUndefined();
  });

  it('does not come back with the news of before when a run has just ended well', async () => {
    const { result, rerender } = open();
    await pass(10);
    rerender({ running: true });
    jobs = [job('ok', 2_000_000)];
    rerender({ running: false });
    expect(result.current).toBeNull();
    await pass(1_000);
    expect(result.current).toBeNull();
    jobs = [job('error', 3_000_000)];
    await pass(5_000);
    expect(result.current?.at).toBe(3_000_000);
  });

  it('runs now, and says so when the gateway starts nothing', async () => {
    const { result } = open();
    await pass(10);
    run = { ok: true, ran: false, reason: 'already-running' };
    await act(async () => { expect(await result.current!.again!.press()).toBe('The run did not start. Nothing was changed.'); });
    run = { ok: true, ran: true };
    let done = false;
    act(() => { void result.current!.again!.press().then((refused) => { done = refused === null; }); });
    await pass(100);
    expect(done).toBe(false);
    jobs = [job('ok', 2_000_000)];
    await pass(6_000);
    expect(done).toBe(true);
    expect(result.current).toBeNull();
    expect(asked.filter((line) => line.startsWith('POST'))).toEqual(['POST /api/crons/job-1/run', 'POST /api/crons/job-1/run']);
  });
});
