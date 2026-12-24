import { describe, expect, it } from 'vitest';
import type { ProgressStep } from '@/features/progress/cardModel';
import type { ChatMsg } from '../types';
import { toolCallText } from '../operations/loadHistory';
import { measureInWords, placeOnPlan } from './planSteps';
import { stepsOf } from './steps';

const plan = (...done: ProgressStep['status'][]): ProgressStep[] => ['Read it', 'Change it', 'Test it'].map((step, i) => ({ step, status: done[i] ?? 'pending' }));
let id = 0;
const call = (name: string, args: Record<string, unknown>, at: number): ChatMsg => {
  id += 1;
  return { msgId: `h-${id}`, role: 'tool', rawText: toolCallText(name, args), html: name, timestamp: new Date(at) };
};
const update = (at: number, ...states: ProgressStep['status'][]) => call('progress_card', { plan: plan(...states) }, at);
const paths = (work: { rawText: string }[]) => work.map(({ rawText }) => /"path": "([^"]+)"/.exec(rawText)?.[1]);

describe('placeOnPlan', () => {
  it('reads times and the work of each step from the agent’s own updates', () => {
    const work = stepsOf([
      call('read', { path: 'before' }, 500),
      update(1000, 'in_progress'), call('read', { path: 'a' }, 2000),
      update(13_000, 'completed', 'in_progress'), call('edit', { path: 'b' }, 14_000), call('edit', { path: 'c' }, 15_000),
      update(60_000, 'completed', 'completed', 'in_progress'),
    ]);
    const { steps, before } = placeOnPlan(plan('completed', 'completed', 'in_progress'), work, []);
    expect(steps.map(({ startedAt, endedAt }) => [startedAt, endedAt])).toEqual([[1000, 13_000], [13_000, 60_000], [60_000, undefined]]);
    expect(steps.map((step) => paths(step.work))).toEqual([['a'], ['b', 'c'], []]);
    expect(paths(before)).toEqual(['before']);
  });

  it('says no times and names no step for work it saw nothing of', () => {
    const work = stepsOf([call('read', { path: 'a' }, 2000)]);
    const { steps, before } = placeOnPlan(plan('completed', 'in_progress'), work, [{ at: 5000, steps: plan('completed', 'in_progress'), underWay: true }]);
    expect(steps.every((step) => step.startedAt === undefined && step.endedAt === undefined && step.work.length === 0)).toBe(true);
    expect(before).toHaveLength(1);
  });

  it('goes by the versions it watched arrive when the calls say nothing', () => {
    const work = stepsOf([call('read', { path: 'a' }, 6000), call('edit', { path: 'b' }, 9000)]);
    const { steps } = placeOnPlan(plan('completed', 'in_progress'), work, [
      { at: 5000, steps: plan('in_progress'), underWay: true }, { at: 8000, steps: plan('completed', 'in_progress') },
    ]);
    expect(steps.map((step) => paths(step.work))).toEqual([['a'], ['b'], []]);
    expect(steps[0].endedAt).toBeUndefined();
    expect(steps[1].startedAt).toBe(8000);
  });

  it('begins a step anew when the agent takes it back', () => {
    const work = stepsOf([update(1000, 'in_progress'), update(2000, 'pending', 'in_progress'), update(3000, 'in_progress')]);
    expect(placeOnPlan(plan('in_progress'), work, []).steps[0].startedAt).toBe(3000);
  });
});

describe('measureInWords', () => {
  it.each([
    [{ label: 'files', value: 340, max: 1200 }, '340 of 1,200 files'],
    [{ label: 'PRs reviewed · 12/30', value: 12, max: 30 }, 'PRs reviewed: 12 of 30'],
    [{ label: 'Progress', value: 3, max: 4 }, '3 of 4'],
  ])('says %o', (measure, words) => {
    expect(measureInWords(measure)).toBe(words);
  });
});
