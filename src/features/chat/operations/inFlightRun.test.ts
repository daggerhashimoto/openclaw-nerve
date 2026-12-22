import { describe, it, expect } from 'vitest';
import type { ActivityLogEntry } from '@/contexts/ChatContext';
import { activityFromRunEvents, mergeActivity, readRunReport, stageOfRun } from './inFlightRun';
import { doubtRunning } from './streamEventHandler';

const T0 = 1_795_974_352_434;
const SESSION = 'agent:linus:cron:job-1:run:sess-1';

// The shape of a 2026.11.12 chat.history answer for a cron run mid-tool, content stripped.
const event = (seq: number, ts: number, stream: string, data: Record<string, unknown>) => ({
  runId: 'run-1', seq, stream, ts, data, sessionKey: SESSION, agentId: 'linus',
});
const capture = {
  messages: [],
  sessionInfo: { key: 'agent:linus:cron:job-1', kind: 'direct', status: 'running', hasActiveRun: true },
  inFlightRun: {
    runId: 'run-1',
    text: '',
    startedAt: T0,
    sessionAbortable: true,
    events: [
      event(2, T0 + 4_071, 'tool', { phase: 'start', name: 'ToolSearch', toolCallId: 'tc-1' }),
      event(3, T0 + 4_128, 'tool', { phase: 'result', name: 'ToolSearch', toolCallId: 'tc-1' }),
      event(4, T0 + 4_128, 'item', { itemId: 'tool:tc-1', toolCallId: 'tc-1', name: 'ToolSearch', kind: 'tool', phase: 'end', status: 'completed' }),
      event(6, T0 + 5_158, 'tool', { phase: 'start', name: 'read', toolCallId: 'tc-2' }),
    ],
  },
};

const entry = (id: string, startedAt: number, phase: 'running' | 'completed' = 'running'): ActivityLogEntry => ({
  id, toolName: 'exec', description: id, explanation: id, startedAt, phase,
});

describe('readRunReport', () => {
  it('reads a run snapshot into its id, start, text and tool calls', () => {
    const report = readRunReport(capture);
    expect(report.active).toBe(true);
    expect(report.run).toMatchObject({ runId: 'run-1', text: '', startedAt: T0 });
    expect(report.run!.activity.map((e) => [e.id, e.toolName, e.phase, e.startedAt, e.completedAt])).toEqual([
      ['tc-1', 'ToolSearch', 'completed', T0 + 4_071, T0 + 4_128],
      ['tc-2', 'read', 'running', T0 + 5_158, undefined],
    ]);
  });

  it('falls back to the session flag when there is no snapshot, and says nothing when neither is there', () => {
    expect(readRunReport({ messages: [], sessionInfo: { hasActiveRun: true } })).toEqual({ active: true, run: null });
    expect(readRunReport({ messages: [], sessionInfo: { hasActiveRun: false } })).toEqual({ active: false, run: null });
    expect(readRunReport({ messages: [] })).toEqual({ active: null, run: null });
    expect(readRunReport(undefined)).toEqual({ active: null, run: null });
  });

  it('does not revive stale or guessed runs when history supplies an exact set', () => {
    const snapshot = (activeRunIds: string[]) => readRunReport({ ...capture, sessionInfo: { hasActiveRun: true, activeRunIds } });
    expect(snapshot([])).toEqual({ active: false, run: null });
    expect(snapshot(['other'])).toEqual({ active: true, run: null });
    expect(snapshot(['other', 'run-1']).run?.runId).toBe('run-1');
  });

  it('ignores a snapshot without a run id', () => {
    expect(readRunReport({ messages: [], inFlightRun: { text: 'hi' }, sessionInfo: { hasActiveRun: false } })).toEqual({ active: false, run: null });
  });
});

describe('activityFromRunEvents', () => {
  it('keeps the last six calls, as the live log does', () => {
    const events = Array.from({ length: 8 }, (_, i) => ['start', 'result'].map((phase, j) => (
      event(2 * i + j, T0 + 2 * i + j, 'tool', { phase, name: 'exec', toolCallId: `tc-${i}` })))).flat();
    expect(activityFromRunEvents(events).map((e) => e.id)).toEqual(['tc-2', 'tc-3', 'tc-4', 'tc-5', 'tc-6', 'tc-7']);
    // Eight at once are eight calls still out, so none is dropped.
    expect(activityFromRunEvents(events.filter((e) => e.data.phase === 'start'))).toHaveLength(8);
  });

  it('skips events it cannot read', () => {
    expect(activityFromRunEvents([null, 'x', { stream: 'tool' }, { stream: 'item', data: { phase: 'start', name: 'x', toolCallId: 'a' } }])).toEqual([]);
  });
});

describe('mergeActivity', () => {
  it('unites the snapshot with live entries by call id, live first, in start order', () => {
    const live = [entry('b', 20, 'completed'), entry('c', 30)];
    const restored = [entry('a', 10, 'completed'), entry('b', 20)];
    expect(mergeActivity(live, restored).map((e) => [e.id, e.phase])).toEqual([['a', 'completed'], ['b', 'completed'], ['c', 'running']]);
  });

  it('marks a call on screen completed when a later snapshot has its result', () => {
    const merged = mergeActivity([entry('a', 10)], [{ ...entry('a', 10), phase: 'completed', completedAt: 50 }]);
    expect(merged).toEqual([{ ...entry('a', 10), phase: 'completed', completedAt: 50 }]);
  });

  it('marks a restored call completed when its result came live after the snapshot', () => {
    const merged = mergeActivity([], [entry('a', 10)], new Map([['a', 99]]));
    expect(merged).toEqual([{ ...entry('a', 10), phase: 'completed', completedAt: 99 }]);
  });
});

describe('a call that was running when frames were lost', () => {
  const call = (id: number, phases = ['start', 'result']) => phases.map((phase, j) => (
    event(2 * id + j, T0 + 1000 * id + j, 'tool', { phase, name: 'exec', toolCallId: `tc-${id}` })));
  const later = (count: number) => Array.from({ length: count }, (_, i) => call(i + 1)).flat();
  const after = (events: unknown[], startedAt = T0) => {
    const run = readRunReport({ messages: [], inFlightRun: { runId: 'run-1', text: '', startedAt: T0, events } }).run!;
    const live = doubtRunning([{ ...entry('tc-0', startedAt), explanation: 'Run the full suite' }]);
    return mergeActivity(live, run.activity, run.ended).find((e) => e.id === 'tc-0');
  };

  it('is over once a snapshot has its result, however many calls came after it', () => {
    expect(after([...call(0), ...later(4)])).toMatchObject({ phase: 'completed', completedAt: T0 + 1 });
    expect(after([...call(0), ...later(20)])).toBeUndefined();
  });

  it('is over also when the snapshot no longer holds its start', () => {
    expect(after([...call(0, ['result']), ...later(4)])).toMatchObject({ phase: 'completed' });
  });

  it('goes when the snapshot has moved past it, also on a device whose clock is ahead', () => {
    expect(after(later(20))).toBeUndefined();
    expect(after(later(20), T0 + 3_600_000)).toBeUndefined();
  });

  it('stays, with its own words, while a snapshot lists it as running', () => {
    const kept = after([...call(0, ['start']), ...later(20)]);
    expect(kept).toMatchObject({ phase: 'running', explanation: 'Run the full suite' });
    expect(kept).not.toHaveProperty('unconfirmed');
  });

  it('stays in doubt when the gateway had no room for the calls', () => {
    expect(after([])).toMatchObject({ phase: 'running', unconfirmed: true });
  });
});

describe('a run with more calls than the log shows', () => {
  it('is still using a tool, and still has it, when six later calls have ended', () => {
    const events = [
      ...Array.from({ length: 7 }, (_, i) => event(i, T0 + i, 'tool', { phase: 'start', name: 'exec', toolCallId: `tc-${i}` })),
      ...Array.from({ length: 6 }, (_, i) => event(10 + i, T0 + 100 + i, 'tool', { phase: 'result', name: 'exec', toolCallId: `tc-${i + 1}` })),
    ];
    const run = readRunReport({ messages: [], inFlightRun: { runId: 'run-1', text: 'Partial', startedAt: T0, events } }).run!;
    expect(mergeActivity([], run.activity).map((e) => [e.id, e.phase])).toEqual([
      ['tc-0', 'running'], ...[2, 3, 4, 5, 6].map((i) => [`tc-${i}`, 'completed']),
    ]);
    expect(stageOfRun(run)).toBe('tool_use');
  });
});

describe('stageOfRun', () => {
  it('is tool use while a call is out, then streaming once text came, else thinking', () => {
    const run = readRunReport(capture).run!;
    expect(stageOfRun(run)).toBe('tool_use');
    expect(stageOfRun({ ...run, activity: [], toolRunning: false, text: 'Hello' })).toBe('streaming');
    expect(stageOfRun({ ...run, activity: [], toolRunning: false })).toBe('thinking');
  });
});
