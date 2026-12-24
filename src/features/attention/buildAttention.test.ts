import { describe, expect, it } from 'vitest';
import type { KanbanTask, TaskRunLink } from '@/features/kanban/types';
import type { KanbanProposal } from '@/features/kanban/hooks/useProposals';
import { normalizeCronJob, type CronJob } from '@/features/workspace/hooks/useCrons';
import type { Session } from '@/types';
import {
  buildAttention,
  rankItems,
  FAILURE_WINDOW_MS,
  GONE_QUIET_MS,
} from './buildAttention';
import { seenNames } from './failureKeys';
import type { AttentionInput, AttentionItem, AttentionSource, SourceStatus } from './types';
import type { CronRunEntry } from './today/buildDay';

const NOW = Date.UTC(2026, 10, 27, 8, 22);
const HOUR = 3_600_000;
const DAY = 86_400_000;

function task(overrides: Partial<KanbanTask> = {}): KanbanTask {
  return {
    id: 't1',
    title: 'Fix the backup',
    status: 'todo',
    priority: 'normal',
    createdBy: 'operator',
    createdAt: NOW - 2 * DAY,
    updatedAt: NOW - HOUR,
    version: 1,
    labels: [],
    columnOrder: 0,
    feedback: [],
    ...overrides,
  };
}

function run(overrides: Partial<TaskRunLink> = {}): TaskRunLink {
  return {
    sessionKey: 'agent:kim:main',
    startedAt: NOW - 2 * HOUR,
    status: 'running',
    ...overrides,
  };
}

function proposal(overrides: Partial<KanbanProposal> = {}): KanbanProposal {
  return {
    id: 'p1',
    type: 'create',
    payload: { title: 'Write release notes' },
    proposedBy: 'agent:kim',
    proposedAt: NOW - 3 * HOUR,
    status: 'pending',
    version: 1,
    ...overrides,
  };
}

function cron(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: 'c1',
    name: 'Nightly backup',
    enabled: true,
    scheduleKind: 'cron',
    schedule: '0 2 * * *',
    payloadKind: 'agentTurn',
    ...overrides,
  };
}

function session(overrides: Partial<Session> = {}): Session {
  return {
    key: 'agent:kim:subagent:abc',
    label: 'Research worker',
    updatedAt: NOW - 10 * 60_000,
    ...overrides,
  };
}

function live(): Record<AttentionSource, SourceStatus> {
  return {
    tasks: { state: 'live', checkedAt: NOW },
    proposals: { state: 'live', checkedAt: NOW },
    crons: { state: 'live', checkedAt: NOW },
    sessions: { state: 'live', checkedAt: NOW },
  };
}

function input(overrides: Partial<AttentionInput> = {}): AttentionInput {
  return {
    now: NOW,
    lastLook: NOW - 8 * HOUR,
    seen: new Set<string>(),
    tasks: [],
    proposals: [],
    crons: [],
    sessions: [],
    agentStatus: {},
    busyState: {},
    sources: live(),
    ...overrides,
  };
}

function all(brief: ReturnType<typeof buildAttention>): AttentionItem[] {
  return [...brief.decide, ...brief.blocked, ...brief.progress, ...brief.finished];
}

describe('buildAttention', () => {
  it('review task becomes a decide item with its result and run detail', () => {
    const t = task({
      status: 'review',
      assignee: 'agent:kim',
      result: 'Rotated the keys and updated the docs.',
      run: run({ status: 'done', endedAt: NOW - HOUR, childSessionKey: 'agent:kim:subagent:w1' }),
    });
    const brief = buildAttention(input({ tasks: [t] }));
    expect(brief.decide).toHaveLength(1);
    const item = brief.decide[0];
    expect(item).toMatchObject({
      key: 'tasks:t1:review',
      source: 'tasks',
      sourceId: 't1',
      kind: 'review',
      section: 'decide',
      title: 'Fix the backup',
      ownerId: 'kim',
      priority: 'normal',
      freshness: 'live',
      open: { type: 'task', id: 't1' },
    });
    expect(item.detail).toMatchObject({
      result: 'Rotated the keys and updated the docs.',
      runStatus: 'done',
      runEndedAt: NOW - HOUR,
      sessionKey: 'agent:kim:subagent:w1',
    });
    expect(all(brief)).toHaveLength(1);
  });

  it('an update proposal that changes priority ranks at the requested one', () => {
    const target = task({ id: 'deploy', title: 'Deploy the site', status: 'in-progress', priority: 'normal' });
    const p = proposal({ type: 'update', payload: { id: 'deploy', priority: 'critical' } });
    const brief = buildAttention(input({ tasks: [target], proposals: [p] }));
    expect(brief.decide.find((i) => i.kind === 'proposal')?.priority).toBe('critical');
  });

  it('pending proposal for an update takes the target task title and priority', () => {
    const target = task({ id: 'deploy', title: 'Deploy the site', status: 'in-progress', priority: 'high' });
    const p = proposal({ type: 'update', payload: { id: 'deploy', status: 'review' } });
    const brief = buildAttention(input({ tasks: [target], proposals: [p] }));
    const item = brief.decide.find((i) => i.kind === 'proposal');
    expect(item).toMatchObject({
      key: 'proposals:p1:proposal',
      source: 'proposals',
      title: 'Deploy the site',
      priority: 'high',
      ownerId: 'kim',
      updatedAt: NOW - 3 * HOUR,
      open: { type: 'proposal', id: 'p1' },
    });
    expect(item?.detail.proposedBy).toBe('agent:kim');
    expect(item?.detail.proposalChange).toBe('status');
  });

  it('failed run in todo within 7 days is blocked; older or aborted is not', () => {
    const recent = task({ id: 'recent', run: run({ status: 'error', endedAt: NOW - DAY, error: 'boom' }) });
    const old = task({ id: 'old', run: run({ status: 'error', endedAt: NOW - FAILURE_WINDOW_MS - HOUR }) });
    const aborted = task({ id: 'aborted', run: run({ status: 'aborted', endedAt: NOW - HOUR }) });
    const brief = buildAttention(input({ tasks: [recent, old, aborted] }));
    expect(brief.blocked.map((i) => i.sourceId)).toEqual(['recent']);
    expect(brief.blocked[0]).toMatchObject({
      kind: 'task-failed',
      key: `tasks:recent:task-failed:${NOW - 2 * HOUR}`,
      updatedAt: NOW - DAY,
    });
    expect(brief.blocked[0].detail.error).toBe('boom');
    expect(all(brief).some((i) => i.sourceId === 'old' || i.sourceId === 'aborted')).toBe(false);
  });

  it('shows a stop that was not confirmed, where the task is open or in review', () => {
    const error = 'It may still be working.';
    const stopped = run({ status: 'aborted', endedAt: NOW - HOUR, error });
    const confirmed = run({ status: 'aborted', endedAt: NOW - HOUR });
    const brief = buildAttention(input({ tasks: [
      task({ id: 'open', run: stopped }),
      task({ id: 'review', status: 'review', run: stopped }),
      task({ id: 'review-confirmed', status: 'review', run: confirmed }),
      task({ id: 'done', status: 'done', run: stopped }),
      task({ id: 'old', run: { ...stopped, endedAt: NOW - FAILURE_WINDOW_MS - HOUR } }),
    ] }));
    expect(brief.blocked.map((i) => i.sourceId)).toEqual(['open']);
    expect(brief.blocked[0]).toMatchObject({ kind: 'task-failed', updatedAt: NOW - HOUR, detail: { runStatus: 'aborted', error } });
    const errors = Object.fromEntries(brief.decide.map((i) => [i.sourceId, i.detail.error]));
    expect(errors).toEqual({ review: error, 'review-confirmed': undefined });
  });

  it('keeps the result recovery key separate from the link to the worker session', () => {
    const failed = task({ version: 5, run: run({
      status: 'error', sessionKey: 'run-1', childSessionKey: 'child-1', resultUnavailable: true,
    }) });
    const brief = buildAttention(input({ tasks: [failed] }));
    expect(brief.blocked[0].detail).toMatchObject({ sessionKey: 'child-1', resultRunKey: 'run-1', version: 5 });
  });

  it('failed run on a task no longer in backlog or todo is not shown', () => {
    const moved = task({ status: 'in-progress', run: run({ status: 'error', endedAt: NOW - HOUR }) });
    const done = task({ id: 't2', status: 'done', run: run({ status: 'error', endedAt: NOW - HOUR }) });
    const brief = buildAttention(input({ tasks: [moved, done] }));
    expect(all(brief)).toHaveLength(0);
  });

  it('running task whose session is silent for 3h is gone quiet, not in progress', () => {
    const quietKey = 'agent:kim:subagent:quiet';
    const busyKey = 'agent:kim:subagent:busy';
    const quiet = task({ id: 'quiet', status: 'in-progress', run: run({ sessionKey: quietKey, startedAt: NOW - 5 * HOUR }) });
    const busy = task({ id: 'busy', status: 'in-progress', run: run({ sessionKey: busyKey }) });
    const brief = buildAttention(input({
      tasks: [quiet, busy],
      sessions: [
        session({ key: quietKey, updatedAt: NOW - GONE_QUIET_MS - 60_000 }),
        session({ key: busyKey, updatedAt: NOW - 60_000 }),
      ],
    }));
    expect(brief.blocked.map((i) => i.sourceId)).toEqual(['quiet']);
    expect(brief.blocked[0].kind).toBe('gone-quiet');
    expect(brief.blocked[0].key).toBe(`tasks:quiet:gone-quiet:${NOW - 5 * HOUR}`);
    expect(brief.blocked[0].detail.quietSince).toBe(NOW - GONE_QUIET_MS - 60_000);
    expect(brief.progress.map((i) => i.sourceId)).toEqual(['busy']);
    expect(brief.progress[0].kind).toBe('task-running');
  });

  it('leaves a quiet run quiet, and a working one working, over a dropped line', () => {
    const rows = [
      session({ key: 'agent:kim:subagent:quiet', updatedAt: NOW - GONE_QUIET_MS - 60_000 }),
      session({ key: 'agent:kim:subagent:busy', updatedAt: NOW - 60_000 }),
    ];
    const tasks = ['quiet', 'busy'].map(id => task({
      id, status: 'in-progress', run: run({ sessionKey: `agent:kim:subagent:${id}`, startedAt: NOW - 5 * HOUR }),
    }));
    // Two hours after the line went: silence nobody could hear says nothing.
    const base = input({ tasks, sessions: rows });
    const brief = buildAttention({
      ...base, now: NOW + 4 * HOUR,
      sources: { ...base.sources, sessions: { state: 'error', error: 'not connected', checkedAt: NOW } },
    });
    expect(brief.blocked.map(i => i.sourceId)).toEqual(['quiet']);
    expect(brief.progress.map(i => i.sourceId)).toEqual(['busy']);
  });

  it('keys each run of a running task apart, so a new run is a new item (and a Stop for one never reaches the next)', () => {
    const keyOf = (startedAt: number) => buildAttention(input({
      tasks: [task({ status: 'in-progress', run: run({ startedAt }) })],
    })).progress.map((i) => i.key);
    expect(keyOf(NOW - 20 * 60_000)).toEqual([`tasks:t1:task-running:${NOW - 20 * 60_000}`]);
    expect(keyOf(NOW - 5 * 60_000)).toEqual([`tasks:t1:task-running:${NOW - 5 * 60_000}`]);
  });

  it('a run whose session shows recent activity is not gone quiet, whatever its updatedAt says', () => {
    const key = 'agent:kim:subagent:active';
    const t = task({ id: 'active', status: 'in-progress', run: run({ sessionKey: key, startedAt: NOW - 5 * HOUR }) });
    const brief = buildAttention(input({
      tasks: [t],
      sessions: [session({ key, updatedAt: NOW - GONE_QUIET_MS - 60_000, lastActivityAt: NOW - 60_000 })],
    }));
    expect(brief.blocked).toHaveLength(0);
    expect(brief.progress.map((i) => i.kind)).toEqual(['task-running']);
  });

  it('folds a session into its task', () => {
    const childKey = 'agent:kim:subagent:child';
    const t = task({ status: 'in-progress', run: run({ sessionKey: 'agent:kim:main', childSessionKey: childKey }) });
    const brief = buildAttention(input({
      tasks: [t],
      sessions: [session({ key: childKey, updatedAt: NOW - 60_000 })],
      busyState: { [childKey]: true },
    }));
    expect(brief.progress).toHaveLength(1);
    expect(brief.progress[0]).toMatchObject({ kind: 'task-running', sourceId: 't1' });
    expect(all(brief).some((i) => i.source === 'sessions')).toBe(false);
  });

  it('a running top-level agent session never appears; the agent line already shows it', () => {
    const mainKey = 'agent:kim:main';
    const brief = buildAttention(input({
      sessions: [session({ key: mainKey })],
      busyState: { [mainKey]: true },
      agentStatus: { [mainKey]: { status: 'THINKING', since: NOW - 5 * 60_000 } },
    }));
    expect(all(brief)).toHaveLength(0);
  });

  it('a failed run in an agent\'s main chat is a failing item that opens the chat', () => {
    const mainKey = 'agent:kim:main';
    const since = NOW - 20 * 60_000;
    const brief = buildAttention(input({
      sessions: [session({ key: mainKey, label: undefined, startedAt: since - 60_000, lastRunError: 'provider error' })],
      agentStatus: { [mainKey]: { status: 'ERROR', since } },
    }));
    expect(brief.blocked).toHaveLength(1);
    expect(brief.blocked[0]).toMatchObject({
      key: `sessions:${mainKey}:session-failed:${since - 60_000}`,
      kind: 'session-failed',
      source: 'sessions',
      ownerId: 'kim',
      updatedAt: since,
      open: { type: 'session', key: mainKey },
    });
    expect(brief.blocked[0].detail).toMatchObject({ sessionKey: mainKey, error: 'provider error' });
    expect(brief.progress).toHaveLength(0);
    expect(brief.allClear).toBe(false);
  });

  it('the operator\'s own Stop in a main chat leaves no failed item', () => {
    const mainKey = 'agent:kim:main';
    const brief = buildAttention(input({
      sessions: [session({ key: mainKey, status: 'killed', abortedLastRun: true, endedAt: NOW - 10 * 60_000 })],
      agentStatus: { [mainKey]: { status: 'IDLE', since: NOW - 10 * 60_000 } },
    }));
    expect(all(brief)).toHaveLength(0);
    expect(brief.allClear).toBe(true);
  });

  it('a main chat\'s failed item clears when a new run starts in it, and a finished run is not a failure', () => {
    const mainKey = 'agent:kim:main';
    const failed = buildAttention(input({
      sessions: [session({ key: mainKey })],
      agentStatus: { [mainKey]: { status: 'ERROR', since: NOW - 30 * 60_000 } },
    }));
    expect(failed.blocked.map((i) => i.kind)).toEqual(['session-failed']);

    const again = buildAttention(input({
      sessions: [session({ key: mainKey })],
      busyState: { [mainKey]: true },
      agentStatus: { [mainKey]: { status: 'THINKING', since: NOW - 60_000 } },
    }));
    expect(all(again)).toHaveLength(0);

    const done = buildAttention(input({
      sessions: [session({ key: mainKey })],
      agentStatus: { [mainKey]: { status: 'DONE', since: NOW - 60_000 } },
    }));
    expect(all(done)).toHaveLength(0);
  });

  describe('a failed run the gateway recorded, read by a page that did not see it', () => {
    /** The row a reload reads: the run's end and its error, and no live status. */
    const failed = (key: string, endedAt: number, overrides: Partial<Session> = {}) => session({
      key, label: undefined, status: 'failed', startedAt: endedAt - 60_000, endedAt, updatedAt: endedAt, lastRunError: 'Out of credits', ...overrides,
    });
    const MAIN = 'agent:kim:main';

    it('is listed for a main chat, a channel chat and a subagent alike', () => {
      const keys = [MAIN, 'agent:kim:telegram:direct:9', 'agent:kim:subagent:abc'];
      const brief = buildAttention(input({ sessions: keys.map((key) => failed(key, NOW - HOUR)) }));
      expect(brief.blocked.map((item) => [item.kind, item.detail.sessionKey, item.updatedAt, item.detail.error])).toEqual(
        [...keys].sort().map((key) => ['session-failed', key, NOW - HOUR, 'Out of credits']),
      );
      expect(brief.allClear).toBe(false);
    });

    it('stays through the night, for seven days or until it is marked seen', () => {
      const listed = (age: number, seen = new Set<string>()) => buildAttention(input({ sessions: [failed(MAIN, NOW - age)], seen }));
      const [item] = listed(3 * DAY).blocked;
      expect(item).toMatchObject({ kind: 'session-failed', updatedAt: NOW - 3 * DAY });
      expect(listed(8 * DAY).blocked).toEqual([]);
      const marked = listed(3 * DAY, new Set([item.key]));
      expect(marked.blocked).toEqual([]);
      expect(marked.seen.blocked.map((seen) => seen.key)).toEqual([item.key]);
    });

    it('goes when the chat works or has finished a run since, and a stop is not a failure', () => {
      const kinds = (row: Session) => buildAttention(input({ sessions: [row] })).blocked.map((item) => item.kind);
      expect(kinds(failed(MAIN, NOW - HOUR, { status: 'running', hasActiveRun: true, startedAt: NOW - 60_000, endedAt: undefined }))).toEqual([]);
      expect(kinds(failed(MAIN, NOW - HOUR, { status: 'done' }))).toEqual([]);
      expect(kinds(failed(MAIN, NOW - HOUR, { status: 'killed' }))).toEqual([]);
      expect(kinds(failed(MAIN, NOW - HOUR, { abortedLastRun: true }))).toEqual([]);
      expect(kinds(failed(MAIN, NOW - HOUR, { status: 'timeout' }))).toEqual(['session-failed']);
    });

    it('is not told twice for a cron, whose job lists it, nor for a summary run', () => {
      const rows = ['agent:kim:cron:c1', 'agent:kim:cron:c1:run:7', 'agent:kim:explicit:model-run-1'].map((key) => failed(key, NOW - HOUR));
      expect(buildAttention(input({ sessions: rows })).blocked).toEqual([]);
      // Seen live it is listed, until the working day ends.
      const live = (since: number) => buildAttention(input({
        sessions: [session({ key: 'agent:kim:cron:c1:run:7' })],
        agentStatus: { 'agent:kim:cron:c1:run:7': { status: 'ERROR', since } },
      })).blocked.length;
      expect([live(NOW - 60_000), live(NOW - 2 * DAY)]).toEqual([1, 0]);
    });

    it('of a subagent that was sent more work is a new one, although its row keeps the first start', () => {
      const key = 'agent:kim:subagent:abc';
      const row = (endedAt: number) => failed(key, endedAt, { startedAt: NOW - 9 * HOUR });
      const [first] = buildAttention(input({ sessions: [row(NOW - 8 * HOUR)] })).blocked;
      const again = buildAttention(input({ sessions: [row(NOW - HOUR)], seen: new Set([first.key]) }));
      expect(again.blocked.map((item) => item.updatedAt)).toEqual([NOW - HOUR]);
    });

    it('is told once, by the job, when the run was a job that runs in the chat', () => {
      const ranAt = NOW - HOUR;
      const job = normalizeCronJob({
        id: 'c1', name: 'Morning', enabled: true, agentId: 'kim', sessionTarget: 'main', schedule: { kind: 'cron', expr: '0 9 * * *' },
        payload: { kind: 'systemEvent', text: 'Good morning.' }, state: { lastRunAtMs: ranAt, lastRunStatus: 'error', lastError: 'Out of credits' },
      });
      const kinds = (row: Session) => buildAttention(input({ crons: [job], sessions: [row] })).blocked.map((item) => item.kind);
      expect(kinds(failed(MAIN, ranAt + 90_000, { startedAt: ranAt + 2_000 }))).toEqual(['cron-failed']);
      // Another run in that chat, and another agent's chat, are failures of their own.
      expect(kinds(failed(MAIN, NOW - 60_000)).sort()).toEqual(['cron-failed', 'session-failed']);
      expect(kinds(failed('agent:ops:main', ranAt + 90_000, { startedAt: ranAt + 2_000 })).sort()).toEqual(['cron-failed', 'session-failed']);
    });

    it('of a job is seen under any of its names: the job, its own chat, and the chat of the agent it ran in', () => {
      const ranAt = NOW - HOUR;
      const job = normalizeCronJob({
        id: 'c1', name: 'Morning', enabled: true, agentId: 'kim', sessionTarget: 'main', schedule: { kind: 'cron', expr: '0 9 * * *' },
        payload: { kind: 'systemEvent', text: 'Good morning.' }, state: { lastRunAtMs: ranAt, lastRunStatus: 'error', lastError: 'Out of credits' },
      });
      const sessions = [failed(MAIN, ranAt + 90_000, { startedAt: ranAt + 2_000 }), ...['c1', 'c2'].map((id) => failed(`agent:kim:cron:${id}`, ranAt + 90_000, { startedAt: ranAt + 1_000 }))];
      const names = [`crons:c1:cron-failed:${new Date(ranAt).toISOString()}`, `sessions:${MAIN}:session-failed:${ranAt + 2_000}`, `sessions:agent:kim:cron:c1:session-failed:${ranAt + 1_000}`];
      const item = buildAttention(input({ crons: [job], sessions })).blocked.find(({ kind }) => kind === 'cron-failed')!;
      expect(seenNames(item)).toEqual(names);
      const seenBy = (name: string) => buildAttention(input({ crons: [job], sessions, seen: new Set([name]) })).seen.blocked.map(({ kind }) => kind);
      for (const name of names) expect(seenBy(name)).toEqual(['cron-failed']);
      // An earlier failure in the same chat was another one
      expect(seenBy(`sessions:${MAIN}:session-failed:${ranAt - HOUR}`)).toEqual([]);
    });

    it('a message turned down before its run began is a new failure, not the one already seen', () => {
      // The gateway records no run for it, so the row still tells of the run before.
      const row = failed(MAIN, NOW - 5 * HOUR, { status: 'done', lastRunError: undefined });
      const seen = new Set([`sessions:${MAIN}:session-failed:${row.startedAt}`]);
      const brief = buildAttention(input({
        sessions: [row], seen, agentStatus: { [MAIN]: { status: 'ERROR', since: NOW - 60_000 } },
      }));
      expect(brief.blocked.map((item) => item.updatedAt)).toEqual([NOW - 60_000]);
    });
  });

  it('errored subagent session is a live-only blocked item', () => {
    const key = 'agent:kim:subagent:broken';
    const since = NOW - 20 * 60_000;
    const brief = buildAttention(input({
      sessions: [session({ key })],
      agentStatus: { [key]: { status: 'ERROR', since } },
      busyState: { [key]: true },
    }));
    expect(brief.blocked).toHaveLength(1);
    expect(brief.blocked[0]).toMatchObject({
      key: `sessions:${key}:session-failed:${since}`,
      kind: 'session-failed',
      source: 'sessions',
      ownerId: 'kim',
      updatedAt: since,
      open: { type: 'session', key },
    });
    expect(brief.progress).toHaveLength(0);
  });

  it('failing enabled cron is blocked with nextRun as deadline; disabled cron is ignored', () => {
    const lastRun = new Date(NOW - 6 * HOUR).toISOString();
    const nextRun = new Date(NOW + 18 * HOUR).toISOString();
    const failing = cron({ lastStatus: 'error', lastError: 'disk full', lastRun, nextRun });
    const disabled = cron({ id: 'c2', enabled: false, lastStatus: 'error', lastRun, nextRun });
    const brief = buildAttention(input({ crons: [failing, disabled] }));
    expect(brief.blocked).toHaveLength(1);
    expect(brief.blocked[0]).toMatchObject({
      key: `crons:c1:cron-failed:${lastRun}`,
      kind: 'cron-failed',
      title: 'Nightly backup',
      deadline: NOW + 18 * HOUR,
      updatedAt: NOW - 6 * HOUR,
      priority: 'normal',
      open: { type: 'cron', id: 'c1' },
    });
    expect(brief.blocked[0].detail).toMatchObject({ error: 'disk full', nextRun: NOW + 18 * HOUR });
  });

  it('a job is not failing after a check that went well, and a one-time job that failed is, though it is off', () => {
    const lastRun = new Date(NOW - 6 * HOUR).toISOString();
    const watcher = cron({ id: 'watch', scheduleKind: 'every', lastStatus: 'error', lastError: 'timed out', lastRun, consecutiveErrors: 0, lastTriggerEvalAtMs: NOW - 5 * 60_000 });
    const once = cron({ id: 'once', name: 'Remind me', enabled: false, scheduleKind: 'at', lastStatus: 'error', lastError: 'Out of credits', lastRun, consecutiveErrors: 1 });
    const brief = buildAttention(input({ crons: [watcher, once] }));
    expect(brief.blocked.map((item) => [item.key, item.updatedAt, item.detail.error])).toEqual([
      [`crons:once:cron-failed:${lastRun}`, NOW - 6 * HOUR, 'Out of credits'],
    ]);
    expect(brief.finished).toEqual([]);
    const seen = buildAttention(input({ crons: [once], seen: new Set([brief.blocked[0].key]) }));
    expect(seen.blocked).toEqual([]);
    // Off for another reason than a failure, it stays out, also with a failure before its good run.
    const runs = [{ at: NOW - HOUR, status: 'ok' }, { at: NOW - 2 * HOUR, status: 'error' }];
    expect(all(buildAttention(input({ crons: [{ ...once, lastStatus: 'ok' }], cronRuns: { once: runs } })))).toEqual([]);
  });

  it('successful cron runs are never listed on Now', () => {
    const after = cron({ id: 'after', name: 'Morning brief', lastStatus: 'ok', lastRun: new Date(NOW - HOUR).toISOString() });
    const before = cron({ id: 'before', lastStatus: 'success', lastRun: new Date(NOW - 10 * HOUR).toISOString() });
    const brief = buildAttention(input({ crons: [after, before] }));
    expect(all(brief)).toEqual([]);
    expect(brief.allClear).toBe(true);
  });

  it('a cron failure followed by a later good run is not failing, and reads as recovered since the last look', () => {
    const job = cron({ lastStatus: 'error', lastError: 'disk full', lastRun: new Date(NOW - 5 * HOUR).toISOString() });
    const cronRuns = {
      c1: [
        { at: NOW - 5 * HOUR, status: 'error', error: 'disk full' },
        { at: NOW - 2 * HOUR, status: 'ok' },
        { at: NOW - HOUR, status: 'ok' },
      ],
    };
    const brief = buildAttention(input({ crons: [job], cronRuns }));
    expect(brief.blocked).toEqual([]);
    expect(brief.finished).toHaveLength(1);
    expect(brief.finished[0]).toMatchObject({
      kind: 'cron-recovered',
      section: 'finished',
      title: 'Nightly backup',
      updatedAt: NOW - 2 * HOUR,
      detail: { failedAt: NOW - 5 * HOUR, error: 'disk full' },
    });
  });

  it('a cron whose newest run failed is failing even when an older one recovered', () => {
    const job = cron({ lastStatus: 'ok', lastRun: new Date(NOW - 3 * HOUR).toISOString() });
    const cronRuns = { c1: [{ at: NOW - 3 * HOUR, status: 'ok' }, { at: NOW - HOUR, status: 'error', error: 'timeout' }] };
    const brief = buildAttention(input({ crons: [job], cronRuns }));
    expect(brief.blocked.map((i) => i.kind)).toEqual(['cron-failed']);
    expect(brief.blocked[0].detail.error).toBe('timeout');
    expect(brief.finished).toEqual([]);
  });

  it('a failure before the last look that recovered is not news', () => {
    const job = cron({ lastStatus: 'ok', lastRun: new Date(NOW - HOUR).toISOString() });
    const cronRuns = { c1: [{ at: NOW - 10 * HOUR, status: 'error' }, { at: NOW - HOUR, status: 'ok' }] };
    expect(buildAttention(input({ crons: [job], cronRuns })).finished).toEqual([]);
  });

  it('exec approvals rank first among decisions, carry their command, and expire', () => {
    const approvals = [
      { id: 'a1', command: 'rm -rf build', cwd: '/srv/app', agentId: 'kim', sessionKey: 'agent:kim:main', decisions: ['allow-once', 'allow-always', 'deny'] as const, createdAt: NOW - 60_000, expiresAt: NOW + 30 * 60_000 },
      { id: 'a2', command: 'old', decisions: ['allow-once', 'deny'] as const, createdAt: NOW - HOUR, expiresAt: NOW - 1 },
    ].map((a) => ({ ...a, decisions: [...a.decisions] }));
    const brief = buildAttention(input({
      tasks: [task({ status: 'review', priority: 'critical', dueAt: NOW - HOUR })],
      approvals,
      sources: { ...live(), approvals: { state: 'live', checkedAt: NOW } },
    }));
    expect(brief.decide.map((i) => i.kind)).toEqual(['approval', 'review']);
    expect(brief.decide[0]).toMatchObject({
      key: 'approvals:a1:approval',
      title: 'rm -rf build',
      ownerId: 'kim',
      open: { type: 'session', key: 'agent:kim:main' },
      detail: { command: 'rm -rf build', cwd: '/srv/app', decisions: ['allow-once', 'allow-always', 'deny'] },
    });
  });

  it('a gateway without approvals does not hold the all clear; approvals loading or unreadable do', () => {
    expect(buildAttention(input({ sources: { ...live(), approvals: { state: 'off' } } })).allClear).toBe(true);
    expect(buildAttention(input()).allClear).toBe(true);
    expect(buildAttention(input({ sources: { ...live(), approvals: { state: 'loading' } } })).allClear).toBe(false);
    expect(buildAttention(input({ sources: { ...live(), approvals: { state: 'error', error: 'boom' } } })).allClear).toBe(false);
  });

  it('a review without a result rests on the newest note an agent left on its card', () => {
    const feedback = [
      { at: NOW - 5 * HOUR, by: 'agent:kim' as const, note: 'Started on it.' },
      { at: NOW - 2 * HOUR, by: 'agent:linus' as const, note: '  Opened https://github.com/acme/app/pull/460, all checks pass.\n' },
      { at: NOW - 3 * HOUR, by: 'agent:kim' as const, note: 'Halfway there.' },
      { at: NOW - HOUR, by: 'operator' as const, note: 'Mind the retry.' },
      { at: NOW - HOUR, by: 'agent:kim' as const, note: '  ' },
    ];
    const detail = (overrides: Partial<KanbanTask>) => buildAttention(input({ tasks: [task({ status: 'review', ...overrides })] })).decide[0].detail;
    expect(detail({ feedback })).toMatchObject({
      evidence: 'Opened https://github.com/acme/app/pull/460, all checks pass.',
      note: { by: 'linus', at: NOW - 2 * HOUR },
      measure: 'PR #460',
      links: [{ label: 'PR #460', href: 'https://github.com/acme/app/pull/460' }],
    });
    // A result is what was asked for, so it goes before any note.
    const withResult = detail({ feedback, result: 'Patched the backoff.' });
    expect(withResult).toMatchObject({ evidence: 'Patched the backoff.' });
    expect(withResult.note).toBeUndefined();
    expect(withResult.measure).toBeUndefined();
    // The operator's own words are not a report.
    const own = detail({ feedback: [feedback[3]] });
    expect([own.evidence, own.note]).toEqual([undefined, undefined]);
  });

  it('a review carries the pull request links in its result and notes', () => {
    const t = task({
      status: 'review',
      result: 'Opened https://github.com/acme/app/pull/460 for review.',
      feedback: [{ at: NOW - HOUR, by: 'agent:kim', note: 'See also https://github.com/acme/app/pull/461' }],
    });
    const [item] = buildAttention(input({ tasks: [t] })).decide;
    expect(item.detail.links).toEqual([
      { label: 'PR #460', href: 'https://github.com/acme/app/pull/460' },
      { label: 'PR #461', href: 'https://github.com/acme/app/pull/461' },
    ]);
    expect(buildAttention(input({ tasks: [task({ status: 'review', result: 'Fixed #12.' })] })).decide[0].detail.links).toBeUndefined();
  });

  it('a running session is named in words, never by its key', () => {
    const brief = buildAttention(input({
      tasks: [task({ id: 'renew-certs', title: 'Renew the certificates', status: 'done' })],
      sessions: [session({ key: 'agent:kim:subagent:x1', label: 'kb-renew-certs-1795864537794' })],
      busyState: { 'agent:kim:subagent:x1': true },
    }));
    expect(brief.progress[0].title).toBe('Renew the certificates');
  });

  describe('how long a session has been at work', () => {
    const KEY = 'agent:kim:subagent:abc';
    // The live status moves with every step: a tool call that began a moment ago.
    const step = { [KEY]: { status: 'THINKING' as const, toolName: 'exec', since: NOW - 5_000 } };

    it('is the start of its run, not of the step it is on', () => {
      const brief = buildAttention(input({
        sessions: [session({ key: KEY, status: 'running', hasActiveRun: true, startedAt: NOW - HOUR })],
        agentStatus: step,
      }));
      expect(brief.progress[0].updatedAt).toBe(NOW - HOUR);
    });

    it('is not the start of the run before, which the row still holds until it is read again', () => {
      // The gateway clears the end when a run starts, so a row with a start and a later end is the last run's.
      const before = session({ key: KEY, status: 'done', startedAt: NOW - 3 * HOUR, endedAt: NOW - 2 * HOUR });
      expect(buildAttention(input({ sessions: [before], agentStatus: step })).progress[0].updatedAt).toBe(NOW - 5_000);
      // Waiting for its turn: running by the gateway's word, but its start is not written yet.
      const queued = { ...before, status: 'running', hasActiveRun: true, updatedAt: NOW - 1_000 };
      expect(buildAttention(input({ sessions: [queued] })).progress[0].updatedAt).toBe(NOW - 1_000);
    });
  });

  describe('a running cron', () => {
    const KEY = 'agent:linus:cron:job-1';
    // What the gateway lists mid-run: no start of its own, and an updatedAt from ten days ago.
    const reused = session({ key: KEY, label: 'Automation: nerve-pr-review-fix', updatedAt: NOW - 10 * 24 * HOUR, status: 'running' });
    const job = cron({ id: 'job-1', name: 'nerve-pr-review-fix', lastRun: new Date(NOW - 30 * 60_000).toISOString() });

    it('is timed by when its run was due, not by its reused session', () => {
      const brief = buildAttention(input({
        sessions: [reused],
        crons: [{ ...job, nextRun: new Date(NOW - 7_000).toISOString() }],
      }));
      expect(brief.progress[0].updatedAt).toBe(NOW - 7_000);
      expect(brief.progress[0].detail.startUnknown).toBeUndefined();
      // The run before ended ahead of that time, so it does not speak against it.
      const after = buildAttention(input({
        sessions: [{ ...reused, endedAt: NOW - 26 * 60_000 }],
        crons: [{ ...job, nextRun: new Date(NOW - 7_000).toISOString() }],
      }));
      expect(after.progress[0].updatedAt).toBe(NOW - 7_000);
    });

    it('takes its own start when the gateway gives one', () => {
      const brief = buildAttention(input({
        sessions: [{ ...reused, startedAt: NOW - 90_000 }],
        crons: [{ ...job, nextRun: new Date(NOW - 7_000).toISOString() }],
      }));
      expect(brief.progress[0].updatedAt).toBe(NOW - 90_000);
    });

    it('does not time a new run by the run before it, when a list is a read behind', () => {
      const live = { [KEY]: { status: 'THINKING' as const, since: NOW - 20_000 } };
      // The session list still holds the last run's start and end.
      const stale = buildAttention(input({
        sessions: [{ ...reused, startedAt: NOW - 30 * 60_000, endedAt: NOW - 26 * 60_000 }],
        crons: [{ ...job, nextRun: new Date(NOW + 20 * 60_000).toISOString() }],
        agentStatus: live,
      }));
      expect(stale.progress[0].updatedAt).toBe(NOW - 20_000);
      // The cron list still holds the due time of a run that has since ended.
      const behind = buildAttention(input({
        sessions: [{ ...reused, endedAt: NOW - 60_000 }],
        crons: [{ ...job, nextRun: new Date(NOW - 5 * 60_000).toISOString() }],
        agentStatus: live,
      }));
      expect(behind.progress[0].updatedAt).toBe(NOW - 20_000);
    });

    it('says its start is unknown when the run began outside its schedule', () => {
      const brief = buildAttention(input({
        sessions: [reused],
        crons: [{ ...job, nextRun: new Date(NOW + 20 * 60_000).toISOString() }],
      }));
      expect(brief.progress[0].detail.startUnknown).toBe(true);
      expect(brief.progress[0].updatedAt).toBe(NOW);
    });

    it('then counts from the first live event this page saw', () => {
      const brief = buildAttention(input({
        sessions: [reused],
        crons: [{ ...job, nextRun: new Date(NOW + 20 * 60_000).toISOString() }],
        agentStatus: { [KEY]: { status: 'THINKING', since: NOW - 40_000 } },
      }));
      expect(brief.progress[0].updatedAt).toBe(NOW - 40_000);
      expect(brief.progress[0].detail.startUnknown).toBeUndefined();
    });
  });

  it('review task is not also finished', () => {
    const t = task({ status: 'review', run: run({ status: 'done', endedAt: NOW - HOUR }) });
    const brief = buildAttention(input({ tasks: [t] }));
    expect(brief.decide.map((i) => i.sourceId)).toEqual(['t1']);
    expect(brief.finished).toHaveLength(0);
  });

  it('seen keys move to brief.seen; a new failure of the same task has a new key and is shown', () => {
    const first = task({ run: run({ status: 'error', startedAt: NOW - 5 * HOUR, endedAt: NOW - 4 * HOUR }) });
    const seenKey = buildAttention(input({ tasks: [first] })).blocked[0].key;

    const seenBrief = buildAttention(input({ tasks: [first], seen: new Set([seenKey]) }));
    expect(seenBrief.blocked).toHaveLength(0);
    expect(seenBrief.seen.blocked.map((i) => i.key)).toEqual([seenKey]);

    const again = task({ run: run({ status: 'error', startedAt: NOW - HOUR, endedAt: NOW - 30 * 60_000 }) });
    const againBrief = buildAttention(input({ tasks: [again], seen: new Set([seenKey]) }));
    expect(againBrief.blocked).toHaveLength(1);
    expect(againBrief.blocked[0].key).not.toBe(seenKey);
    expect(againBrief.seen.blocked).toHaveLength(0);
  });

  it('brief is not clear while a source is loading or errored', () => {
    const empty = buildAttention(input());
    expect(empty.allClear).toBe(true);

    const loading = buildAttention(input({ sources: { ...live(), crons: { state: 'loading' } } }));
    expect(loading.allClear).toBe(false);

    const errored = buildAttention(input({
      crons: [cron({ lastStatus: 'error', lastRun: new Date(NOW - HOUR).toISOString() })],
      sources: { ...live(), crons: { state: 'error', error: 'HTTP 502' } },
    }));
    expect(errored.allClear).toBe(false);
    expect(errored.sources.crons).toEqual({ state: 'error', error: 'HTTP 502' });
  });

  it('an errored source keeps contributing its retained items, shown as stale', () => {
    const errored = buildAttention(input({
      tasks: [task({ status: 'review' })],
      crons: [cron({ lastStatus: 'error', lastRun: new Date(NOW - HOUR).toISOString() })],
      sources: {
        ...live(),
        tasks: { state: 'error', error: 'HTTP 503' },
        crons: { state: 'error', error: 'HTTP 502' },
      },
    }));
    expect(errored.decide.map((i) => [i.sourceId, i.freshness])).toEqual([['t1', 'stale']]);
    expect(errored.blocked.map((i) => [i.sourceId, i.freshness])).toEqual([['c1', 'stale']]);
    expect(errored.allClear).toBe(false);
  });

  it('tasks source off produces no task or proposal items, and holds back no all-clear', () => {
    const brief = buildAttention(input({
      tasks: [task({ status: 'review' })],
      proposals: [proposal()],
      sources: { ...live(), tasks: { state: 'off' } },
    }));
    expect(all(brief).some((i) => i.source === 'tasks' || i.source === 'proposals')).toBe(false);
    // Hidden Tasks are not unknown: with nothing else waiting the board is all clear.
    expect(brief.allClear).toBe(true);
    expect(buildAttention(input({ sources: { ...live(), tasks: { state: 'off' }, proposals: { state: 'off' } } })).allClear).toBe(true);
    expect(buildAttention(input({ sources: { ...live(), crons: { state: 'loading' }, tasks: { state: 'off' } } })).allClear).toBe(false);
  });

  it('a create proposal takes its payload priority when it is a valid one, else normal', () => {
    const brief = buildAttention(input({
      proposals: [
        proposal({ id: 'urgent', payload: { title: 'Patch the gateway', priority: 'critical' } }),
        proposal({ id: 'odd', payload: { title: 'Odd one', priority: 'urgent' } }),
        proposal({ id: 'none', payload: { title: 'No priority' } }),
      ],
    }));
    const priorityOf = (id: string) => brief.decide.find((i) => i.sourceId === id)?.priority;
    expect(priorityOf('urgent')).toBe('critical');
    expect(priorityOf('odd')).toBe('normal');
    expect(priorityOf('none')).toBe('normal');
  });

  it('reads a string lastActivity as session activity', () => {
    const key = 'agent:kim:subagent:iso';
    const t = task({
      status: 'in-progress',
      updatedAt: NOW - 5 * HOUR,
      run: run({ sessionKey: key }),
    });
    const brief = buildAttention(input({
      tasks: [t],
      sessions: [session({ key, updatedAt: undefined, lastActivity: new Date(NOW - 60_000).toISOString() })],
    }));
    expect(brief.progress.map((i) => i.kind)).toEqual(['task-running']);
    expect(brief.blocked).toHaveLength(0);
  });

  it('uses the newest of updatedAt and lastActivity', () => {
    const key = 'agent:kim:subagent:both';
    const t = task({
      status: 'in-progress',
      updatedAt: NOW - 5 * HOUR,
      run: run({ sessionKey: key }),
    });
    const brief = buildAttention(input({
      tasks: [t],
      sessions: [session({ key, updatedAt: NOW - 4 * HOUR, lastActivity: new Date(NOW - 60_000).toISOString() })],
    }));
    expect(brief.progress.map((i) => i.kind)).toEqual(['task-running']);
    expect(brief.blocked).toHaveLength(0);
  });

  it('an errored session linked to a finished task run still shows as session-failed', () => {
    const key = 'agent:kim:subagent:err';
    const since = NOW - 20 * 60_000;
    const done = task({
      status: 'done',
      run: run({ status: 'done', sessionKey: key, endedAt: NOW - HOUR }),
    });
    const brief = buildAttention(input({
      tasks: [done],
      sessions: [session({ key })],
      agentStatus: { [key]: { status: 'ERROR', since } },
    }));
    expect(brief.blocked.map((i) => i.kind)).toEqual(['session-failed']);
  });

  it('counts quiet time from the run start, not older session activity', () => {
    const key = 'agent:kim:subagent:fresh';
    const t = task({ status: 'in-progress', updatedAt: NOW - 5 * HOUR, run: run({ sessionKey: key, startedAt: NOW - 60_000 }) });
    const brief = buildAttention(input({ tasks: [t], sessions: [session({ key, updatedAt: NOW - 4 * HOUR })] }));
    expect(brief.progress.map((i) => i.kind)).toEqual(['task-running']);
    expect(brief.blocked).toHaveLength(0);
  });

  it('does not report gone quiet while sessions cannot be read', () => {
    const key = 'agent:kim:subagent:dark';
    const t = task({ status: 'in-progress', run: run({ sessionKey: key, startedAt: NOW - 5 * HOUR }) });
    const brief = buildAttention(input({
      tasks: [t],
      sessions: [session({ key, updatedAt: NOW - 4 * HOUR })],
      sources: { ...live(), sessions: { state: 'error' } },
    }));
    expect(brief.progress.map((i) => i.kind)).toEqual(['task-running']);
    expect(brief.blocked).toHaveLength(0);
  });

  it('an errored session linked to a running task run shows as session-failed', () => {
    const key = 'agent:kim:subagent:running-err';
    const since = NOW - 10 * 60_000;
    const t = task({ status: 'in-progress', run: run({ sessionKey: key, startedAt: NOW - 30 * 60_000 }) });
    const brief = buildAttention(input({
      tasks: [t],
      sessions: [session({ key, updatedAt: NOW - 60_000 })],
      agentStatus: { [key]: { status: 'ERROR', since } },
    }));
    expect(brief.blocked.map((i) => i.kind)).toEqual(['session-failed']);
  });

  it('a listed run that ended failed stays a session failure while its task still says running', () => {
    const key = 'agent:kim:subagent:listed-fail';
    const t = task({ status: 'in-progress', run: run({ sessionKey: key, startedAt: NOW - 30 * 60_000 }) });
    const brief = buildAttention(input({
      tasks: [t],
      sessions: [session({ key, status: 'failed', startedAt: NOW - 30 * 60_000, endedAt: NOW - 5 * 60_000, updatedAt: NOW - 5 * 60_000 })],
    }));
    expect(brief.blocked.map((i) => i.kind)).toEqual(['session-failed']);
  });

  it('names a failed cron by when its run started, so a new failure is not hidden by one already seen', () => {
    const iso = (ms: number) => new Date(ms).toISOString();
    const keyOf = (job: ReturnType<typeof cron>, cronRuns?: Record<string, CronRunEntry[]>) =>
      buildAttention(input({ crons: [job], cronRuns })).blocked.map((i) => i.key);
    const first = NOW - 2 * HOUR;
    const second = NOW - HOUR;
    // The job says its 10:00 run failed; the history has that run, timed by its end, with runAtMs
    const firstRun = { at: first + 15_000, runAt: first, status: 'error' };
    const job = cron({ lastStatus: 'error', lastRun: iso(first) });
    expect(keyOf(job)).toEqual([`crons:c1:cron-failed:${iso(first)}`]);
    expect(keyOf(job, { c1: [firstRun] })).toEqual([`crons:c1:cron-failed:${iso(first)}`]);
    // The history has a newer failed run before the job says so: it is a new alert
    const secondRun = { at: second + 15_000, runAt: second, status: 'error' };
    expect(keyOf(job, { c1: [firstRun, secondRun] })).toEqual([`crons:c1:cron-failed:${iso(second)}`]);
    // ...and keeps that key once the job catches up
    expect(keyOf(cron({ lastStatus: 'error', lastRun: iso(second) }), { c1: [firstRun, secondRun] })).toEqual([`crons:c1:cron-failed:${iso(second)}`]);
    // A history entry without runAtMs never re-keys the job's own last run
    expect(keyOf(job, { c1: [{ at: first + 15_000, status: 'error' }] })).toEqual([`crons:c1:cron-failed:${iso(first)}`]);
  });

  it('a failing cron with no run time and no history is one stable item', () => {
    const job = cron({ lastStatus: 'error', lastError: 'boom' });
    expect(buildAttention(input({ crons: [job] })).blocked.map((i) => i.key)).toEqual(['crons:c1:cron-failed:unknown']);
    expect(buildAttention(input({ crons: [job], now: NOW + HOUR })).blocked.map((i) => i.key)).toEqual(['crons:c1:cron-failed:unknown']);
  });

  it('does not count a failed task run as both session-failed and task-running (F13)', () => {
    const key = 'agent:forge:subagent:build-42';
    const t = task({
      id: 't-fail-slot',
      title: 'Run release verification',
      status: 'in-progress',
      assignee: 'agent:forge',
      run: run({ sessionKey: key, startedAt: NOW - 20 * 60_000, status: 'running' }),
    });
    const brief = buildAttention(input({
      tasks: [t],
      sessions: [session({ key, status: 'failed', endedAt: NOW - 2 * 60_000, updatedAt: NOW - 2 * 60_000 })],
      agentStatus: { [key]: { status: 'ERROR', since: NOW - 2 * 60_000 } },
    }));
    expect(brief.blocked.some((i) => i.kind === 'session-failed')).toBe(true);
    expect(brief.progress.filter((i) => i.kind === 'task-running' && i.sourceId === 't-fail-slot')).toHaveLength(0);
  });

  it('uses lastLook for since and falls back to the last 24 hours', () => {
    expect(buildAttention(input({ lastLook: NOW - HOUR })).since).toBe(NOW - HOUR);
    expect(buildAttention(input({ lastLook: null })).since).toBe(NOW - DAY);
  });
});

describe('rankItems', () => {
  function item(key: string, overrides: Partial<AttentionItem> = {}): AttentionItem {
    return {
      key,
      source: 'tasks',
      sourceId: key,
      kind: 'review',
      section: 'decide',
      title: key,
      updatedAt: NOW - HOUR,
      priority: 'normal',
      freshness: 'live',
      open: { type: 'task', id: key },
      detail: {},
      ...overrides,
    };
  }

  it('rankItems: overdue deadline, then soonest deadline, then critical before normal, then oldest first', () => {
    const items = [
      item('newer-normal', { updatedAt: NOW - HOUR }),
      item('later-deadline', { deadline: NOW + 5 * HOUR }),
      item('critical', { priority: 'critical', updatedAt: NOW - 60_000 }),
      item('overdue', { deadline: NOW - HOUR }),
      item('older-normal', { updatedAt: NOW - 5 * HOUR }),
      item('soon-deadline', { deadline: NOW + HOUR }),
    ];
    const ranked = rankItems(items, NOW);
    expect(ranked.map((i) => i.key)).toEqual([
      'overdue',
      'soon-deadline',
      'later-deadline',
      'critical',
      'older-normal',
      'newer-normal',
    ]);
    expect(items[0].key).toBe('newer-normal');
  });
});

describe('buildAttention failed linked session absent from sessions list', () => {
  it('keeps the failed run visible as session-failed without counting it as working or offering broken Retry', () => {
    const now = Date.UTC(2026, 11, 7, 14, 0, 0);
    const childKey = 'agent:linus:subagent:absent-failed';
    const brief = buildAttention({
      tasks: [
        {
          id: 't-absent-fail',
          title: 'Absent session failure',
          status: 'in-progress',
          priority: 'high',
          createdBy: 'operator',
          createdAt: now - 30 * 60_000,
          updatedAt: now - 5 * 60_000,
          version: 1,
          labels: [],
          columnOrder: 0,
          feedback: [],
          run: {
            sessionKey: childKey,
            startedAt: now - 20 * 60_000,
            status: 'running',
          },
        },
      ],
      proposals: [],
      crons: [],
      sessions: [],
      agentStatus: { [childKey]: { status: 'ERROR', since: now - 2 * 60_000 } },
      busyState: {},
      approvals: [],
      seen: new Set(),
      now,
      lastLook: now - 3_600_000,
      sources: {
        tasks: { state: 'live' },
        proposals: { state: 'live' },
        crons: { state: 'live' },
        sessions: { state: 'live' },
      },
    });
    expect(brief.progress).toHaveLength(0);
    expect(brief.allClear).toBe(false);
    expect(brief.blocked.filter((i) => i.kind === 'session-failed')).toHaveLength(1);
    expect(brief.blocked[0]?.sourceId).toBe('t-absent-fail');
  });

  it('skips done and cancelled tasks with stale run.status === running', () => {
    const now = Date.UTC(2026, 11, 7, 14, 0, 0);
    const closedDone = {
      id: 't-done-stale',
      title: 'Already done',
      status: 'done' as const,
      priority: 'normal' as const,
      createdBy: 'operator' as const,
      createdAt: now - 5 * 3_600_000,
      updatedAt: now - 4 * 3_600_000,
      version: 2,
      labels: [],
      columnOrder: 0,
      feedback: [],
      run: {
        sessionKey: 'agent:linus:subagent:done-stale',
        startedAt: now - 5 * 3_600_000,
        status: 'running' as const,
      },
    };
    const closedCancelled = {
      ...closedDone,
      id: 't-cancel-stale',
      title: 'Cancelled task',
      status: 'cancelled' as const,
      run: {
        sessionKey: 'agent:linus:subagent:cancel-stale',
        startedAt: now - 30 * 60_000,
        status: 'running' as const,
      },
    };
    const brief = buildAttention({
      tasks: [closedDone, closedCancelled],
      proposals: [],
      crons: [],
      sessions: [],
      agentStatus: {},
      busyState: {},
      approvals: [],
      seen: new Set(),
      now,
      lastLook: now - 3_600_000,
      sources: {
        tasks: { state: 'live' },
        proposals: { state: 'live' },
        crons: { state: 'live' },
        sessions: { state: 'live' },
      },
    });
    expect(brief.progress).toHaveLength(0);
    expect(brief.blocked).toHaveLength(0);
    expect(brief.allClear).toBe(true);
  });
});
