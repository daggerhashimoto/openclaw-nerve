import { describe, expect, it } from 'vitest';
import { makeTask } from '../testTasks';
import { emptyLane, foldedWords, headlineOf, stackOrder, waitsFor } from './laneWords';

const none = { review: 0, answer: 0, approve: 0, proposals: 0 };
const board = { tasks: 5, working: 0, workLane: 'In progress', canStart: true };

describe('the headline', () => {
  it('says what needs you', () => {
    expect(headlineOf({ ...none, review: 1, answer: 1 }, board)).toEqual({ title: 'One to review, one to answer', note: 'Move a card to In progress and its agent starts.' });
    expect(headlineOf({ review: 2, answer: 0, approve: 1, proposals: 1 }, board).title).toBe('Two to review, one to approve, one proposal');
  });

  it('counts proposals, also when nothing else is on the board', () => {
    expect(headlineOf({ ...none, proposals: 2 }, { ...board, tasks: 0 })).toEqual({ title: 'Two proposals', note: 'Nothing changes on the board before you approve it.' });
  });

  it('says how much is in progress when nothing needs you', () => {
    expect(headlineOf(none, { ...board, working: 3 })).toEqual({ title: 'Three tasks are in progress', note: 'Nothing needs you right now.' });
    expect(headlineOf(none, { ...board, working: 1 }).title).toBe('One task is in progress');
    expect(headlineOf(none, board).title).toBe('Nothing needs you');
  });

  it('promises no agent where the gateway starts none, and names the lane as it is called', () => {
    expect(headlineOf(none, { ...board, workLane: 'Doing' }).note).toBe('Move a card to Doing and its agent starts.');
    expect(headlineOf(none, { ...board, canStart: false }).note).toBe('This gateway cannot start agents from here.');
  });

  it('starts with the first task on an empty board', () => {
    expect(headlineOf(none, { ...board, tasks: 0 })).toEqual({ title: 'Nothing on the board yet', note: 'Add a task, or ask an agent to put one here.' });
  });
});

describe('the lanes of the panel', () => {
  it('stand with what needs you on top, own ones before what is folded', () => {
    expect(stackOrder(['backlog', 'todo', 'blocked', 'in-progress', 'review', 'qa', 'done'])).toEqual(['review', 'in-progress', 'todo', 'blocked', 'qa', 'backlog', 'done']);
    expect(stackOrder(['todo', 'done'])).toEqual(['todo', 'done']);
  });

  it('say what an empty one is for, or that nothing is there', () => {
    expect(emptyLane('in-progress')).toBe('Nobody is working. Drop a card here to start its agent.');
    expect(emptyLane('in-progress', { canStart: false })).toBe('Nobody is working.');
    expect(emptyLane('review', { bare: true })).toBe('Finished work waits here for your OK.');
    expect(emptyLane('qa')).toBe('Nothing here.');
  });

  it('name two tasks of a folded one, and how many more it has', () => {
    const tasks = ['One', 'Two', 'Three', 'Four'].map((title) => makeTask({ title }));
    expect(foldedWords(tasks.slice(0, 1))).toBe('One');
    expect(foldedWords(tasks.slice(0, 2))).toBe('One, Two');
    expect(foldedWords(tasks.slice(0, 3))).toBe('One, Two and one more');
    expect(foldedWords(tasks)).toBe('One, Two and two more');
  });
});

describe('what a card waits for', () => {
  const board = new Map([
    ['open', makeTask({ id: 'open', title: 'Limit signups' })],
    ['other', makeTask({ id: 'other', title: 'Write docs' })],
    ['done', makeTask({ id: 'done', status: 'done' })],
  ]);
  const words = (prerequisiteIds: string[], unresolvedPrerequisiteCount?: number) => waitsFor(makeTask({ prerequisiteIds, unresolvedPrerequisiteCount }), (id) => board.get(id));

  it('is the one task that is still open, by its title, or how many are', () => {
    expect(words(['open', 'done'])).toBe('Limit signups');
    expect(words(['open', 'other'])).toBe('2 others');
    expect(words(['done'])).toBeUndefined();
    expect(words([])).toBeUndefined();
  });

  it('still counts a task that is not in this list', () => {
    expect(words(['elsewhere'], 1)).toBe('1 other');
  });
});
