import { describe, expect, it } from 'vitest';
import type { Session } from '@/types';
import type { AttentionItem } from '../types';
import { buildWorkingSlots } from './buildWorkingSlots';

const NOW = 1_700_000_000_000;

function makeItem(overrides: Partial<AttentionItem> & Pick<AttentionItem, 'key' | 'kind' | 'title'>): AttentionItem {
  return {
    source: 'tasks',
    sourceId: overrides.key,
    section: overrides.kind === 'gone-quiet' ? 'blocked' : 'progress',
    updatedAt: NOW - 120_000,
    priority: 'normal',
    freshness: 'live',
    open: { type: 'task', id: overrides.key },
    detail: {},
    ...overrides,
  };
}

describe('buildWorkingSlots', () => {
  it.each([
    { usage: {}, streamed: 0, percent: null },
    { usage: {}, streamed: 500, percent: null },
    { usage: { totalTokens: 0 }, streamed: 0, percent: 0 },
    { usage: { totalTokens: 1 }, streamed: 0, percent: 1 },
    { usage: { totalTokens: 2_000 }, streamed: 500, percent: 25 },
  ])('reports $percent% context with $usage and $streamed streamed tokens', ({ usage, streamed, percent }) => {
    const key = 'agent:linus:main';
    const board = buildWorkingSlots({
      brief: { progress: [], blocked: [], seen: { blocked: [], finished: [] } },
      sessions: [{ key, contextTokens: 10_000, ...usage }],
      agentStatus: {},
      busyState: { [key]: true },
      streamedTokens: { [key]: streamed },
      agentNames: new Map(),
    });
    expect(board.groups[0].contextPct).toBe(percent);
  });

  it.each([true, false])('uses explicit lineage rather than the absence of a channel (main listed: %s)', (listed) => {
    const main = 'agent:linus:main';
    const runs = [
      { key: 'agent:linus:issue:123', label: 'Independent' },
      { key: 'agent:linus:issue:456', channel: 'discord', parentId: main, label: 'Child' },
      { key: 'agent:linus:issue:789', spawnedBy: main, label: 'Spawned' },
      { key: 'agent:linus:issue:555', parentSessionKey: main, label: 'Nested' },
      { key: 'agent:linus:discord:sub:thread', channel: 'discord', label: 'Discussion' },
    ];
    const progress = runs.map(({ key, label }) => makeItem({
      key, source: 'sessions', kind: 'session-running', title: label, ownerId: 'linus', detail: { sessionKey: key },
    }));
    const board = buildWorkingSlots({
      brief: { progress, blocked: [], seen: { blocked: [], finished: [] } },
      sessions: listed ? [{ key: main }, ...runs] : runs,
      agentStatus: {}, busyState: {}, agentNames: new Map(),
    });
    expect(Object.fromEntries(board.groups[0].slots.map(({ title, kind }) => [title, kind]))).toEqual({
      Independent: 'chat', Child: 'subagent', Spawned: 'subagent', Nested: 'subagent', Discussion: 'chat',
    });
  });

  it('shows no age for a cron run whose start is not known, and the age it has otherwise', () => {
    const cronItem = (detail: AttentionItem['detail']) => makeItem({
      key: 'sessions:agent:linus:cron:job-1:session-running',
      source: 'sessions',
      kind: 'session-running',
      title: 'nerve-pr-review-fix',
      ownerId: 'linus',
      open: { type: 'session', key: 'agent:linus:cron:job-1' },
      detail,
    });
    const slotsOf = (item: AttentionItem) => buildWorkingSlots({
      brief: { progress: [item], blocked: [], seen: { blocked: [], finished: [] } },
      sessions: [{ key: 'agent:linus:main' }, { key: 'agent:linus:cron:job-1', status: 'running' }],
      agentStatus: {},
      busyState: {},
      agentNames: new Map([['linus', 'Linus']]),
    }).groups[0].slots;
    const unknown = slotsOf(cronItem({ sessionKey: 'agent:linus:cron:job-1', startUnknown: true }));
    expect(unknown[0]).toMatchObject({ kind: 'cron', title: 'nerve-pr-review-fix' });
    expect(unknown[0].since).toBeUndefined();
    expect(slotsOf(cronItem({ sessionKey: 'agent:linus:cron:job-1' }))[0].since).toBe(NOW - 120_000);
  });

  it('shows no age for a cron run of unknown start whose agent has no chat listed', () => {
    const board = buildWorkingSlots({
      brief: {
        progress: [makeItem({
          key: 'sessions:agent:ghost:cron:job-9:session-running',
          source: 'sessions',
          kind: 'session-running',
          title: 'nightly-report',
          ownerId: 'ghost',
          open: { type: 'session', key: 'agent:ghost:cron:job-9' },
          detail: { sessionKey: 'agent:ghost:cron:job-9', startUnknown: true },
        })],
        blocked: [],
        seen: { blocked: [], finished: [] },
      },
      sessions: [{ key: 'agent:ghost:cron:job-9', status: 'running' }],
      agentStatus: {},
      busyState: {},
      agentNames: new Map(),
    });
    expect(board.groups[0].slots[0].title).toBe('nightly-report');
    expect(board.groups[0].slots[0].since).toBeUndefined();
  });

  it('times a main chat by the start of its run, and never by the run before it', () => {
    const since = (row: Partial<Session>, live: boolean) => buildWorkingSlots({
      brief: { progress: [], blocked: [], seen: { blocked: [], finished: [] } },
      sessions: [{ key: 'agent:linus:main', status: 'running', hasActiveRun: true, ...row }],
      agentStatus: live ? { 'agent:linus:main': { status: 'THINKING', toolName: 'exec', since: NOW - 5_000 } } : {},
      busyState: {},
      agentNames: new Map([['linus', 'Linus']]),
    }).groups[0].slots[0].since;

    expect(since({ startedAt: NOW - 3_600_000 }, true)).toBe(NOW - 3_600_000);
    // The row still holds the last run, start and end: the live step is all there is, or nothing.
    const before = { startedAt: NOW - 3 * 3_600_000, endedAt: NOW - 2 * 3_600_000 };
    expect(since(before, true)).toBe(NOW - 5_000);
    expect(since(before, false)).toBeUndefined();
  });

  it('lists every concurrent task, subagent, and chat slot per agent without collapsing behind +N more', () => {
    const gizmoTask = makeItem({
      key: 'tasks:t1:task-running:1',
      kind: 'task-running',
      title: 'Harvest widening',
      ownerId: 'gizmo',
      detail: { sessionKey: 'agent:gizmo:sub:harvest' },
    });
    const gizmoSub1 = makeItem({
      key: 'sessions:agent:gizmo:sub:s1:session-running',
      source: 'sessions',
      kind: 'session-running',
      title: 'Judge r1 clips 01-25',
      ownerId: 'gizmo',
      open: { type: 'session', key: 'agent:gizmo:sub:s1' },
      detail: { sessionKey: 'agent:gizmo:sub:s1' },
    });
    const gizmoSub2 = makeItem({
      key: 'sessions:agent:gizmo:sub:s2:session-running',
      source: 'sessions',
      kind: 'session-running',
      title: 'Judge r1 clips 26-50',
      ownerId: 'gizmo',
      open: { type: 'session', key: 'agent:gizmo:sub:s2' },
      detail: { sessionKey: 'agent:gizmo:sub:s2' },
    });

    const board = buildWorkingSlots({
      brief: {
        progress: [gizmoTask, gizmoSub1, gizmoSub2],
        blocked: [],
        seen: { blocked: [], finished: [] },
      },
      sessions: [
        { key: 'agent:jen:main', identityName: 'Jen', totalTokens: 20_000, contextTokens: 200_000 },
        { key: 'agent:gizmo:main', identityName: 'Gizmo', totalTokens: 96_000, contextTokens: 200_000 },
        { key: 'agent:gizmo:sub:s1', spawnedBy: 'agent:gizmo:main' },
        { key: 'agent:gizmo:sub:s2', spawnedBy: 'agent:gizmo:main' },
      ],
      agentStatus: {},
      busyState: {},
      agentNames: new Map([
        ['jen', 'Jen'],
        ['gizmo', 'Gizmo'],
      ]),
    });

    expect(board.slotCount).toBe(3);
    expect(board.agentCount).toBe(1);
    expect(board.groups).toHaveLength(1);
    expect(board.groups[0].name).toBe('Gizmo');
    expect(board.groups[0].contextPct).toBe(48);
    expect(board.groups[0].slots.map((s) => s.title)).toEqual([
      'Harvest widening',
      'Judge r1 clips 01-25',
      'Judge r1 clips 26-50',
    ]);
    expect(board.groups[0].slots[0].stopItem).toBe(gizmoTask);
    expect(board.idle.map((i) => i.name)).toEqual(['Jen']);
  });

  it('surfaces gone-quiet task runs first as stalled warm slots and includes main-session live work', () => {
    const stalled = makeItem({
      key: 'tasks:t2:gone-quiet:1',
      kind: 'gone-quiet',
      title: 'Stalled migration',
      ownerId: 'linus',
      detail: { quietSince: NOW - 4 * 3_600_000 },
    });

    const board = buildWorkingSlots({
      brief: {
        progress: [],
        blocked: [stalled],
        seen: { blocked: [], finished: [] },
      },
      sessions: [
        { key: 'agent:jen:main', identityName: 'Jen' },
        { key: 'agent:linus:main', identityName: 'Linus' },
      ],
      agentStatus: {
        'agent:jen:main': { status: 'STREAMING', since: NOW - 30_000 },
      },
      busyState: { 'agent:jen:main': true },
      agentNames: new Map([
        ['jen', 'Jen'],
        ['linus', 'Linus'],
      ]),
    });

    expect(board.slotCount).toBe(2);
    // Group with a quiet/stalled slot ranks ahead of healthy active groups
    expect(board.groups.map((g) => g.name)).toEqual(['Linus', 'Jen']);
    expect(board.groups[0].slots[0].state).toBe('quiet');
    expect(board.groups[1].slots[0].title).toBe('Main chat');
  });

  it('an agent waiting on its own question is neither working nor free', () => {
    const subRun = makeItem({
      key: 'sessions:agent:gizmo:sub:s1:session-running',
      source: 'sessions',
      kind: 'session-running',
      title: 'Judge r1 clips',
      ownerId: 'gizmo',
      open: { type: 'session', key: 'agent:gizmo:sub:s1' },
      detail: { sessionKey: 'agent:gizmo:sub:s1' },
    });
    const input = {
      brief: { progress: [subRun], blocked: [], seen: { blocked: [], finished: [] } },
      sessions: [
        { key: 'agent:linus:main', identityName: 'Linus' },
        { key: 'agent:gizmo:main', identityName: 'Gizmo' },
        { key: 'agent:gizmo:sub:s1', spawnedBy: 'agent:gizmo:main' },
        { key: 'agent:jen:main', identityName: 'Jen' },
      ],
      // Linus's run stays open while it waits on the operator's answer.
      agentStatus: { 'agent:linus:main': { status: 'THINKING' as const, since: NOW - 30_000, toolName: 'ask_user' } },
      busyState: { 'agent:linus:main': true },
      agentNames: new Map([['linus', 'Linus'], ['gizmo', 'Gizmo'], ['jen', 'Jen']]),
    };
    expect(buildWorkingSlots(input).slotCount).toBe(2);

    const board = buildWorkingSlots({ ...input, awaiting: new Set(['agent:linus:main', 'agent:gizmo:sub:s1']) });
    expect(board.slotCount).toBe(0);
    expect(board.groups).toEqual([]);
    // Waiting is not free: only Jen is offered work.
    expect(board.idle.map((agent) => agent.name)).toEqual(['Jen']);
    expect(board.waiting).toBe(2);
  });

  it('does not emit a duplicate Main chat slot when a task already runs in the agent main session', () => {
    const rootKey = 'agent:linus:main';
    const taskItem = {
      key: 'tasks:t1:task-running:1',
      source: 'tasks' as const,
      sourceId: 't1',
      kind: 'task-running' as const,
      section: 'progress' as const,
      title: 'Run release suite',
      ownerId: 'linus',
      updatedAt: NOW - 60_000,
      priority: 'normal' as const,
      freshness: 'live' as const,
      open: { type: 'task' as const, id: 't1' },
      detail: { sessionKey: rootKey },
    };
    const board = buildWorkingSlots({
      brief: { progress: [taskItem], blocked: [], seen: { blocked: [], finished: [] } },
      sessions: [{ key: rootKey, identityName: 'Linus', hasActiveRun: true }],
      agentStatus: { [rootKey]: { status: 'THINKING' as const, since: NOW - 60_000 } },
      busyState: { [rootKey]: true },
      agentNames: new Map([['linus', 'Linus']]),
    });

    expect(board.slotCount).toBe(1);
    expect(board.groups[0]?.slots.map((s) => s.key)).toEqual(['tasks:t1:task-running:1']);
  });
});
