import { describe, expect, it } from 'vitest';
import type { KanbanTask } from '@/features/kanban/types';
import type { CronJob } from '@/features/workspace/hooks/useCrons';
import type { Session } from '@/types';
import type { SourceStatus } from '../types';
import { buildAttention } from '../buildAttention';
import { buildBoard, type Board } from '../buildBoard';
import type { ThreadSummary } from '../useAttentionSummaries';
import {
  buildDay,
  cronLatestState,
  firstSentence,
  flattenChats,
  channelOf,
  dayFacts,
  localDayKey,
  mergedPrs,
  prMentions,
  sessionEnd,
  splitDeskChats,
  startOfLocalDay,
  startOfWorkingDay,
  isLateNight,
  workingDayKey,
  taskAgent,
  type CronRunEntry,
  type DayInput,
  type DaySource,
} from './buildDay';

// Local times, so the day boundary holds in any time zone the tests run in.
const NOW = new Date(2026, 10, 28, 15, 0).getTime();
const MIDNIGHT = new Date(2026, 10, 28, 0, 0).getTime();
const MINUTE = 60_000;
const HOUR = 3_600_000;
const at = (h: number, m = 0) => new Date(2026, 10, 28, h, m).getTime();

function task(overrides: Partial<KanbanTask> = {}): KanbanTask {
  const built: KanbanTask = {
    id: 't1',
    title: 'Fix the flaky retry test',
    status: 'done',
    priority: 'normal',
    assignee: 'agent:forge',
    createdBy: 'operator',
    createdAt: NOW - 30 * HOUR,
    updatedAt: at(14, 12),
    version: 1,
    labels: [],
    columnOrder: 0,
    feedback: [],
    ...overrides,
  };
  // Fixtures pass their finish time as updatedAt; the store stamps completedAt on entering done.
  if (built.status === 'done' && !('completedAt' in overrides)) built.completedAt = built.updatedAt;
  return built;
}

function cron(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: 'c1',
    name: 'Morning brief',
    enabled: true,
    scheduleKind: 'cron',
    payloadKind: 'agentTurn',
    lastStatus: 'ok',
    lastRun: new Date(at(7)).toISOString(),
    ...overrides,
  };
}

function live(): Record<DaySource, SourceStatus> {
  return {
    tasks: { state: 'live', checkedAt: NOW },
    crons: { state: 'live', checkedAt: NOW },
    cronRuns: { state: 'live', checkedAt: NOW },
    sessions: { state: 'live' },
  };
}

const NAMES = new Map([['main', 'Kim'], ['forge', 'Forge']]);

/** The board on the same data, as the Attention view builds it for both tabs. */
function boardFor(day: Omit<DayInput, 'chatStates' | 'failingItems'>, summaries: Record<string, ThreadSummary> = {}): Board {
  return buildBoard(boardInputOf(day, summaries));
}

function boardInputOf(day: Omit<DayInput, 'chatStates' | 'failingItems'>, summaries: Record<string, ThreadSummary> = {}): Parameters<typeof buildBoard>[0] {
  const on = (source: DaySource) => day.sources[source];
  return {
    now: day.now,
    lastLook: null,
    seen: new Set(),
    tasks: day.tasks,
    proposals: [],
    crons: day.crons,
    cronRuns: day.cronRuns,
    sessions: day.sessions,
    agentStatus: day.agentStatus,
    busyState: day.busyState,
    sources: { tasks: on('tasks'), proposals: on('tasks'), crons: on('crons'), sessions: on('sessions') },
    summaries,
    agentNames: day.agentNames,
  };
}

/** A day built as the view builds it: whose turn and what fails come from the board. */
function input(overrides: Partial<DayInput> = {}, summaries: Record<string, ThreadSummary> = {}): DayInput {
  const base = {
    now: NOW,
    tasks: [],
    crons: [],
    cronRuns: {},
    sessions: [],
    agentStatus: {},
    busyState: {},
    agentNames: NAMES,
    sources: live(),
    summaries,
    ...overrides,
  };
  const board = boardFor(base, summaries);
  return { chatStates: board.chats, failingItems: board.failingNow, ...base };
}

const run = (atMs: number, status = 'ok', extra: Partial<CronRunEntry> = {}): CronRunEntry => ({ at: atMs, status, ...extra });

describe('day boundary', () => {
  const FOUR = new Date(2026, 10, 28, 4, 0).getTime();

  it('starts the working day at 04:00 local, and before 04:00 it is still the day before', () => {
    expect(startOfLocalDay(NOW)).toBe(MIDNIGHT);
    expect(startOfWorkingDay(NOW)).toBe(FOUR);
    expect(workingDayKey(NOW)).toBe('2026-11-28');
    // 01:30 on Sunday is still Saturday's working day.
    const lateNight = new Date(2026, 10, 29, 1, 30).getTime();
    expect(startOfWorkingDay(lateNight)).toBe(FOUR);
    expect(workingDayKey(lateNight)).toBe('2026-11-28');
    expect(isLateNight(lateNight)).toBe(true);
    // From 04:00 Sunday is its own day.
    const sunday = new Date(2026, 10, 29, 4, 0).getTime();
    expect(startOfWorkingDay(sunday)).toBe(FOUR + 24 * HOUR);
    expect(workingDayKey(sunday)).toBe('2026-11-29');
    expect(isLateNight(sunday)).toBe(false);
    expect(localDayKey(MIDNIGHT - 1)).toBe('2026-11-27');
  });

  it('keeps what finished after 04:00 and drops what finished before it', () => {
    const day = buildDay(input({
      tasks: [
        task({ id: 'late', title: 'Late last night', updatedAt: FOUR - MINUTE }),
        task({ id: 'early', title: 'Just after four', updatedAt: FOUR + MINUTE }),
      ],
    }));
    expect(day.done.map((row) => row.title)).toEqual(['Just after four']);
    expect(day.dayStart).toBe(FOUR);
    expect(day.dayKey).toBe('2026-11-28');
  });

  it('working past midnight keeps the day: at 01:30 the board still holds Saturday', () => {
    const lateNight = new Date(2026, 10, 29, 1, 30).getTime();
    const day = buildDay(input({
      now: lateNight,
      tasks: [
        task({ id: 'evening', title: 'Done in the evening', updatedAt: new Date(2026, 10, 28, 21, 0).getTime() }),
        task({ id: 'night', title: 'Done after midnight', updatedAt: new Date(2026, 10, 29, 0, 40).getTime() }),
      ],
    }));
    expect(day.done.map((row) => row.title)).toEqual(['Done after midnight', 'Done in the evening']);
    // The paragraph's cache key stays Saturday's.
    expect(day.dayKey).toBe('2026-11-28');
  });
});

describe('done tasks', () => {
  it('does not count an old done card that was only re-stamped today', () => {
    // A reorder re-stamps updatedAt on every card in the column; the card finished yesterday.
    const old = task({ id: 'old', updatedAt: at(10, 11), completedAt: undefined, feedback: [{ at: NOW - 20 * HOUR, by: 'agent:linus', note: 'Merged #452 as 68f8284' }] });
    const fresh = task({ id: 'fresh', updatedAt: at(10, 11), completedAt: undefined, feedback: [{ at: at(9, 30), by: 'agent:linus', note: 'Shipped' }] });
    const day = buildDay(input({ tasks: [old, fresh] }));
    expect(day.done.filter((r) => r.kind === 'task').map((r) => r.taskId)).toEqual(['fresh']);
    expect(day.done.some((r) => r.prs)).toBe(false);
    expect(day.stats.merged).toBe(0);
  });

  it('lists tasks that reached done today with their result, else the newest note', () => {
    const day = buildDay(input({
      tasks: [
        task({ id: 'a', title: 'With result', result: 'Patched and tested.', updatedAt: at(9) }),
        task({
          id: 'b',
          title: 'With notes',
          updatedAt: at(10),
          feedback: [
            { at: at(8), by: 'agent:forge', note: 'Older note' },
            { at: at(9, 30), by: 'agent:forge', note: 'Newest note' },
          ],
        }),
        task({ id: 'c', title: 'Still in review', status: 'review', updatedAt: at(11) }),
      ],
    }));
    expect(day.done.map((row) => [row.title, row.detail])).toEqual([
      ['With notes', 'Newest note'],
      ['With result', 'Patched and tested.'],
    ]);
    expect(day.stats.done).toBe(2);
    expect(day.done[0]).toMatchObject({ kind: 'task', taskId: 'b', agentId: 'forge' });
  });

  it('nudges the run session, or the assignee main session when there was no run', () => {
    const day = buildDay(input({
      tasks: [
        task({ id: 'a', run: { sessionKey: 'agent:forge:main', startedAt: at(8), endedAt: at(9), status: 'done' } }),
        task({ id: 'b', updatedAt: at(13) }),
      ],
    }));
    const byId = Object.fromEntries(day.done.map((row) => [row.taskId, row]));
    expect(byId.a.target).toMatchObject({ sessionKey: 'agent:forge:main', ask: false });
    expect(byId.a.target?.context).toContain('About the task "Fix the flaky retry test"');
    expect(byId.b.target).toMatchObject({ sessionKey: 'agent:forge:main', ask: false });
  });
});

describe('task owners', () => {
  it('finds the agent of a card worked through notes alone, as the real board has them', () => {
    // No assignee, no run, created by the operator: only the notes say who did the work.
    const card = task({
      assignee: undefined,
      run: undefined,
      createdBy: 'operator',
      feedback: [
        { at: at(9), by: 'operator', note: 'Please take this.' },
        { at: at(10), by: 'agent:linus', note: 'Merged #456 as 8a0b787. Closing card.' },
      ],
    });
    expect(taskAgent(card)).toBe('linus');
    const day = buildDay(input({ tasks: [card] }));
    // One row: the merge it made is part of the task, not a row of its own.
    expect(day.done).toHaveLength(1);
    expect(day.done[0]).toMatchObject({ agentId: 'linus', prs: [{ number: 456, at: at(10) }] });
    expect(day.done[0].target).toMatchObject({ sessionKey: 'agent:linus:main', ask: false });
  });

  it('prefers the assignee, then the run, then the source session, then who created it', () => {
    expect(taskAgent(task({ assignee: 'agent:forge' }), 'agent:other:main')).toBe('forge');
    expect(taskAgent(task({ assignee: undefined }), 'agent:other:subagent:x')).toBe('other');
    expect(taskAgent(task({ assignee: undefined, sourceSessionKey: 'agent:kim:main' }))).toBe('kim');
    expect(taskAgent(task({ assignee: undefined, createdBy: 'agent:kim' }))).toBe('kim');
    expect(taskAgent(task({ assignee: 'operator', createdBy: 'operator' }))).toBeUndefined();
  });

  it('nudges the source session when the card came from one', () => {
    const day = buildDay(input({ tasks: [task({ assignee: undefined, sourceSessionKey: 'agent:kim:telegram:tuna:direct:42' })] }));
    expect(day.done[0].target?.sessionKey).toBe('agent:kim:telegram:tuna:direct:42');
  });
});

describe('pull requests', () => {
  it('reads full links and #refs', () => {
    expect(prMentions('See https://github.com/acme/app/pull/12 and #34, not &#56 or a/b#7')).toEqual([
      { number: 12, repo: 'acme/app', href: 'https://github.com/acme/app/pull/12' },
      { number: 34 },
    ]);
  });

  it('counts merges from the notes the merge watch and agents write, not from mentions', () => {
    const merged = mergedPrs(task({
      feedback: [
        { at: at(9), by: 'agent:linus', note: 'PR #456 @ dfac0d0: independent review APPROVE; CI green; awaiting human approval.' },
        { at: at(10), by: 'agent:linus', note: 'Merged #456 as 8a0b787. Closing card.' },
        { at: at(11), by: 'agent:linus', note: 'Merged as 68f8284 (#452). Closing card.' },
        { at: at(12), by: 'agent:linus', note: 'Merge watch: #458 merged as 5edad4f; closed automatically.' },
        { at: at(12, 30), by: 'agent:linus', note: 'Stacked on #454, merge #454 first.' },
      ],
    }), at(13));
    expect(merged.map((pr) => [pr.number, pr.at])).toEqual([[456, at(10)], [452, at(11)], [458, at(12)]]);
    expect(merged.every((pr) => pr.href === undefined)).toBe(true);
  });

  it('counts a pull link in the result, and links a bare #ref from a link elsewhere on the task', () => {
    const merged = mergedPrs(task({
      result: 'Shipped in https://github.com/acme/app/pull/77',
      resultAt: at(9),
      feedback: [{ at: at(10), by: 'agent:linus', note: 'Merged #78 as abc1234 (https://github.com/acme/app/pull/78 follow-up)' }],
    }), at(13));
    expect(merged).toEqual([
      { number: 77, repo: 'acme/app', href: 'https://github.com/acme/app/pull/77', at: at(9) },
      { number: 78, repo: 'acme/app', href: 'https://github.com/acme/app/pull/78', at: at(10) },
    ]);
  });

  it('lists each merged PR once across cards, at its merge note, and only merges made today', () => {
    const note = (n: number, when: number) => ({ at: when, by: 'agent:linus' as const, note: `Merged #${n} as 5edad4f. Closing card.` });
    const day = buildDay(input({
      tasks: [
        task({ id: 'flow', title: 'Render flow visualizations', updatedAt: at(14, 56), feedback: [note(458, at(14, 56))] }),
        task({ id: 'phone', title: 'Make flow diagrams fit phones', updatedAt: at(14, 57), feedback: [note(458, at(14, 56))] }),
        task({ id: 'old', title: 'Yesterday merge', updatedAt: at(9), feedback: [note(400, MIDNIGHT - HOUR)] }),
      ],
    }));
    const withPrs = day.done.filter((row) => row.prs);
    expect(withPrs.map((row) => [row.taskId, row.prs])).toEqual([['flow', [{ number: 458, at: at(14, 56) }]]]);
    expect(day.stats.merged).toBe(1);
    expect(day.stats.done).toBe(3);
  });
});

describe('cron runs', () => {
  it('pins a job whose latest run failed, with the item Now acts on, and counts it once', () => {
    const day = buildDay(input({
      crons: [cron({ nextRun: new Date(at(16)).toISOString() })],
      cronRuns: {
        c1: [
          run(at(13), 'error', { error: 'AccessDenied' }),
          run(at(12), 'skipped'),
          run(at(11), 'error', { error: 'Timeout' }),
          run(at(7), 'ok', { summary: 'Brief sent' }),
          run(MIDNIGHT - HOUR, 'ok'),
        ],
      },
    }));
    expect(day.failing).toHaveLength(1);
    expect(day.failing[0]).toMatchObject({
      at: at(13),
      failed: true,
      cron: { failing: true, failedAt: [at(11), at(13)], okRuns: 1, error: 'AccessDenied', nextRun: at(16) },
      item: { kind: 'cron-failed', sourceId: 'c1', open: { type: 'cron', id: 'c1' } },
    });
    // Not repeated as a line of its own.
    expect(day.done).toEqual([]);
    expect(day.cronsOk.map((row) => row.cron?.okRuns)).toEqual([1]);
    expect(day.stats).toMatchObject({ cronOk: 1, cronFailed: 1, failing: 1, cronPartial: false });
  });

  it('shows a failure a later run recovered as one line, not as failing', () => {
    const day = buildDay(input({
      crons: [cron({ lastRun: new Date(at(12, 3)).toISOString(), lastStatus: 'ok' })],
      cronRuns: { c1: [run(at(12, 3), 'ok', { summary: 'Brief sent', durationMs: 4_200 }), run(at(9), 'error', { error: 'AccessDenied' }), run(at(7))] },
    }));
    expect(day.failing).toEqual([]);
    expect(day.done).toHaveLength(1);
    expect(day.done[0]).toMatchObject({ kind: 'cron', at: at(12, 3), failed: false, cron: { failing: false, failedAt: [at(9)], recoveredAt: at(12, 3), error: 'AccessDenied' } });
    expect(day.stats).toMatchObject({ cronFailed: 0, failing: 0, cronOk: 2 });
    expect(dayFacts(day, [], [], NAMES).done).toEqual([]);
  });

  it('uses the job\'s own last status when its history is not newer, as Now does', () => {
    // Failed yesterday and not run since: still failing.
    const stale = cron({ id: 'old', lastRun: new Date(MIDNIGHT - HOUR).toISOString(), lastStatus: 'error', lastError: 'Gone' });
    // A paused job that failed today is a line, not failing.
    const paused = cron({ id: 'paused', enabled: false, lastRun: new Date(at(9)).toISOString(), lastStatus: 'error' });
    const day = buildDay(input({ crons: [stale, paused], cronRuns: { paused: [run(at(9), 'error')] } }));
    expect(day.failing.map((row) => [row.cronId, row.cron?.error])).toEqual([['old', 'Gone']]);
    expect(day.done.map((row) => [row.cronId, row.cron?.enabled])).toEqual([['paused', false]]);
    expect(cronLatestState(stale, [], NOW)).toMatchObject({ failed: true, fromHistory: false });
  });

  describe('a job that looks every ten minutes and seldom runs', () => {
    // As the gateway lists it: a check that failed is its last run, and good checks since are no runs.
    const watcher = (overrides: Partial<CronJob> = {}) => cron({
      scheduleKind: 'every', lastStatus: 'error', lastError: 'Trigger script timed out',
      lastRun: new Date(at(9)).toISOString(), consecutiveErrors: 0, lastTriggerEvalAtMs: at(12, 10), ...overrides,
    });

    it('is not failing once a later check went well', () => {
      expect(cronLatestState(watcher(), [], NOW)).toMatchObject({ failed: false, failing: false, ok: false, checkedAt: at(12, 10) });
    });

    it('is failing while the check still fails, or when nothing was checked since', () => {
      expect(cronLatestState(watcher({ consecutiveErrors: 2, lastTriggerEvalAtMs: at(8, 50) }), [], NOW)).toMatchObject({ failing: true, checkedAt: undefined });
      // A run that fired and failed counts as checked at its end.
      expect(cronLatestState(watcher({ consecutiveErrors: 1 }), [], NOW).failing).toBe(true);
      // A good check after it starts the count of errors over, but that work was still not done.
      expect(cronLatestState(watcher({ lastTriggerFireAtMs: at(9, 1) }), [], NOW)).toMatchObject({ failing: true, checkedAt: undefined });
      // An earlier run that fired says nothing of the check that failed since.
      expect(cronLatestState(watcher({ lastTriggerFireAtMs: at(8) }), [], NOW)).toMatchObject({ failing: false, checkedAt: at(12, 10) });
      // Cut off by a restart: no error is counted, and no check has come since.
      expect(cronLatestState(watcher({ lastTriggerEvalAtMs: at(8, 50) }), [], NOW).failing).toBe(true);
      // A gateway that does not say.
      expect(cronLatestState(watcher({ consecutiveErrors: undefined }), [], NOW).failing).toBe(true);
      // The history has a newer failure than the list, which is read once a minute.
      expect(cronLatestState(watcher(), [run(at(12, 20), 'error')], NOW).failing).toBe(true);
    });

    it('keeps its line of the day, which says that it is fine', () => {
      const day = buildDay(input({ crons: [watcher()], cronRuns: { c1: [run(at(9), 'error')] } }));
      expect(day.failing).toEqual([]);
      expect(day.done.map((row) => [row.cronId, row.cron?.failedAt, row.cron?.checkedAt])).toEqual([['c1', [at(9)], at(12, 10)]]);
    });
  });

  it('a one-time job that failed is failing, although the gateway switched it off, for seven days', () => {
    const once = (failedAt: number, overrides: Partial<CronJob> = {}) => cron({
      scheduleKind: 'at', enabled: false, lastStatus: 'error', lastError: 'Out of credits', lastRun: new Date(failedAt).toISOString(), consecutiveErrors: 1, ...overrides,
    });
    const day = buildDay(input({ crons: [once(at(9))], cronRuns: { c1: [run(at(9), 'error')] } }));
    expect(day.failing.map((row) => [row.cronId, row.cron?.enabled])).toEqual([['c1', true]]);
    expect(day.done).toEqual([]);
    expect(cronLatestState(once(NOW - 6 * 24 * HOUR), [], NOW).failing).toBe(true);
    expect(cronLatestState(once(NOW - 8 * 24 * HOUR), [], NOW).failing).toBe(false);
    expect(cronLatestState(once(at(9), { lastStatus: 'ok' }), [], NOW).failing).toBe(false);
    // A repeating job that is off was paused by someone.
    expect(cronLatestState(once(at(9), { scheduleKind: 'cron' }), [], NOW)).toMatchObject({ failed: true, failing: false });
  });

  it('fails the same crons as the Now board on the same data', () => {
    const crons = [
      cron({ id: 'a' }),
      cron({ id: 'b', lastStatus: 'error', lastRun: new Date(at(8)).toISOString() }),
      cron({ id: 'c', lastStatus: 'error', lastRun: new Date(MIDNIGHT - HOUR).toISOString() }),
      cron({ id: 'd', enabled: false, lastStatus: 'error' }),
      cron({ id: 'e', lastStatus: 'ok', lastRun: new Date(at(7)).toISOString() }),
      cron({ id: 'f', lastStatus: 'error', lastRun: new Date(at(8)).toISOString(), consecutiveErrors: 0, lastTriggerEvalAtMs: at(14, 50) }),
      cron({ id: 'g', enabled: false, scheduleKind: 'at', lastStatus: 'error', lastRun: new Date(at(8)).toISOString(), consecutiveErrors: 1 }),
    ];
    const cronRuns = {
      a: [run(at(13), 'error'), run(at(7))],
      b: [run(at(9)), run(at(8), 'error')],
      e: [run(at(7)), run(at(6), 'error')],
    };
    const day = buildDay(input({ crons, cronRuns }));
    const brief = buildAttention({
      now: NOW,
      lastLook: null,
      seen: new Set(),
      tasks: [],
      proposals: [],
      crons,
      cronRuns,
      sessions: [],
      agentStatus: {},
      busyState: {},
      sources: { tasks: { state: 'live' }, proposals: { state: 'live' }, crons: { state: 'live' }, sessions: { state: 'live' } },
    });
    const nowFailing = brief.blocked.filter((item) => item.kind === 'cron-failed');
    expect(day.failing.map((row) => row.cronId).sort()).toEqual(nowFailing.map((item) => item.sourceId).sort());
    expect(day.failing.map((row) => row.item?.key).sort()).toEqual(nowFailing.map((item) => item.key).sort());
  });

  it('counts execution separately from delivery and manual starts, rolling at midnight not 04:00', () => {
    const runs = [
      run(MIDNIGHT - 1, 'error'), run(MIDNIGHT, 'error', { deliveryStatus: 'unknown' }),
      run(MIDNIGHT + 1, 'ok', { completionStatus: 'failed', deliveryStatus: 'not-delivered' }),
      run(MIDNIGHT + 2, 'skipped'), run(MIDNIGHT + 3, 'unknown'),
      run(MIDNIGHT + 4, 'ok', { manual: true, action: 'spawned' }),
    ];
    const day = buildDay(input({ now: MIDNIGHT + 5, crons: [cron()], cronRuns: { c1: runs } }));
    expect(day.stats.receipts).toEqual({ okRuns: 1, failedRuns: 1, unknownRuns: 1, skippedRuns: 1, manualRuns: 1 });
    expect(day.done[0].cron?.latest).toEqual(runs[1]);
    expect(day.cronsOk[0].cron?.latest).toEqual(runs[5]);
    expect(buildDay(input({ now: MIDNIGHT + 24 * HOUR, crons: [cron()], cronRuns: { c1: runs } })).cronsOk).toEqual([]);
  });

  it('does not recover a scheduler failure from a later manual spawn', () => {
    const day = buildDay(input({ crons: [cron({ lastStatus: 'error' })], cronRuns: {
      c1: [run(at(7), 'error'), run(at(8), 'ok', { action: 'spawned', manual: true })],
    } }));
    expect(day.failing).toHaveLength(1);
    expect(day.stats.receipts).toMatchObject({ okRuns: 0, failedRuns: 1, manualRuns: 1 });
  });

  it('folds good runs into a row per job, marking a run list cut at the limit as partial', () => {
    const many = Array.from({ length: 10 }, (_, i) => run(at(14, 55) - i * 5 * MINUTE));
    const some = [run(at(6)), run(at(7))];
    const day = buildDay(input({
      crons: [cron({ id: 'watch', name: 'nerve-pr-merge-watch' }), cron({ id: 'hourly', name: 'Hourly sync' })],
      cronRuns: { watch: many, hourly: some },
      partialJobs: new Set(['watch']),
    }));
    expect(day.cronsOk.map((row) => [row.title, row.at, row.cron?.okRuns, row.cron?.partial])).toEqual([
      ['nerve-pr-merge-watch', at(14, 55), 10, true],
      ['Hourly sync', at(7), 2, false],
    ]);
    expect(day.done).toEqual([]);
    expect(day.stats).toMatchObject({ cronOk: 10 + 2, cronPartial: true });
  });

  it('attaches the job\'s cron session and its newest run for the open row', () => {
    const day = buildDay(input({
      crons: [cron({ id: 'e2e5' })],
      cronRuns: { e2e5: [run(at(7), 'ok', { summary: 'Sent', durationMs: 1_500 })] },
      sessions: [{ key: 'agent:main:cron:e2e5', updatedAt: at(7) }],
    }));
    expect(day.cronsOk[0]).toMatchObject({ sessionKey: 'agent:main:cron:e2e5', agentId: 'main', cron: { latest: { summary: 'Sent', durationMs: 1_500 } } });
    expect(day.chats).toEqual([]);
  });
});

describe('sessions that ended', () => {
  const subagent = (overrides: Partial<Session> = {}): Session => ({
    key: 'agent:forge:subagent:fix',
    label: 'fix-retry',
    spawnedBy: 'agent:forge:main',
    status: 'done',
    startedAt: at(13),
    endedAt: at(13, 40),
    updatedAt: at(13, 40),
    hasActiveRun: false,
    ...overrides,
  });

  it('reads a terminal status with endedAt on spawned sessions only', () => {
    const base = input();
    expect(sessionEnd(subagent(), base)).toEqual({ at: at(13, 40), status: 'done', failed: false });
    expect(sessionEnd(subagent({ status: 'timeout' }), base)).toEqual({ at: at(13, 40), status: 'timeout', failed: true });
    // Mains and channel chats also report done after every turn; they are ongoing.
    expect(sessionEnd({ key: 'agent:main:main', status: 'done', endedAt: at(14) }, base)).toBeNull();
    expect(sessionEnd({ key: 'agent:main:telegram:tuna:direct:42', status: 'done', endedAt: at(14) }, base)).toBeNull();
    expect(sessionEnd({ key: 'agent:main:cron:abc', status: 'done', endedAt: at(14) }, base)).toBeNull();
  });

  it('does not count a session that is running again', () => {
    expect(sessionEnd(subagent({ status: 'running', hasActiveRun: true }), input())).toBeNull();
    expect(sessionEnd(subagent(), input({ busyState: { 'agent:forge:subagent:fix': true } }))).toBeNull();
    expect(sessionEnd(subagent(), input({ agentStatus: { 'agent:forge:subagent:fix': { status: 'THINKING', since: at(14) } } }))).toBeNull();
  });

  it('falls back to a failure or finish seen live when the row has no status', () => {
    const bare = subagent({ status: undefined, endedAt: undefined });
    expect(sessionEnd(bare, input())).toBeNull();
    expect(sessionEnd(bare, input({ agentStatus: { 'agent:forge:subagent:fix': { status: 'ERROR', since: at(14) } } })))
      .toEqual({ at: at(14), status: 'failed', failed: true });
  });

  it('a run stopped or interrupted is finished, not failed, even with error text; a timeout still fails', () => {
    const base = input();
    expect(sessionEnd(subagent({ status: 'killed' }), base)).toEqual({ at: at(13, 40), status: 'killed', failed: false });
    expect(sessionEnd(subagent({ status: 'interrupted' }), base)).toEqual({ at: at(13, 40), status: 'interrupted', failed: false });
    // A stop leaves error text behind sometimes; it is still the operator's stop, not a failure.
    expect(sessionEnd(subagent({ status: 'killed', lastRunError: 'Stopped by operator' }), base)).toMatchObject({ failed: false });
    expect(sessionEnd(subagent({ status: 'interrupted', lastRunError: 'Aborted' }), base)).toMatchObject({ failed: false });
    expect(sessionEnd(subagent({ status: 'failed', abortedLastRun: true }), base)).toMatchObject({ failed: false });
    expect(sessionEnd(subagent({ status: 'timeout' }), base)).toMatchObject({ failed: true });
    expect(sessionEnd(subagent({ status: 'failed', lastRunError: 'Out of memory' }), base)).toMatchObject({ failed: true });

    const day = buildDay(input({
      sessions: [
        { key: 'agent:forge:main', updatedAt: at(14) },
        subagent({ key: 'agent:forge:subagent:push', label: 'PWA web push', status: 'killed', endedAt: at(14, 2), updatedAt: at(14, 2) }),
      ],
    }));
    // It folds with the runs that finished, with a dark pane, and says how it ended.
    expect(day.chats[0].children).toEqual([]);
    expect(day.chats[0].finished.map((row) => [row.title, row.failed, row.end?.status])).toEqual([['PWA web push', false, 'killed']]);
  });

  it('leaves out a chat with no messages unless it is lit', () => {
    const sessions: Session[] = [
      { key: 'agent:forge:main', updatedAt: at(14) },
      { key: 'agent:main:telegram:direct:9', updatedAt: at(13) },
      { key: 'agent:main:main', updatedAt: at(12), hasActiveRun: true },
    ];
    const summaries: Record<string, ThreadSummary> = {
      'agent:forge:main': { status: 'ready', text: 'Forge fixed the test.' },
      'agent:main:telegram:direct:9': { status: 'empty' },
      'agent:main:main': { status: 'empty' },
    };
    const day = buildDay(input({ sessions }, summaries));
    expect(flattenChats(day.chats).map((row) => row.key).sort()).toEqual(['agent:forge:main', 'agent:main:main']);
    expect(day.stats.sessions).toBe(2);
  });

  it('nests ended subagents under their parent chat with how they ended, the fine ones folded, never in Done', () => {
    const day = buildDay(input({
      sessions: [
        { key: 'agent:forge:main', updatedAt: at(14) },
        subagent(),
        subagent({ key: 'agent:forge:subagent:docs', label: 'docs', status: 'failed', endedAt: at(12), updatedAt: at(12), lastRunError: 'Out of memory' }),
        subagent({ key: 'agent:forge:subagent:old', label: 'old', endedAt: MIDNIGHT - HOUR, updatedAt: MIDNIGHT - HOUR }),
      ],
    }));
    expect(day.done).toEqual([]);
    // A run that ended badly stays a row; one that finished fine folds into the quiet line.
    const { children, finished } = day.chats[0];
    expect(children.map((row) => [row.title, row.end])).toEqual([
      ['docs', { at: at(12), status: 'failed', failed: true, error: 'Out of memory' }],
    ]);
    expect(finished.map((row) => [row.title, row.end])).toEqual([
      ['fix-retry', { at: at(13, 40), status: 'done', failed: false }],
    ]);
    expect(finished[0].target).toMatchObject({ sessionKey: 'agent:forge:main', ask: true });
    expect(finished[0].target.context).toContain('the subagent "fix-retry" (agent:forge:subagent:fix), which finished at');
    expect([...children, ...finished].every((row) => row.spawned && row.ended)).toBe(true);
    // Done counts tasks only.
    expect(day.stats.done).toBe(0);
  });

  it('a done task whose run session ended asks that session\'s parent', () => {
    const day = buildDay(input({
      tasks: [task({ run: { sessionKey: 'agent:forge:subagent:fix', startedAt: at(13), status: 'done' } })],
      sessions: [subagent()],
    }));
    expect(day.done[0].target).toMatchObject({ sessionKey: 'agent:forge:main', ask: true });
    expect(day.done[0].target?.context).toMatch(/^About the task "Fix the flaky retry test", done at \d\d:\d\d\. It ran in the subagent/);
  });
});

describe('chats today', () => {
  it('lists sessions active today, subagents under their parent, with what Now holds against them', () => {
    const day = buildDay(input({
      tasks: [task({ id: 'r', status: 'review', title: 'Review me', run: { sessionKey: 'agent:main:main', startedAt: at(13), endedAt: at(14), status: 'done' } })],
      sessions: [
        { key: 'agent:main:main', channel: 'telegram', displayName: 'Shaun (@shaunfi)', updatedAt: at(14, 50) },
        { key: 'agent:forge:main', label: 'Forge', updatedAt: at(10), participants: [{ identity: { type: 'observation', pluginId: null, id: 'cli' } }] },
        { key: 'agent:forge:subagent:fix', label: 'fix-retry', spawnedBy: 'agent:forge:main', status: 'done', endedAt: at(13), updatedAt: at(13) },
        { key: 'agent:lifestyle:telegram:tuna:direct:42', channel: 'telegram', updatedAt: at(9) },
        { key: 'agent:main:cron:abc', label: 'Automation', updatedAt: at(14) },
        { key: 'agent:main:explicit:model-run-123', updatedAt: at(14) },
        { key: 'agent:quiet:main', updatedAt: MIDNIGHT - HOUR },
      ],
    }));
    expect(day.chats.map((row) => [row.key, row.title, row.channel, row.topLevel])).toEqual([
      ['agent:main:main', 'Kim', 'telegram', true],
      ['agent:forge:main', 'Forge', 'cli', true],
      ['agent:lifestyle:telegram:tuna:direct:42', 'lifestyle on telegram', 'telegram', false],
    ]);
    expect(day.chats[0]).toMatchObject({ needs: 'Review', turn: 'waiting' });
    expect(day.chats[1].finished.map((row) => [row.key, row.ended])).toEqual([['agent:forge:subagent:fix', true]]);
    expect(day.chats[1].finished[0].target).toMatchObject({ sessionKey: 'agent:forge:main', ask: true });
    expect(day.chats[0].target).toEqual({ sessionKey: 'agent:main:main', ask: false, context: undefined });
    expect(day.stats.sessions).toBe(4);
  });

  it('never names a run with its parent agent\'s bare name: task, label, summary, then its start', () => {
    const day = buildDay(input({
      tasks: [task({ id: 'attention-test-check-the-backu', title: 'Check the backup log', status: 'review' })],
      sessions: [
        { key: 'agent:forge:main', label: 'Forge', updatedAt: at(10) },
        { key: 'agent:forge:subagent:q1', label: 'kb-attention-test-check-the-backu-1795864537734', spawnedBy: 'agent:forge:main', status: 'done', endedAt: at(13), updatedAt: at(13) },
        // Kanban runs whose tasks were deleted: no task, no usable label.
        { key: 'agent:forge:subagent:q2', label: 'kb-gone-task-1795864537734', spawnedBy: 'agent:forge:main', status: 'running', startedAt: at(13, 50), updatedAt: at(14) },
        { key: 'agent:forge:subagent:q3', label: 'kb-gone-too-1795864537735', spawnedBy: 'agent:forge:main', status: 'done', endedAt: at(12), updatedAt: at(12) },
        { key: 'agent:forge:subagent:q4', label: 'docs-pass', spawnedBy: 'agent:forge:main', status: 'done', endedAt: at(11), updatedAt: at(11) },
      ],
    }, {
      'agent:forge:subagent:q3': { status: 'ready', text: 'Renewed the staging certificate and checked the expiry date on both hosts today. Nothing else.' },
    }));
    const titles = flattenChats(day.chats).map((row) => row.title);
    expect(titles).toEqual(['Forge', 'Run at 13:50', 'Check the backup log', 'Renewed the staging certificate and checked the expiry', 'docs-pass']);
    for (const title of [...titles, ...day.done.map((row) => row.title)]) expect(title).not.toMatch(/agent:|kb-/);
    expect(titles.slice(1)).not.toContain('Forge');
  });

  it('orders chats by turn: waiting, then working, then by recency, a family lifted by its child', () => {
    const day = buildDay(input({
      sessions: [
        { key: 'agent:main:main', updatedAt: at(14, 50) },
        { key: 'agent:forge:main', updatedAt: at(9) },
        { key: 'agent:forge:subagent:run', spawnedBy: 'agent:forge:main', status: 'running', updatedAt: at(9, 30) },
        { key: 'agent:linus:main', updatedAt: at(8) },
        { key: 'agent:quiet:main', updatedAt: at(14, 55) },
      ],
    }, {
      'agent:linus:main': { status: 'ready', text: 'Drafted the notes.', lastSpeaker: 'agent', judged: true, ask: 'Should I post them?' },
      'agent:main:main': { status: 'ready', text: 'Done.', lastSpeaker: 'agent', judged: true },
      'agent:quiet:main': { status: 'ready', text: 'Done.', lastSpeaker: 'operator' },
      'agent:forge:main': { status: 'ready', text: 'Busy.', lastSpeaker: 'agent', judged: true, ask: 'Ignored while it works?' },
    }));
    expect(day.chats.map((row) => [row.key, row.turn])).toEqual([
      ['agent:linus:main', 'waiting'],
      // A chat with a working subagent is working, not waiting, whatever its summary asks.
      ['agent:forge:main', 'working'],
      ['agent:quiet:main', null],
      ['agent:main:main', null],
    ]);
    expect(day.chats[0].ask).toBe('Should I post them?');
    expect(day.chats[1].ask).toBeUndefined();
  });

  it('names a channel from the row, its last channel or its participants', () => {
    expect(channelOf({ key: 'a', lastChannel: 'discord' })).toBe('discord');
    expect(channelOf({ key: 'a', participants: [{ identity: { type: 'observation', pluginId: 'telegram', id: '42' } }] })).toBe('telegram');
    expect(channelOf({ key: 'a', participants: [{ identity: { type: 'profile', id: 'gateway-owner' } }] })).toBeUndefined();
  });
});

describe('ordering, sources and facts', () => {
  it('orders Done strictly by time, newest first, tasks and cron lines together', () => {
    const day = buildDay(input({
      tasks: [task({ id: 'a', updatedAt: at(9) }), task({ id: 'b', updatedAt: at(8) }), task({ id: 'c', updatedAt: at(12, 3) })],
      crons: [cron({ lastRun: new Date(at(11)).toISOString() })],
      cronRuns: { c1: [run(at(11)), run(at(10), 'error')] },
    }));
    expect(day.done.map((row) => row.key)).toEqual(['task:c', 'cron:c1:failed', 'task:a', 'task:b']);
    expect(day.done.map((row) => row.at)).toEqual([...day.done.map((row) => row.at)].sort((x, y) => y - x));
  });

  it('keeps a cron that is still failing out of Done and in Failing, with the board\'s item', () => {
    const day = buildDay(input({
      tasks: [task({ id: 'a', updatedAt: at(9) })],
      crons: [cron({ id: 'watch', name: 'location-watch', lastStatus: 'error', lastRun: new Date(at(14, 42)).toISOString() })],
      cronRuns: { watch: [run(at(14, 42), 'error', { error: 'model timeout' })] },
    }));
    expect(day.done.map((row) => row.key)).toEqual(['task:a']);
    expect(day.failing.map((row) => [row.cronId, row.item?.kind])).toEqual([['watch', 'cron-failed']]);
  });

  it('keeps the receipt of a failure from before midnight on the failing row, outside today\'s counts', () => {
    const last = run(MIDNIGHT - 10 * MINUTE, 'error', {
      runAt: MIDNIGHT - 12 * MINUTE, error: 'model timeout', summary: 'Got half way', sessionKey: 'agent:forge:cron:watch:run:1',
    });
    const watch = cron({ id: 'watch', lastStatus: 'error', lastRun: new Date(MIDNIGHT - 12 * MINUTE).toISOString() });
    const day = buildDay(input({ now: MIDNIGHT + 10 * MINUTE, crons: [watch], cronRuns: { watch: [last] } }));
    expect(day.failing).toHaveLength(1);
    expect(day.failing[0]).toMatchObject({ sessionKey: last.sessionKey, cron: { latest: last, error: 'model timeout', failedRuns: 0, failedAt: [] } });
    expect(day.stats.receipts.failedRuns).toBe(0);

    const stale = run(MIDNIGHT - 3 * HOUR, 'error', { summary: 'An older failure' });
    const behind = buildDay(input({ now: MIDNIGHT + 10 * MINUTE, crons: [watch], cronRuns: { watch: [stale] } }));
    expect(behind.failing[0].cron?.latest).toBeUndefined();
  });

  it('keeps a failing cron the operator marked seen on Now out of Done too', () => {
    const crons = [cron({ id: 'watch', name: 'location-watch', lastStatus: 'error', lastRun: new Date(at(14, 42)).toISOString() })];
    const cronRuns = { watch: [run(at(14, 42), 'error', { error: 'model timeout' })] };
    const base = { now: NOW, tasks: [], crons, cronRuns, sessions: [], agentStatus: {}, busyState: {}, agentNames: NAMES, sources: live() };
    const key = boardFor(base).lanes.failing[0].key;
    const board = buildBoard({ ...boardInputOf(base), seen: new Set([key]) });
    expect(board.counts.failing).toBe(0);
    const day = buildDay({ ...base, chatStates: board.chats, failingItems: board.failingNow });
    expect(day.done).toEqual([]);
    expect(day.failing.map((row) => row.cronId)).toEqual(['watch']);
  });

  it('leaves out what an off source would have given', () => {
    const sources = { ...live(), tasks: { state: 'off' as const } };
    const day = buildDay(input({ tasks: [task()], sources }));
    expect(day.done).toEqual([]);
  });

  it('builds compact facts with the missing sources named and no times on chat lines', () => {
    const day = buildDay(input({
      tasks: [task({ title: 'Ship it', updatedAt: at(14, 12), feedback: [{ at: at(14, 10), by: 'agent:forge', note: 'Merged #458 as 5edad4f.' }] })],
      sessions: [{ key: 'agent:main:main', updatedAt: at(14) }],
    }));
    const facts = dayFacts(day, ['cron runs'], [], NAMES);
    expect(facts).toMatchObject({
      day: '2026-11-28',
      counts: { sessions: 1, done: 1, merged: 1, cronFailed: 0 },
      waiting: [],
      failing: [],
      chats: ['Kim'],
      missing: ['cron runs'],
    });
    expect(facts.done).toEqual(['14:12 Task done: Ship it', '14:10 PR #458 merged (Ship it)']);
  });

  it('tells the paragraph what waits and what fails apart from what got done, never crons that recovered', () => {
    const day = buildDay(input({
      tasks: [task({ title: 'Ship it', updatedAt: at(14) })],
      crons: [cron({ id: 'c1', name: 'Nightly backup' }), cron({ id: 'c2', name: 'Morning brief' })],
      cronRuns: {
        c1: [run(at(13), 'error', { error: 'AccessDenied' }), run(at(7), 'ok', { summary: 'Brief sent' })],
        c2: [run(at(12)), run(at(8), 'error')],
      },
    }));
    const ask = { key: 'asks:agent:main:main:ask:1', source: 'asks' as const, sourceId: 'agent:main:main', kind: 'ask' as const, section: 'decide' as const, title: 'Kim', ownerId: 'main', updatedAt: at(14), priority: 'normal' as const, freshness: 'live' as const, open: null, detail: { ask: 'Should I post the notes?' } };
    const facts = dayFacts(day, [], [ask], NAMES);
    expect(facts.waiting).toEqual(['Kim asks: Should I post the notes?']);
    expect(facts.failing).toEqual(['Cron Nightly backup is failing: AccessDenied']);
    expect(facts.done).toEqual(['14:00 Task done: Ship it']);
    expect(facts.counts).not.toHaveProperty('cronOk');
    expect(facts.counts.cronFailed).toBe(1);
  });
});

describe('firstSentence', () => {
  it('ends at a sentence end, not inside versions, abbreviations or refs', () => {
    expect(firstSentence('Kim shipped v1.6.0 to the VPS. Then it checked the logs.')).toBe('Kim shipped v1.6.0 to the VPS.');
    expect(firstSentence('Forge fixed tests, e.g. the retry one, and opened PR #460. It waits on review.')).toBe('Forge fixed tests, e.g. the retry one, and opened PR #460.');
    expect(firstSentence('Should it merge now? You asked it to wait.')).toBe('Should it merge now?');
    expect(firstSentence('One sentence without an end')).toBe('One sentence without an end');
    expect(firstSentence('It said "done." Then it stopped.')).toBe('It said "done."');
  });
});

describe('splitDeskChats', () => {
  const row = (key: string, turn: 'failing' | 'waiting' | 'working' | null, children: ReturnType<typeof make>[] = []) => make(key, turn, children);
  function make(key: string, turn: 'failing' | 'waiting' | 'working' | null, children: unknown[]): import('./buildDay').ChatRow {
    return {
      key,
      title: key,
      lastActivity: at(12),
      topLevel: !key.includes(':subagent:'),
      spawned: key.includes(':subagent:'),
      running: turn === 'working',
      failing: turn === 'failing',
      failed: turn === 'failing',
      ended: false,
      turn,
      target: { sessionKey: key, ask: false },
      children: children as import('./buildDay').ChatRow[],
      finished: [],
    };
  }

  it('leaves out what Failing and Waiting on you hold, lifts their other runs, and splits by work', () => {
    const chats = [
      row('agent:kim:telegram', 'waiting', [row('agent:kim:subagent:a', 'working')]),
      row('agent:linus:main', 'working', [row('agent:linus:subagent:b', 'working'), row('agent:linus:subagent:c', 'failing')]),
      row('agent:tuna:main', null, [row('agent:tuna:telegram', 'waiting')]),
      row('agent:main:main', null),
    ];
    const { working, earlier } = splitDeskChats(chats);
    expect(working.map((chat) => [chat.key, chat.children.map((child) => child.key)])).toEqual([
      ['agent:kim:subagent:a', []],
      ['agent:linus:main', ['agent:linus:subagent:b']],
    ]);
    expect(earlier.map((chat) => [chat.key, chat.children.map((child) => child.key)])).toEqual([
      ['agent:tuna:main', []],
      ['agent:main:main', []],
    ]);
    // Nothing that waits or fails is left in either list.
    const keys = flattenChats([...working, ...earlier]).map((chat) => chat.key);
    expect(keys).not.toContain('agent:kim:telegram');
    expect(keys).not.toContain('agent:linus:subagent:c');
    expect(keys).not.toContain('agent:tuna:telegram');
  });
});

describe('PR attribution and timezone facts regressions (D-08, D-16)', () => {
  it('D-08a: does not steal PR #550 from PR #550 task when PR #553 result mentions "after #550"', () => {
    const pr550Task = task({
      id: 'finish-and-merge-nerve-pr-550',
      title: 'Finish and merge Nerve PR #550',
      status: 'done',
      completedAt: at(15, 17),
      updatedAt: at(15, 17),
      result: 'PR #550 merged cleanly to master.',
      resultAt: at(15, 17),
    });
    const pr553Task = task({
      id: 'finish-and-merge-nerve-pr-553',
      title: 'Finish and merge Nerve PR #553',
      status: 'done',
      completedAt: at(15, 23),
      updatedAt: at(15, 23),
      result: 'PR #553 rebase-merged to master after #550 landed.',
      resultAt: at(15, 23),
    });

    const day = buildDay(input({ now: at(16, 0), tasks: [pr550Task, pr553Task] }));
    const row550 = day.done.find((r) => r.taskId === 'finish-and-merge-nerve-pr-550');
    const row553 = day.done.find((r) => r.taskId === 'finish-and-merge-nerve-pr-553');
    const facts = dayFacts(day, [], [], NAMES);

    expect(row550?.prs?.map((p) => p.number)).toEqual([550]);
    expect(row553?.prs?.map((p) => p.number)).toEqual([553]);
    expect(facts.done.some((line) => line.includes('PR #550 merged (Finish and merge Nerve PR #553)'))).toBe(false);
    expect(facts.done.some((line) => line.includes('PR #550 merged (Finish and merge Nerve PR #550)'))).toBe(true);
  });

  it('D-08b: ignores contextual PR references in merge notes and preserves title-owned PRs', () => {
    const merged = mergedPrs(task({
      result: 'Merged #553 into master (rebased on #550, follow-up to PR #549, closes #120).',
      resultAt: at(14, 10),
      feedback: [
        { at: at(14, 15), by: 'agent:linus', note: 'PR #554 merged cleanly; stacked on #551.' },
      ],
    }), at(14, 20));
    expect(merged.map((pr) => pr.number)).toEqual([553, 554]);
  });

  it('D-08c: preserves explicit "Merged via PR #456" while still excluding contextual refs like "after #450"', () => {
    const simple = mergedPrs(task({ result: 'Merged via PR #456', resultAt: at(14, 10) }), at(14, 10));
    expect(simple.map((pr) => pr.number)).toEqual([456]);

    const withContext = mergedPrs(task({ result: 'Merged via PR #456 after #450.', resultAt: at(14, 10) }), at(14, 10));
    expect(withContext.map((pr) => pr.number)).toEqual([456]);
  });

  it('D-08d: handles single wrapped newlines in merge prose while preserving paragraph boundaries', () => {
    const wrapped = mergedPrs(task({ result: 'PR #553\nmerged cleanly.', resultAt: at(14, 10) }), at(14, 10));
    expect(wrapped.map((pr) => pr.number)).toEqual([553]);

    const crlfWrapped = mergedPrs(task({ result: 'PR #554\r\nmerged cleanly.', resultAt: at(14, 10) }), at(14, 10));
    expect(crlfWrapped.map((pr) => pr.number)).toEqual([554]);

    const paragraphs = mergedPrs(task({
      result: 'PR #550 waiting review\n\nPR #553\nmerged cleanly.',
      resultAt: at(14, 10),
    }), at(14, 10));
    expect(paragraphs.map((pr) => pr.number)).toEqual([553]);
  });

  it('D-16: dayFacts includes a non-empty viewer timezone tag (tz)', () => {
    const day = buildDay(input({ tasks: [task({ title: 'Ship it', updatedAt: at(14) })] }));
    const facts = dayFacts(day, [], [], NAMES) as Record<string, unknown>;
    expect(typeof facts.tz).toBe('string');
    expect(String(facts.tz).length).toBeGreaterThan(0);
  });

  it('guards ancestor cycles in session parent metadata without stack overflow or dropping chats', () => {
    const twoCycleA: Session = {
      key: 'agent:kim:subagent:a',
      parentSessionKey: 'agent:kim:subagent:b',
      updatedAt: at(14, 10),
    };
    const twoCycleB: Session = {
      key: 'agent:kim:subagent:b',
      parentSessionKey: 'agent:kim:subagent:a',
      updatedAt: at(14, 15),
    };
    const tail: Session = {
      key: 'agent:kim:subagent:c',
      parentSessionKey: 'agent:kim:subagent:a',
      updatedAt: at(14, 20),
    };
    const day = buildDay(input({ sessions: [twoCycleA, twoCycleB, tail] }));
    const flat = flattenChats(day.chats);
    expect(flat).toHaveLength(3);
    expect(day.stats.sessions).toBe(3);
    expect(new Set(flat.map((row) => row.key))).toEqual(new Set([twoCycleA.key, twoCycleB.key, tail.key]));
    expect(() => splitDeskChats(day.chats)).not.toThrow();
  });

  it('tolerates up to 60 seconds of server clock skew on today cron receipts', () => {
    const skewedOk = run(NOW + 30_000, 'ok');
    const tooFarFuture = run(NOW + 90_000, 'ok');
    const day = buildDay(input({
      crons: [cron({ id: 'c1', name: 'Heartbeat' })],
      cronRuns: { c1: [skewedOk, tooFarFuture] },
    }));
    expect(day.stats.cronOk).toBe(1);
    expect(day.cronsOk).toHaveLength(1);
    expect(day.cronsOk[0]?.at).toBe(NOW + 30_000);
  });
});
