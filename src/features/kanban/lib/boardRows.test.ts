import { describe, expect, it } from 'vitest';
import { makeTask } from '../testTasks';
import { anchorAt, applyTaskMove, laneOf, placeOf, withPending, type PendingMove } from './boardRows';

const board = () => [
  makeTask({ id: 'a', creationId: 'a', status: 'todo', columnOrder: 0 }),
  makeTask({ id: 'b', creationId: 'b', status: 'todo', columnOrder: 1 }),
  makeTask({ id: 'c', creationId: 'c', status: 'todo', columnOrder: 2 }),
  makeTask({ id: 'd', creationId: 'd', status: 'done', columnOrder: 0 }),
];
const ids = (rows: ReturnType<typeof board>, lane: string) => laneOf(rows, lane).map((task) => task.id).join('');

describe('moving a row', () => {
  it('within its lane and to another one, and numbers the lane again', () => {
    expect(ids(applyTaskMove(board(), 'a', 'todo', 2), 'todo')).toBe('bca');
    const moved = applyTaskMove(board(), 'b', 'done', 0);
    expect([ids(moved, 'todo'), ids(moved, 'done')]).toEqual(['ac', 'bd']);
    expect(laneOf(moved, 'done').map((task) => task.columnOrder)).toEqual([0, 1]);
  });

  it('keeps the place inside the lane, and an unknown card out of it', () => {
    expect(ids(applyTaskMove(board(), 'a', 'done', 99), 'done')).toBe('da');
    expect(ids(applyTaskMove(board(), 'x', 'done', 0), 'done')).toBe('d');
  });

  it('leaves rows that do not change the same objects, so their cards stay still', () => {
    const rows = board();
    const moved = applyTaskMove(rows, 'c', 'done', 1);
    expect(moved[0]).toBe(rows[0]);
    expect(moved[3]).toBe(rows[3]);
  });
});

describe('the neighbour sent while a filter hides cards', () => {
  it('is the card below the place, or the last one above it', () => {
    expect(anchorAt(board(), 'd', 'todo', 1)).toEqual({ id: 'b', side: 'before' });
    expect(anchorAt(board(), 'd', 'todo', 3)).toEqual({ id: 'c', side: 'after' });
    expect(anchorAt(board(), 'd', 'done', 0)).toBeUndefined();
  });

  it('belongs to the way back too', () => {
    const rows = board();
    expect(placeOf(rows, rows[1], false)).toEqual({ status: 'todo', index: 1 });
    expect(placeOf(rows, rows[1], true)).toEqual({ status: 'todo', index: 1, anchor: { id: 'c', side: 'before' } });
  });
});

describe('moves under way', () => {
  const move = (change: Partial<PendingMove> = {}): PendingMove => ({ key: 1, id: 'a', creationId: 'a', to: { status: 'done', index: 0 }, how: 'moves', ...change });

  it('are on screen before the server has them, one on top of the other', () => {
    const shown = withPending(board(), [move(), move({ key: 2, id: 'b', creationId: 'b', to: { status: 'done', index: 1 }, how: 'starts' })]);
    expect(ids(shown, 'done')).toBe('abd');
    expect(shown.find((task) => task.id === 'b')?.pending).toBe('starts');
  });

  it('take a deleted card away', () => {
    expect(withPending(board(), [move({ to: null })]).map((task) => task.id)).toEqual(['b', 'c', 'd']);
  });

  it('end when the rows have caught up', () => {
    const landed = board().map((task) => (task.id === 'a' ? { ...task, status: 'review', version: 3 } : task));
    expect(ids(withPending(landed, [move({ version: 3 })]), 'review')).toBe('a');
    expect(ids(withPending(board(), [move({ version: 3 })]), 'done')).toBe('ad');
  });

  it('do not touch a new task that took the id of the old one', () => {
    const rows = board();
    rows[0] = { ...rows[0], creationId: 'other' };
    expect(ids(withPending(rows, [move()]), 'todo')).toBe('abc');
  });
});
