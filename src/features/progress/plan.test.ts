import { describe, expect, it } from 'vitest';
import { continuesPlan, sharesMostSteps, toPlan } from './plan';

/** '+' marks a finished step. */
const plan = (text: string) => text.split(' ').map(step => ({ text: step.replace('+', ''), done: step.startsWith('+') }));

describe('plan comparison', () => {
  it('remembers short, plain step text and whether each step is done', () => {
    expect(toPlan([
      { step: '  Run\n the  Tests ', status: 'completed' }, { step: 'x'.repeat(500), status: 'in_progress' },
    ])).toEqual([{ text: 'run the tests', done: true }, { text: 'x'.repeat(80), done: false }]);
  });

  it.each([
    ['a b c', 'a b c', true],
    ['a b c', 'a b d e', true],
    ['a b c', 'c', true],
    ['a b c', 'c d e', false],
    ['a b c', 'd e', false],
  ])('within a run, %s to %s is the same work: %s', (before, after, same) => {
    expect(sharesMostSteps(plan(before), plan(after))).toBe(same);
  });

  it.each([
    ['+a b c', '+a +b c', true],
    ['+a b c', '+a +b +c d', true],
    ['+a b c', 'b c', true],
    ['+a b c', '+a b d', false],
    ['+a b c', 'a b c', false],
    ['+a +b', '+a b', false],
    ['+a a b', 'a b', true],
  ])('in a later run, %s to %s goes on: %s', (before, after, same) => {
    expect(continuesPlan(plan(before), plan(after))).toBe(same);
  });
});
