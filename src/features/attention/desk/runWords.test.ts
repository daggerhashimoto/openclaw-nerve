import { describe, expect, it } from 'vitest';
import type { AgentSlotGroup, WorkingSlot, WorkingSlotsBoard } from '../slots/buildWorkingSlots';
import { contextWords, doingWords, placeInPlan, runsOf, stepsOfPlan, whoWords } from './runWords';

const slot = (key: string, over: Partial<WorkingSlot> = {}): WorkingSlot => ({ key, kind: 'task', state: 'live', title: key, open: null, rank: 1, ...over });
const group = (name: string, slots: WorkingSlot[], contextPct: number | null = null): AgentSlotGroup => ({ key: name, name, agentId: name, roomOpen: null, contextPct, slots });
const board = (...groups: AgentSlotGroup[]): WorkingSlotsBoard => ({ slotCount: groups.length, agentCount: groups.length, groups, idle: [], waiting: 0 });

describe('the order of the runs', () => {
  it('has quiet ones first, then what works longest, and those of one agent together', () => {
    const runs = runsOf(board(
      group('Atlas', [slot('new', { since: 300 })]),
      group('Forge', [slot('long', { since: 100 }), slot('second', { since: 400 })]),
      group('Scout', [slot('quiet', { state: 'quiet', since: 350 })]),
      group('Echo', [slot('unknown')]),
    ));
    expect(runs.map(({ key }) => key)).toEqual(['quiet', 'long', 'second', 'new', 'unknown']);
  });
});

describe('what is said of a run', () => {
  it('is whose it is and of what kind, and how full the main chat is once that matters', () => {
    const run = (kind: WorkingSlot['kind'], pct: number | null) => {
      const one = group('Forge', [slot('a', { kind, title: 'Release review' })], pct);
      return whoWords({ key: 'a', slot: one.slots[0], group: one });
    };
    expect(run('task', 62)).toBe('Forge, task');
    expect(run('chat', null)).toBe('Release review');
    expect(run('chat', 92)).toBe('Release review · main chat 92% full');
    expect(run('subagent', 91)).toBe('Forge, subagent · main chat 91% full');
  });

  it('has the same number at hand before that, and never twice', () => {
    const run = (pct: number | null) => {
      const one = group('Forge', [slot('a')], pct);
      return contextWords({ key: 'a', slot: one.slots[0], group: one });
    };
    expect(run(62)).toBe('Main chat 62% full');
    expect(run(91)).toBeUndefined();
    expect(run(null)).toBeUndefined();
  });

  it('is what it does now: the call itself, the tool, or that it thinks or writes', () => {
    expect(doingWords(undefined)).toBeUndefined();
    expect(doingWords({ status: 'THINKING', toolName: 'exec', toolDescription: 'Waiting', toolCall: 'exec: npm test', since: 1 })).toBe('npm test');
    expect(doingWords({ status: 'THINKING', since: 1 })).toBe('thinking');
    expect(doingWords({ status: 'STREAMING', since: 1 })).toBe('writing');
  });
});

describe('the plan of a run', () => {
  const card = (statuses: ('completed' | 'in_progress' | 'pending')[]) => ({ steps: statuses.map((status, i) => ({ step: `Step ${i + 1}`, status })) }) as never;

  it('does not go on pulsing when the run went quiet', () => {
    expect(stepsOfPlan(card(['completed', 'in_progress', 'pending']), false).map(({ state }) => state)).toEqual(['done', 'now', 'next']);
    expect(stepsOfPlan(card(['completed', 'in_progress']), true).map(({ state }) => state)).toEqual(['done', 'stopped']);
  });

  it('has a place in words, for where it is only a line', () => {
    expect(placeInPlan(stepsOfPlan(card(['completed', 'in_progress', 'pending']), false))).toBe('Step 2 of 3, Step 2');
    expect(placeInPlan(stepsOfPlan(card(['completed', 'completed']), false))).toBe('All 2 steps done');
  });
});
