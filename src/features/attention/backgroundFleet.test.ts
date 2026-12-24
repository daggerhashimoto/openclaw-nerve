import { describe, expect, it } from 'vitest';
import type { KanbanTask } from '@/features/kanban/types';
import type { QuestionPrompt } from '@/features/questions/questionModel';
import type { CronJob } from '@/features/workspace/hooks/useCrons';
import type { Session } from '@/types';
import { backgroundFleet, type BackgroundFleetInput } from './backgroundFleet';
import { buildBoard } from './buildBoard';
import { carryAsks, type CarriedAsk } from './carriedAsks';
import type { ExecApproval } from './execApprovals';
import { questionNavKey } from './itemCommands';
import { dismissRequest, type LaterEntry } from './later';
import type { ThreadSummary } from './useAttentionSummaries';

const NOW = new Date(2026, 11, 9, 15, 0).getTime();
const MIN = 60_000;
const LIVE = { state: 'live' as const, checkedAt: NOW };

const KIM: Session = { key: 'agent:main:main', identityName: 'Kim', updatedAt: NOW - 30 * MIN };
const TAYLOR: Session = { key: 'agent:taylor:main', identityName: 'Taylor', updatedAt: NOW - 12 * MIN };
const GIZMO: Session = { key: 'agent:gizmo:main', identityName: 'Gizmo', updatedAt: NOW - 40 * MIN };

function input(overrides: Partial<BackgroundFleetInput> = {}): BackgroundFleetInput {
  return {
    now: NOW,
    lastLook: null,
    seen: new Set(),
    tasks: [],
    proposals: [],
    crons: [],
    approvals: [],
    sessions: [KIM, TAYLOR, GIZMO],
    agentStatus: {},
    busyState: {},
    sources: { tasks: LIVE, proposals: LIVE, crons: LIVE, sessions: LIVE, approvals: LIVE },
    later: new Map(),
    prompts: [],
    carried: new Map(),
    ...overrides,
  };
}

function review(overrides: Partial<KanbanTask> = {}): KanbanTask {
  return {
    id: 'r1',
    title: 'Usage panel: plan limits lead',
    status: 'review',
    priority: 'normal',
    assignee: 'agent:main',
    createdBy: 'operator',
    createdAt: NOW - 300 * MIN,
    updatedAt: NOW - 22 * MIN,
    version: 1,
    labels: [],
    columnOrder: 0,
    feedback: [],
    result: 'Plan limits now lead the usage panel.',
    resultAt: NOW - 22 * MIN,
    ...overrides,
  };
}

const failingCron: CronJob = {
  id: 'c1',
  name: 'location-watch',
  enabled: true,
  scheduleKind: 'cron',
  payloadKind: 'agentTurn',
  lastStatus: 'error',
  lastRun: new Date(NOW - 9 * MIN).toISOString(),
  lastError: 'Timed out',
};

const approval: ExecApproval = {
  id: 'a1',
  command: 'git push origin chore/changelog-date',
  agentId: 'main',
  sessionKey: 'agent:main:main',
  decisions: ['allow-once', 'allow-always', 'deny'],
  createdAt: NOW - 2 * MIN,
  expiresAt: NOW + 8 * MIN,
};

function prompt(overrides: Partial<QuestionPrompt> = {}): QuestionPrompt {
  return {
    id: 'q1',
    questions: [{ questionId: 'q', header: 'Release', question: 'Tag tonight?', options: [{ label: 'Yes' }, { label: 'No' }] }] as QuestionPrompt['questions'],
    agentId: 'gizmo',
    sessionKey: 'agent:gizmo:main',
    createdAtMs: NOW - 4 * MIN,
    expiresAtMs: NOW + 26 * MIN,
    status: 'pending',
    ...overrides,
  };
}

const asked = (ask: string, lastAt: number): ThreadSummary => ({ status: 'ready', text: 'Drafted both.', lastSpeaker: 'agent', lastAt, judged: true, ask });

/** What the Desk would have noted for Taylor's chat while it was on screen. */
function carriedFrom(sessions: Session[]): ReadonlyMap<string, CarriedAsk> {
  return carryAsks(new Map(), { 'agent:taylor:main': asked('Lead with the Desk or with voice calls?', NOW - 12 * MIN) }, sessions);
}

/** The board's key for the one item this input holds in `lane`. */
function keyIn(lane: 'failing' | 'waiting', overrides: Partial<BackgroundFleetInput>) {
  const base = input(overrides);
  const board = buildBoard({ ...base, summaries: {}, agentNames: new Map() });
  return board.lanes[lane][0];
}

describe('backgroundFleet', () => {
  it('counts nothing on a quiet board, and every agent', () => {
    expect(backgroundFleet(input())).toEqual({ total: 3, running: 0, waiting: 0, failed: 0, things: { failed: [], working: [] }, aside: { tasks: [], proposals: [], sessions: [] } });
  });

  it('counts a failing cron, a review, an approval and an ask_user question', () => {
    const counts = backgroundFleet(input({ crons: [failingCron], tasks: [review()], approvals: [approval], prompts: [prompt()] }));
    expect(counts.failed).toBe(1);
    expect(counts.waiting).toBe(3);
    // What the number counts goes along, for the list that a press on it opens
    expect(counts.things.failed).toMatchObject([{ cronId: failingCron.id, open: { type: 'cron', id: failingCron.id } }]);
  });

  it('leaves out a failure marked seen', () => {
    const item = keyIn('failing', { crons: [failingCron] });
    expect(backgroundFleet(input({ crons: [failingCron], seen: new Set([item.key]) })).failed).toBe(0);
  });

  it('leaves out a review parked with Later and one that was dismissed', () => {
    const item = keyIn('waiting', { tasks: [review()] });
    const parked: LaterEntry = { key: item.key, wake: 'time', until: NOW + 60 * MIN, parkedAt: NOW - MIN };
    // The other counts are told what it was, so that they leave it out too
    expect(backgroundFleet(input({ tasks: [review()], later: new Map([[parked.key, parked]]) }))).toMatchObject({ waiting: 0, aside: { tasks: [item.sourceId] } });
    const dismissed: LaterEntry = { ...dismissRequest(item), parkedAt: NOW - MIN };
    expect(backgroundFleet(input({ tasks: [review()], later: new Map([[dismissed.key, dismissed]]) })).waiting).toBe(0);
  });

  it('counts a parked review again once its time has come', () => {
    const item = keyIn('waiting', { tasks: [review()] });
    const parked: LaterEntry = { key: item.key, wake: 'time', until: NOW - MIN, parkedAt: NOW - 90 * MIN };
    expect(backgroundFleet(input({ tasks: [review()], later: new Map([[parked.key, parked]]) })).waiting).toBe(1);
  });

  it('leaves out a question that ran out, was answered, or is parked', () => {
    expect(backgroundFleet(input({ prompts: [prompt({ expiresAtMs: NOW - 1 })] })).waiting).toBe(0);
    const flagged = { ...KIM, agentStatus: { note: 'Choose the rollout', attention: 'hand' as const } };
    expect(backgroundFleet(input({ sessions: [flagged, TAYLOR], prompts: [prompt({ sessionKey: 'agent:taylor:main', requesterSessionKey: KIM.key })] })).waiting).toBe(2);
    expect(backgroundFleet(input({ prompts: [prompt({ status: 'answered' as QuestionPrompt['status'] })] })).waiting).toBe(0);
    const key = questionNavKey('q1');
    const parked: LaterEntry = { key, wake: 'time', until: NOW + 60 * MIN, parkedAt: NOW - MIN };
    expect(backgroundFleet(input({ prompts: [prompt()], later: new Map([[key, parked]]) })).waiting).toBe(0);
  });

  it('counts a chat question the Desk had read, while its chat has not moved', () => {
    const sessions = [KIM, TAYLOR, GIZMO];
    expect(backgroundFleet(input({ sessions, carried: carriedFrom(sessions) })).waiting).toBe(1);
  });

  it('drops the carried question once its chat moves: the operator answered, or the agent wrote again', () => {
    const carried = carriedFrom([KIM, TAYLOR, GIZMO]);
    const moved = [KIM, { ...TAYLOR, updatedAt: NOW - MIN }, GIZMO];
    expect(backgroundFleet(input({ sessions: moved, carried })).waiting).toBe(0);
  });

  it('counts one thing once when a chat question and an ask_user question come from the same chat', () => {
    const sessions = [KIM, TAYLOR, GIZMO];
    const counts = backgroundFleet(input({
      sessions,
      carried: carriedFrom(sessions),
      prompts: [prompt({ agentId: 'taylor', sessionKey: 'agent:taylor:main' })],
    }));
    expect(counts.waiting).toBe(1);
  });

  it('counts what is running, and not an agent that waits on a question', () => {
    const run: Session = { key: 'agent:main:subagent:a', spawnedBy: 'agent:main:main', status: 'running', updatedAt: NOW - MIN };
    expect(backgroundFleet(input({ sessions: [KIM, TAYLOR, GIZMO, run] })).running).toBe(1);
    const asking: Session = { ...GIZMO, status: 'running' };
    const counts = backgroundFleet(input({ sessions: [KIM, TAYLOR, asking], prompts: [prompt()] }));
    expect(counts.running).toBe(0);
    expect(counts.waiting).toBe(1);
  });
});
