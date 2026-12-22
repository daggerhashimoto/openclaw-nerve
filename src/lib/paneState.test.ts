import { describe, expect, it } from 'vitest';
import { fleetActivity, fleetCounts, fleetWords, isSessionLive, isSessionRunning, lastRunEnd, paneActivity, paneActivityLabel, paneStateFor, sessionCounts, sessionPaneState } from './paneState';
import type { GranularAgentState, Session } from '@/types';

function session(overrides: Partial<Session> = {}): Session {
  return { key: 'agent:main', ...overrides } as Session;
}

describe('paneStateFor', () => {
  it('ranks error over live over waiting', () => {
    expect(paneStateFor({ error: true, running: true, unread: true })).toBe('error');
    expect(paneStateFor({ running: true, unread: true })).toBe('live');
    expect(paneStateFor({ unread: true })).toBe('operator');
    expect(paneStateFor({})).toBe('off');
  });
});

describe('isSessionRunning', () => {
  it('reads every gateway flag that means work in progress', () => {
    expect(isSessionRunning(session())).toBe(false);
    expect(isSessionRunning(session(), true)).toBe(true);
    expect(isSessionRunning(session({ state: 'running' } as Partial<Session>))).toBe(true);
    expect(isSessionRunning(session({ status: 'busy' } as Partial<Session>))).toBe(true);
  });
});

describe('fleetActivity', () => {
  const quiet = session({ key: 'agent:a' });
  const other = session({ key: 'agent:b' });

  it('is off when nothing runs and nothing waits', () => {
    expect(fleetActivity({ sessions: [quiet, other] })).toBe('off');
  });

  it('lights blue when any session is busy, even if another waits on you', () => {
    expect(fleetActivity({
      sessions: [quiet, other],
      busyState: { 'agent:b': true },
      unreadSessions: { 'agent:a': true },
    })).toBe('live');
  });

  it('lights blue while the open session is generating before the gateway says so', () => {
    expect(fleetActivity({ sessions: [quiet], generating: true })).toBe('live');
  });

  it('lights cantaloupe when finished work waits on the operator', () => {
    expect(fleetActivity({ sessions: [quiet, other], unreadSessions: { 'agent:a': true } })).toBe('operator');
  });

  it('lights red when a run failed, even while the stale busy flag says it is still working', () => {
    expect(fleetActivity({
      sessions: [quiet, other],
      busyState: { 'agent:a': true, 'agent:b': true },
      agentStatus: { 'agent:a': { status: 'ERROR', since: 0 } },
    })).toBe('error');
  });
});

describe('fleetCounts', () => {
  const a = session({ key: 'agent:a:main' });
  const b = session({ key: 'agent:b:main' });
  const c = session({ key: 'agent:c:main' });

  it('counts a failed run as failed, not running, and keeps the others', () => {
    expect(fleetCounts({
      sessions: [a, b, c],
      busyState: { 'agent:a:main': true, 'agent:b:main': true },
      unreadSessions: { 'agent:a:main': true, 'agent:c:main': true },
      agentStatus: { 'agent:a:main': { status: 'ERROR', since: 0 }, 'agent:b:main': { status: 'THINKING', since: 0 } },
    })).toEqual({ total: 3, running: 1, waiting: 1, failed: 1 });
  });

  it('counts agents, not sessions: every session of an agent counts once', () => {
    const sessions = [
      a,
      session({ key: 'agent:a:subagent:x' }),
      session({ key: 'agent:a:telegram:bot:direct:1' }),
      session({ key: 'agent:a:cron:job' }),
      b,
      session({ key: 'agent:b:subagent:y' }),
      c,
    ];
    expect(fleetCounts({ sessions })).toEqual({ total: 3, running: 0, waiting: 0, failed: 0 });
    expect(fleetWords(fleetCounts({ sessions }))).toBe('3 agents, all quiet');
    // Two of a's sessions working is one agent working.
    expect(fleetCounts({ sessions, busyState: { 'agent:a:subagent:x': true, 'agent:a:main': true } }).running).toBe(1);
  });

  it('counts the open session as working while it generates before the gateway says so', () => {
    expect(fleetCounts({ sessions: [a], generating: true, currentSessionKey: 'agent:a:main' })).toEqual({ total: 1, running: 1, waiting: 0, failed: 0 });
  });

  it('counts the generating open session beside another runner, and only once', () => {
    const flags = { busyState: { 'agent:b:main': true } };
    expect(fleetCounts({ sessions: [a, b], ...flags, generating: true, currentSessionKey: 'agent:a:main' }).running).toBe(2);
    expect(fleetCounts({ sessions: [a, b], busyState: { 'agent:a:main': true, 'agent:b:main': true }, generating: true, currentSessionKey: 'agent:a:main' }).running).toBe(2);
  });

  it('says it in words in the heading\'s urgency order: failing, waiting on you, working', () => {
    expect(fleetWords({ total: 3, running: 1, waiting: 1, failed: 1 })).toBe('1 failing, 1 waiting on you, 1 working');
    expect(fleetWords({ total: 3, running: 2, waiting: 1, failed: 0 })).toBe('1 waiting on you, 2 working');
    expect(fleetWords({ total: 2, running: 0, waiting: 0, failed: 0 })).toBe('2 agents, all quiet');
  });
});

describe('sessionCounts', () => {
  const a = session({ key: 'agent:a' });
  const b = session({ key: 'agent:b' });

  it('counts sessions for the status bar, the generating open session once', () => {
    expect(sessionCounts({ sessions: [a, b], busyState: { 'agent:b': true } })).toEqual({ total: 2, running: 1, waiting: 0, failed: 0 });
    expect(sessionCounts({ sessions: [a, b], busyState: { 'agent:b': true }, generating: true, currentSessionKey: 'agent:a' }).running).toBe(2);
    expect(sessionCounts({ sessions: [a, b], busyState: { 'agent:b': true }, generating: true }).running).toBe(1);
  });
});

describe('isSessionLive', () => {
  it('lets a granular status decide, and reads the run fields without one', () => {
    const s = session({ key: 'agent:a', state: 'running' } as Partial<Session>);
    expect(isSessionLive(s, {}, { 'agent:a': { status: 'IDLE', since: 0 } })).toBe(false);
    expect(isSessionLive(s, { 'agent:a': true }, { 'agent:a': { status: 'ERROR', since: 0 } })).toBe(false);
    expect(isSessionLive(session({ key: 'agent:a' }), {}, { 'agent:a': { status: 'STREAMING', since: 0 } })).toBe(true);
    expect(isSessionLive(session({ key: 'agent:a', hasActiveRun: true } as Partial<Session>))).toBe(true);
    expect(isSessionLive(session({ key: 'agent:a', status: 'queued' } as Partial<Session>))).toBe(true);
    expect(isSessionLive(session({ key: 'agent:a' }))).toBe(false);
  });
});

describe('lastRunEnd', () => {
  const KEY = 'agent:a:main';
  const row = (fields: Partial<Session>) => session({ key: KEY, startedAt: 10, endedAt: 20, updatedAt: 30, ...fields });
  const seen = (status: 'ERROR' | 'DONE' | 'IDLE' | 'THINKING') => ({ [KEY]: { status, since: 40 } });
  const end = (fields: Partial<Session>, status?: Parameters<typeof seen>[0]) => lastRunEnd(row(fields), {}, status ? seen(status) : {});

  it('reads the end the gateway recorded, for a page that did not see the run', () => {
    expect(end({ status: 'failed' })).toEqual({ at: 20, startedAt: 10, status: 'failed', failed: true });
    expect(end({ status: 'timeout' })).toMatchObject({ failed: true });
    expect(end({ status: 'done' })).toEqual({ at: 20, startedAt: 10, status: 'done', failed: false });
    expect(end({ status: 'failed', endedAt: undefined })).toMatchObject({ at: 30 });
    expect(end({})).toBeNull();
  });

  it('does not take a stop for a failure, whatever the last frame said', () => {
    expect(end({ status: 'killed' }, 'ERROR')).toMatchObject({ status: 'killed', failed: false });
    expect(end({ status: 'interrupted' })).toMatchObject({ failed: false });
    expect(end({ status: 'failed', abortedLastRun: true }, 'ERROR')).toMatchObject({ failed: false });
  });

  it('is nothing while the session works, though the row still holds the run before', () => {
    expect(end({ status: 'failed' }, 'THINKING')).toBeNull();
    expect(end({ status: 'running', hasActiveRun: true })).toBeNull();
  });

  it('counts a message turned down well after a run that failed, or was stopped, as a failure of its own', () => {
    const refused = { [KEY]: { status: 'ERROR' as const, since: 20 + 61_000 } };
    for (const status of ['failed', 'killed']) {
      expect(lastRunEnd(row({ status }), {}, refused)).toEqual({ at: 20 + 61_000, startedAt: undefined, status: 'failed', failed: true });
    }
  });

  it('says nothing of a failure the gateway keeps to itself', () => {
    expect(end({ status: 'failed', suppressErrorNotice: true }, 'ERROR')).toMatchObject({ status: 'failed', failed: false });
  });

  it('counts a failure only this page saw, which began with no run the row knows of', () => {
    expect(end({ status: 'done' }, 'ERROR')).toEqual({ at: 40, startedAt: undefined, status: 'failed', failed: true });
    expect(end({ endedAt: undefined }, 'ERROR')).toEqual({ at: 40, startedAt: 10, status: 'failed', failed: true });
    expect(end({ endedAt: undefined }, 'DONE')).toMatchObject({ at: 40, status: 'done', failed: false });
  });

  it('a run that timed out is red at once: its last frame is an ordinary end', () => {
    for (const status of [undefined, 'DONE', 'IDLE'] as const) {
      expect(sessionPaneState(row({ status: 'timeout' }), { agentStatus: status ? seen(status) : {} })).toBe('error');
    }
  });
});

describe('sessionPaneState', () => {
  it('goes dark on a terminal granular status even while the session snapshot still says running', () => {
    const s = session({ key: 'agent:a', state: 'running' } as Partial<Session>);
    expect(sessionPaneState(s, { agentStatus: { 'agent:a': { status: 'DONE', since: 0 } } })).toBe('off');
    expect(sessionPaneState(s, { busyState: { 'agent:a': true }, agentStatus: { 'agent:a': { status: 'IDLE', since: 0 } } })).toBe('off');
    expect(sessionPaneState(s, { agentStatus: { 'agent:a': { status: 'THINKING', since: 0 } } })).toBe('live');
    expect(sessionPaneState(s, {})).toBe('live');
  });

  it('reads error over the busy flag, then running, then unread', () => {
    const s = session({ key: 'agent:a' });
    expect(sessionPaneState(s, { busyState: { 'agent:a': true }, agentStatus: { 'agent:a': { status: 'ERROR', since: 0 } } })).toBe('error');
    expect(sessionPaneState(s, { busyState: { 'agent:a': true }, unreadSessions: { 'agent:a': true } })).toBe('live');
    expect(sessionPaneState(s, { unreadSessions: { 'agent:a': true } })).toBe('operator');
    expect(sessionPaneState(s, {})).toBe('off');
  });
});

describe('a question waiting on the operator (ask_user)', () => {
  const blocked = { key: 'agent:lifestyle:main', sessionKey: 'agent:lifestyle:main', state: 'running' } as unknown as Session;
  const awaitingSessions = { 'agent:lifestyle:main': true };

  it('waits on you even while the run is open; a failure still wins', () => {
    expect(paneStateFor({ running: true, awaiting: true })).toBe('operator');
    expect(paneStateFor({ running: true, awaiting: true, error: true })).toBe('error');
  });

  it('counts the blocked agent as waiting on you, not working', () => {
    expect(sessionPaneState(blocked, { awaitingSessions })).toBe('operator');
    const counts = fleetCounts({ sessions: [blocked], awaitingSessions, generating: true, currentSessionKey: 'agent:lifestyle:main' });
    expect(counts).toMatchObject({ running: 0, waiting: 1 });
    expect(fleetWords(counts)).toBe('1 waiting on you');
  });
});

describe('paneActivity', () => {
  const at = (state: Omit<GranularAgentState, 'since'>): GranularAgentState => ({ since: 0, ...state });

  it('says what live work is doing for every status', () => {
    expect(paneActivity(at({ status: 'THINKING' }))).toBe('thinking');
    expect(paneActivity(at({ status: 'STREAMING' }))).toBe('streaming');
    expect(paneActivity(at({ status: 'THINKING', toolName: 'read' }))).toBe('tool');
    expect(paneActivity(at({ status: 'STREAMING', toolName: 'exec' }))).toBe('tool');
    expect(paneActivity(at({ status: 'ERROR' }))).toBeNull();
    expect(paneActivity(at({ status: 'ERROR', toolName: 'exec' }))).toBeNull();
    expect(paneActivity(at({ status: 'DONE' }))).toBeNull();
    expect(paneActivity(at({ status: 'IDLE' }))).toBeNull();
    expect(paneActivity(undefined)).toBeNull();
  });

  it('names a live pane Thinking, Writing or Running <tool>', () => {
    expect(paneActivityLabel('thinking')).toBe('Thinking');
    expect(paneActivityLabel('streaming')).toBe('Writing');
    expect(paneActivityLabel('tool', 'read')).toBe('Running read');
    expect(paneActivityLabel('tool')).toBe('Running');
    expect(paneActivityLabel(null)).toBe('Running');
  });
});

describe('terminal session status precedence (F14) and zero-agent fleetWords (F20)', () => {
  it('does not classify terminal failed or done sessions with stale hasActiveRun or busy as live (F14)', () => {
    const staleFailed = session({ key: 'agent:forge:subagent:crashed', status: 'failed', hasActiveRun: true } as Partial<Session>);
    const staleBusyFailed = session({ key: 'agent:forge:subagent:crashed-busy', status: 'failed', busy: true } as Partial<Session>);
    const staleDone = session({ key: 'agent:forge:subagent:done', status: 'done', hasActiveRun: true, busy: true } as Partial<Session>);

    expect(isSessionLive(staleFailed, {}, {})).toBe(false);
    expect(isSessionRunning(staleBusyFailed)).toBe(false);
    expect(isSessionLive(staleBusyFailed, {}, {})).toBe(false);
    expect(isSessionLive(staleDone, {}, {})).toBe(false);
    expect(sessionPaneState(staleFailed, { busyState: {}, unreadSessions: {}, agentStatus: {} })).toBe('error');
    expect(sessionPaneState(staleDone, { busyState: {}, unreadSessions: {}, agentStatus: {} })).toBe('off');
  });

  it('renders active failing or waiting counts in fleetWords even when total sessions is 0 (F20)', () => {
    expect(fleetWords({ total: 0, running: 0, waiting: 2, failed: 1 })).toBe('1 failing, 2 waiting on you');
    expect(fleetWords({ total: 0, running: 0, waiting: 0, failed: 0 })).toBe('No agents');
  });
});
