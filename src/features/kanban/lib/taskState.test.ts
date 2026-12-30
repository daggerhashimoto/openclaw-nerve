import { describe, expect, it } from 'vitest';
import { makeTask, running } from '../testTasks';
import { doneWhen, dueWords, firstSentence, lightOf, openingOf, plainWords, reasonOf, taskAgentId, taskState, waitsNote, workedBefore } from './taskState';
import { addedWords, standingOf } from './taskWords';

const NOW = new Date(2026, 10, 23, 10, 26).getTime();
const at = (day: number, hour = 9, minute = 42) => new Date(2026, 10, day, hour, minute).getTime();
const ended = (status: 'done' | 'error' | 'aborted', more = {}) => ({ ...running, status, ...more });

describe('where a task stands', () => {
  it.each([
    ['nobody is on it', makeTask(), 'waiting', 'off'],
    ['its agent works', makeTask({ status: 'in-progress', run: running }), 'working', 'live'],
    ['it was dropped on In progress a moment ago', makeTask({ status: 'in-progress', pending: 'starts' }), 'working', 'live'],
    ['its result is there', makeTask({ status: 'review', run: ended('done') }), 'review', 'operator'],
    ['somebody put it into Review by hand', makeTask({ status: 'review', run: ended('error') }), 'review', 'operator'],
    ['its run was stopped', makeTask({ run: ended('aborted') }), 'stopped', 'off'],
    ['its run broke', makeTask({ run: ended('error', { error: 'No answer' }) }), 'failed', 'error'],
    ['its result could not be read', makeTask({ run: ended('error', { resultUnavailable: true }) }), 'missing', 'error'],
    ['it is done', makeTask({ status: 'done', run: ended('done') }), 'done', 'off'],
    ['it is done although its last run broke', makeTask({ status: 'done', run: ended('error') }), 'done', 'off'],
    ['it was called off', makeTask({ status: 'cancelled' }), 'done', 'off'],
  ])('%s', (_name, task, state, light) => {
    expect(taskState(task)).toBe(state);
    expect(lightOf(taskState(task))).toBe(light);
  });

  it('asks only while its run goes on', () => {
    expect(taskState(makeTask({ status: 'in-progress', run: running }), true)).toBe('asks');
    expect(taskState(makeTask({ run: ended('aborted') }), true)).toBe('stopped');
  });

  it('gives the reason of a failure and of a stop that nobody confirmed', () => {
    expect(reasonOf(makeTask({ run: ended('error', { error: 'No answer' }) }))).toBe('No answer');
    expect(reasonOf(makeTask({ run: ended('aborted', { error: 'It may still be working.' }) }))).toBe('It may still be working.');
    expect(reasonOf(makeTask({ run: ended('aborted') }))).toBeNull();
    expect(reasonOf(makeTask({ status: 'done', run: ended('error', { error: 'No answer' }) }))).toBeNull();
  });

  it('shows how to check an unconfirmed launch without treating it as failed', () => {
    const task = makeTask({ status: 'in-progress', run: { ...running, launchUnconfirmed: true } });
    expect(taskState(task)).toBe('working');
    expect(reasonOf(task)).toContain('Check the linked session');
  });
});

describe('the agent behind a task', () => {
  it('is the one it is assigned to, else the one whose run it was', () => {
    expect(taskAgentId(makeTask({ assignee: 'agent:ada' }))).toBe('ada');
    expect(taskAgentId(makeTask({ assignee: 'agent:ada:main' as 'agent:ada' }))).toBe('ada');
    expect(taskAgentId(makeTask({ run: { ...running, parentSessionKey: 'agent:bo:main' } }))).toBe('bo');
    expect(taskAgentId(makeTask({ assignee: 'operator', run: running }))).toBeNull();
    expect(taskAgentId(makeTask())).toBeNull();
  });

  it('has worked on it before when there is a run, a result or a note', () => {
    expect(workedBefore(makeTask())).toBe(false);
    expect(workedBefore(makeTask({ run: ended('done') }))).toBe(true);
    expect(workedBefore(makeTask({ resultAt: 5 }))).toBe(true);
    expect(workedBefore(makeTask({ feedback: [{ at: 1, by: 'operator', note: 'Again.' }] }))).toBe(true);
  });

  it('has not worked on it before when only triage left a note', () => {
    const triaged = { at: 1, by: 'agent:nerve-triage' as const, note: 'Nerve triage: auto-assigned via rule /invoice/.' };
    expect(workedBefore(makeTask({ feedback: [triaged] }))).toBe(false);
    expect(workedBefore(makeTask({ feedback: [triaged, { at: 2, by: 'operator', note: 'Again.' }] }))).toBe(true);
  });
});

describe('the words at the foot of a card', () => {
  it('say when it was done', () => {
    expect(doneWhen({ completedAt: at(23) }, NOW)).toBe('today 09:42');
    expect(doneWhen({ completedAt: at(22, 17, 5) }, NOW)).toBe('yesterday 17:05');
    expect(doneWhen({ completedAt: at(20) }, NOW)).toBe('20 November');
    expect(doneWhen({ completedAt: at(20) }, NOW, true)).toBe('20 Nov');
    expect(doneWhen({}, NOW)).toBe('');
  });

  it('say what it waits for, as long as nobody works on it', () => {
    expect(waitsNote(makeTask({ unresolvedPrerequisiteCount: 1 }))).toBe('waits for 1');
    expect(waitsNote(makeTask({ unresolvedPrerequisiteCount: 0 }))).toBe('');
    expect(waitsNote(makeTask({ unresolvedPrerequisiteCount: 2, run: running }))).toBe('');
  });

  it('say when it is due, and give a day until it is over', () => {
    expect(dueWords({ dueAt: at(27) }, NOW)).toEqual({ text: '27 Nov', past: false });
    expect(dueWords({ dueAt: at(23, 10, 0) }, NOW)).toEqual({ text: '23 Nov', past: true });
    expect(dueWords({ dueAt: at(23, 0, 0) }, NOW)).toEqual({ text: '23 Nov', past: false });
    expect(dueWords({ dueAt: at(22, 0, 0) }, NOW)?.past).toBe(true);
    expect(dueWords({}, NOW)).toBeNull();
  });
});

describe('text of a task on a card', () => {
  it('loses the marks of Markdown and keeps the words', () => {
    expect(plainWords('## Goal\n\n- Use **fake** timers\n- [x] See [the docs](https://example.test) and `retry.ts`')).toBe('Goal Use fake timers See the docs and retry.ts');
    expect(plainWords('2 * 3 is `6`, snake_case stays')).toBe('2 * 3 is 6, snake_case stays');
    expect(plainWords(undefined)).toBe('');
  });

  it('is the first sentence of a result', () => {
    expect(firstSentence('Switched to v1.2 of it. Twenty runs pass.')).toBe('Switched to v1.2 of it');
    expect(firstSentence('Does it work? Yes.')).toBe('Does it work?');
    expect(firstSentence('No end here')).toBe('No end here');
  });

  it('opens a result with its words, never with its code', () => {
    expect(openingOf('Twenty runs pass.\n\n```diff\n- old\n+ new\n```\nDone.').trim()).toBe('Twenty runs pass.');
    expect(openingOf('```\ncode\n```').trim()).toBe('code');
    expect(openingOf('x'.repeat(5000))).toHaveLength(1000);
    expect(openingOf('')).toBe('');
  });
});

describe('the sentence under a title', () => {
  const ada = { kind: 'agent' as const, id: 'ada', name: 'Ada', letters: 'A' };
  const sentence = (task: ReturnType<typeof makeTask>, person: Parameters<typeof standingOf>[2] = ada, asks = false) => standingOf(task, taskState(task, asks), person, NOW);

  it('says where the task stands', () => {
    expect(sentence(makeTask({ status: 'in-progress', run: running }))).toEqual({ text: 'Ada is working on it.', tone: 'live' });
    expect(sentence(makeTask({ status: 'in-progress', run: running }), ada, true)).toEqual({ text: 'Ada asks you something.', tone: 'operator' });
    expect(sentence(makeTask({ status: 'review' }))).toEqual({ text: 'Ada is waiting for your review.', tone: 'operator' });
    expect(sentence(makeTask({ run: ended('error') }))).toEqual({ text: 'Ada did not finish it.', tone: 'failed' });
    expect(sentence(makeTask({ run: ended('aborted') }))).toEqual({ text: 'Ada was stopped.' });
    expect(sentence(makeTask({ status: 'done', completedAt: at(20) }))).toEqual({ text: 'Done 20 November, by Ada.' });
    expect(sentence(makeTask({ status: 'done' }), { kind: 'you', name: 'You' })).toEqual({ text: 'Done.' });
    expect(sentence(makeTask())).toEqual({ text: 'Nobody is on it yet.' });
    expect(sentence(makeTask(), { kind: 'you', name: 'You' })).toEqual({ text: 'This one is yours.' });
    expect(sentence(makeTask(), { kind: 'nobody', name: 'Unassigned' })).toEqual({ text: 'Nobody has it yet.' });
  });

  it('and who added it', () => {
    const name = (id: string) => ({ ada: 'Ada' })[id] ?? id;
    expect(addedWords({ createdAt: at(23, 8), createdBy: 'operator' }, NOW, name)).toBe('Today, by you');
    expect(addedWords({ createdAt: at(20), createdBy: 'agent:ada' }, NOW, name)).toBe('20 November, by Ada');
  });
});
