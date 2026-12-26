import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeSeen } from '@/features/attention/attentionStorage';
import type { Session } from '@/types';
import { useRunFailure } from './useRunFailure';

const CHAT = 'agent:ada:main';
const RUN = 'agent:ada:cron:job-1';
const AT = Date.UTC(2030, 0, 1, 9, 13);
const world = vi.hoisted(() => ({ sessions: [] as unknown[], jobs: [] as unknown[] }));
vi.mock('@/contexts/SessionContext', () => ({ useSessionContext: () => ({ sessions: world.sessions, busyState: {}, agentStatus: {} }) }));
vi.mock('@/features/workspace/hooks/useCrons', () => ({ useCrons: () => ({ jobs: world.jobs, runJob: vi.fn(), fetchJobs: vi.fn() }) }));

const failed = (sessionKey: string, startedAt: number): Session => ({ sessionKey, status: 'failed', startedAt, endedAt: startedAt + 60_000, lastRunError: 'The model did not answer' });
const show = (key: string) => renderHook(() => useRunFailure(key, { active: true, running: false }));
const sent = () => vi.mocked(fetch).mock.calls.map(([, init]) => JSON.parse(String(init?.body)) as { keys: string[] });

beforeEach(() => {
  localStorage.clear();
  world.jobs = [];
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{"ok":true}')));
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('a failed run, in its chat', () => {
  it('says why, goes when it is dismissed, and is seen under the name the Desk knows it by', () => {
    world.sessions = [failed(CHAT, AT)];
    const { result, rerender } = show(CHAT);
    expect(result.current).toMatchObject({ what: 'The last run', at: AT + 60_000, reason: 'The model did not answer' });
    act(() => { result.current?.dismiss?.(); });
    expect(result.current).toBeNull();
    expect(sent()).toEqual([{ keys: [`sessions:${CHAT}:session-failed:${AT}`] }]);
    // The next failure is another one
    world.sessions = [failed(CHAT, AT + 3_600_000)];
    rerender();
    expect(result.current).toMatchObject({ at: AT + 3_660_000 });
  });

  it('stays away when the list learns of the same failure later and names it by its start', () => {
    // The page heard of the end first: the row has no start of this run yet
    world.sessions = [{ ...failed(CHAT, AT), startedAt: undefined }];
    const { result, rerender } = show(CHAT);
    act(() => { result.current?.dismiss?.(); });
    world.sessions = [{ ...failed(CHAT, AT), endedAt: AT + 60_400 }];
    rerender();
    expect(result.current).toBeNull();
    expect(sent().at(-1)).toEqual({ keys: [`sessions:${CHAT}:session-failed:${AT}`] });
  });

  it('is not told again when it was seen on the Desk', () => {
    world.sessions = [failed(CHAT, AT)];
    writeSeen([`sessions:${CHAT}:session-failed:${AT}`]);
    expect(show(CHAT).result.current).toBeNull();
  });

  it('never borrows the failed turn across chats, even when they failed at the same time', () => {
    const other = 'agent:ben:main';
    world.sessions = [failed(CHAT, AT), failed(other, AT), failed(RUN, AT)];
    world.jobs = [{ id: 'job-1', name: 'Inbox triage', lastStatus: 'error', lastRun: new Date(AT).toISOString() }];
    const failedTurn = { sessionKey: CHAT, key: 'r1', send: vi.fn(async () => ({ ok: true as const })) };
    const { result, rerender } = renderHook((key) => useRunFailure(key, { active: true, running: false, failedTurn }), { initialProps: CHAT });
    expect(result.current?.retry).toBe(failedTurn);
    rerender(other);
    expect(result.current?.retry).toBeNull();
    rerender(RUN);
    expect(result.current?.retry).toBeUndefined();
    expect(result.current?.again?.label).toBe('Run');
    expect(failedTurn.send).not.toHaveBeenCalled();
  });

  it('of a cron is dismissed for the cron, and for its row in the list', () => {
    world.sessions = [failed(RUN, AT + 500)];
    world.jobs = [{ id: 'job-1', name: 'Inbox triage', enabled: true, lastStatus: 'error', lastRun: new Date(AT).toISOString() }];
    const { result } = show(RUN);
    expect(result.current).toMatchObject({ what: 'Inbox triage' });
    act(() => { result.current?.dismiss?.(); });
    expect(result.current).toBeNull();
    expect(sent()).toEqual([{ keys: [`crons:job-1:cron-failed:${new Date(AT).toISOString()}`, `sessions:${RUN}:session-failed:${AT + 500}`] }]);
  });
});
