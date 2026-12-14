import { describe, expect, it } from 'vitest';
import { pointerWithin } from '@dnd-kit/core';
import type { CollisionDetection } from '@dnd-kit/core';
import type { KanbanTask } from '../types';
import {
  applyTaskMove,
  computeColumnInsertIndex,
  formatDragDropError,
  isHeaderHit,
  nearestCardInColumn,
  resolveColumnIntent,
  resolveDropIndex,
  resolvePointerCollisions,
} from './useKanbanDragDrop';
import type { ColumnDropIntent } from './useKanbanDragDrop';

const COLUMNS = ['todo', 'in-progress', 'review', 'done'];

function task(id: string, status: string, columnOrder: number, version = 1): KanbanTask {
  return {
    id,
    title: id,
    status,
    priority: 'normal',
    createdBy: 'operator',
    createdAt: 0,
    updatedAt: 0,
    version,
    labels: [],
    columnOrder,
    feedback: [],
  };
}

function rect(top: number, height = 20) {
  return { top, height };
}

function ids(tasks: KanbanTask[], status: string) {
  return tasks
    .filter((t) => t.status === status)
    .sort((a, b) => a.columnOrder - b.columnOrder)
    .map((t) => t.id);
}

describe('computeColumnInsertIndex', () => {
  it('resolves gaps on a later page against the whole lane', () => {
    const tasks = Array.from({ length: 112 }, (_, i) => task('b-' + i, 'review', i));
    const rects = new Map([['b-50', rect(0)], ['b-51', rect(30)], ['b-52', rect(60)]]);
    expect(computeColumnInsertIndex(tasks, 'review', rects, 54, 'b-51')).toBe(51);
    expect(computeColumnInsertIndex(tasks, 'review', rects, 1, 'other')).toBe(50);
    expect(computeColumnInsertIndex(tasks, 'review', rects, 95, 'other')).toBe(53);
    expect(computeColumnInsertIndex(tasks, 'review', new Map([['b-111', rect(0)]]), 10, 'b-111')).toBe(111);
  });

  it('keeps a drop in the gap between two cards between them', () => {
    const tasks = [task('a', 'review', 0), task('b', 'review', 1)];
    const rects = new Map([
      ['a', rect(0)],
      ['b', rect(30)],
    ]);

    expect(computeColumnInsertIndex(tasks, 'review', rects, 24, 'other')).toBe(1);
  });

  it('keeps a drop above the first card at the top', () => {
    const tasks = [task('a', 'review', 0), task('b', 'review', 1)];
    const rects = new Map([
      ['a', rect(100)],
      ['b', rect(130)],
    ]);

    expect(computeColumnInsertIndex(tasks, 'review', rects, 90, 'other')).toBe(0);
  });

  it('appends a drop below the last card', () => {
    const tasks = [task('a', 'review', 0), task('b', 'review', 1)];
    const rects = new Map([
      ['a', rect(0)],
      ['b', rect(30)],
    ]);

    expect(computeColumnInsertIndex(tasks, 'review', rects, 200, 'other')).toBe(2);
  });

  it('returns 0 for an empty column', () => {
    expect(computeColumnInsertIndex([task('x', 'done', 0)], 'review', new Map(), 100, 'x')).toBe(0);
  });

  it('counts a card that is partly scrolled out above the lane', () => {
    const tasks = [task('a', 'review', 0), task('b', 'review', 1)];
    const rects = new Map([
      ['a', rect(-40)],
      ['b', rect(0)],
    ]);

    expect(computeColumnInsertIndex(tasks, 'review', rects, 5, 'other')).toBe(1);
  });

  it('ignores cards from other columns', () => {
    const tasks = [task('a', 'review', 0), task('x', 'done', 0)];
    const rects = new Map([
      ['a', rect(0)],
      ['x', rect(25)],
    ]);

    expect(computeColumnInsertIndex(tasks, 'review', rects, 100, 'other')).toBe(1);
  });

  it('excludes the dragged card from its own column', () => {
    const tasks = [task('a', 'review', 0), task('b', 'review', 1), task('c', 'review', 2)];
    const rects = new Map([
      ['a', rect(0)],
      ['b', rect(30)],
      ['c', rect(60)],
    ]);

    expect(computeColumnInsertIndex(tasks, 'review', rects, 100, 'a')).toBe(2);
  });
});

describe('applyTaskMove', () => {
  it('inserts a card into an inter-card gap without moving past it', () => {
    // The CodeRabbit case: A,B,C,D with C dragged into the gap between A and B.
    const tasks = [
      task('a', 'review', 0),
      task('b', 'review', 1),
      task('c', 'review', 2),
      task('d', 'review', 3),
    ];
    const rects = new Map([
      ['a', rect(0)],
      ['b', rect(30)],
    ]);
    const index = computeColumnInsertIndex(tasks, 'review', rects, 24, 'c');

    const result = applyTaskMove(tasks, 'c', 'review', index);

    expect(index).toBe(1);
    expect(ids(result, 'review')).toEqual(['a', 'c', 'b', 'd']);
    expect(result.find((t) => t.id === 'c')!.columnOrder).toBe(1);
  });

  it('inserts into an empty lane at index 0', () => {
    const tasks = [task('c', 'todo', 0)];
    const index = computeColumnInsertIndex(tasks, 'review', new Map(), 100, 'c');

    const result = applyTaskMove(tasks, 'c', 'review', index);

    expect(ids(result, 'review')).toEqual(['c']);
    expect(result.find((t) => t.id === 'c')!.status).toBe('review');
  });

  it('appends to the end of a cross-column lane', () => {
    const tasks = [task('a', 'review', 0), task('b', 'review', 1), task('c', 'todo', 0)];
    const rects = new Map([
      ['a', rect(0)],
      ['b', rect(30)],
    ]);
    const index = computeColumnInsertIndex(tasks, 'review', rects, 200, 'c');

    expect(ids(applyTaskMove(tasks, 'c', 'review', index), 'review')).toEqual(['a', 'b', 'c']);
  });

  it('inserts at the top when dropped on the column header', () => {
    const tasks = [task('a', 'review', 0), task('b', 'review', 1), task('c', 'todo', 0)];
    const rects = new Map([
      ['a', rect(100)],
      ['b', rect(130)],
    ]);
    const index = computeColumnInsertIndex(tasks, 'review', rects, 90, 'c');

    expect(ids(applyTaskMove(tasks, 'c', 'review', index), 'review')).toEqual(['c', 'a', 'b']);
  });

  it('moves an upward gap drop before the lower card', () => {
    const tasks = [
      task('a', 'review', 0),
      task('b', 'review', 1),
      task('c', 'review', 2),
      task('d', 'review', 3),
    ];
    const rects = new Map([
      ['a', rect(0)],
      ['b', rect(30)],
    ]);
    const index = computeColumnInsertIndex(tasks, 'review', rects, 24, 'd');

    expect(ids(applyTaskMove(tasks, 'd', 'review', index), 'review')).toEqual(['a', 'd', 'b', 'c']);
  });

  it('moves a downward gap drop after the upper card', () => {
    const tasks = [
      task('a', 'review', 0),
      task('b', 'review', 1),
      task('c', 'review', 2),
      task('d', 'review', 3),
    ];
    const rects = new Map([
      ['b', rect(30)],
      ['c', rect(60)],
    ]);
    const index = computeColumnInsertIndex(tasks, 'review', rects, 54, 'a');

    expect(ids(applyTaskMove(tasks, 'a', 'review', index), 'review')).toEqual(['b', 'a', 'c', 'd']);
  });
});

describe('resolveDropIndex', () => {
  const originalC = task('c', 'todo', 0);

  it('uses the pointer intent for a column target', () => {
    const columnTasks = [task('a', 'review', 0), task('b', 'review', 1), task('c', 'review', 2)];

    expect(
      resolveDropIndex({
        activeId: 'c',
        overId: 'review',
        targetColumn: 'review',
        columnTasks,
        originalTask: originalC,
        activeColumns: COLUMNS,
        intent: { column: 'review', index: 1 },
      }),
    ).toBe(1);
  });

  it('clamps the intent to the number of other cards', () => {
    const columnTasks = [task('a', 'review', 0), task('c', 'review', 1)];

    expect(
      resolveDropIndex({
        activeId: 'c',
        overId: 'review',
        targetColumn: 'review',
        columnTasks,
        originalTask: originalC,
        activeColumns: COLUMNS,
        intent: { column: 'review', index: 9 },
      }),
    ).toBe(1);
  });

  it('appends for a column target without a pointer intent (keyboard)', () => {
    const columnTasks = [task('a', 'review', 0), task('b', 'review', 1), task('c', 'review', 2)];

    expect(
      resolveDropIndex({
        activeId: 'c',
        overId: 'review',
        targetColumn: 'review',
        columnTasks,
        originalTask: originalC,
        activeColumns: COLUMNS,
        intent: null,
      }),
    ).toBe(2);
  });

  it('ignores an intent for a different column', () => {
    const columnTasks = [task('a', 'review', 0), task('c', 'review', 1)];

    expect(
      resolveDropIndex({
        activeId: 'c',
        overId: 'review',
        targetColumn: 'review',
        columnTasks,
        originalTask: originalC,
        activeColumns: COLUMNS,
        intent: { column: 'done', index: 0 },
      }),
    ).toBe(1);
  });

  it('keeps arrayMove semantics for a same-column card target', () => {
    const columnTasks = [
      task('a', 'review', 0),
      task('b', 'review', 1),
      task('c', 'review', 2),
      task('d', 'review', 3),
    ];

    expect(
      resolveDropIndex({
        activeId: 'c',
        overId: 'b',
        targetColumn: 'review',
        columnTasks,
        originalTask: task('c', 'review', 2),
        activeColumns: COLUMNS,
        intent: null,
      }),
    ).toBe(1);
  });

  it('uses the pointer intent even when over is the nearest card', () => {
    const columnTasks = [task('a', 'review', 0), task('b', 'review', 1), task('c', 'review', 2)];

    expect(
      resolveDropIndex({
        activeId: 'c',
        overId: 'a',
        targetColumn: 'review',
        columnTasks,
        originalTask: originalC,
        activeColumns: COLUMNS,
        intent: { column: 'review', index: 1 },
      }),
    ).toBe(1);
  });

  it('is idempotent across the drag-over transfer and the drop', () => {
    const tasks = [task('a', 'review', 0), task('b', 'review', 1), task('c', 'todo', 0)];
    const intent: ColumnDropIntent = { column: 'review', index: 1 };

    const afterOver = applyTaskMove(tasks, 'c', 'review', intent.index);
    const columnTasks = afterOver
      .filter((t) => t.status === 'review')
      .sort((a, b) => a.columnOrder - b.columnOrder);
    const index = resolveDropIndex({
      activeId: 'c',
      overId: 'review',
      targetColumn: 'review',
      columnTasks,
      originalTask: task('c', 'todo', 0),
      activeColumns: COLUMNS,
      intent,
    });

    expect(index).toBe(1);
    expect(ids(applyTaskMove(afterOver, 'c', 'review', index), 'review')).toEqual(['a', 'c', 'b']);
  });
});

type Args = Parameters<CollisionDetection>[0];

function domRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

function collisionArgs(
  pointer: { x: number; y: number } | null,
  rects: Record<string, DOMRect>,
): Args {
  return {
    active: { id: 'c' } as Args['active'],
    collisionRect: domRect(0, 0, 100, 20),
    droppableRects: new Map(Object.entries(rects)) as Args['droppableRects'],
    droppableContainers: Object.keys(rects).map((id) => ({ id })) as Args['droppableContainers'],
    pointerCoordinates: pointer,
  };
}

describe('resolveColumnIntent', () => {
  it('resolves an empty lane to index 0', () => {
    const args = collisionArgs({ x: 100, y: 100 }, { review: domRect(0, 0, 300, 400) });
    const collisions = pointerWithin(args);

    expect(collisions.map((c) => c.id)).toEqual(['review']);
    expect(resolveColumnIntent(collisions, args, [task('c', 'todo', 0)], COLUMNS)).toEqual({
      column: 'review',
      index: 0,
    });
  });

  it('resolves a gap between two cards to the insertion index', () => {
    const tasks = [task('a', 'review', 0), task('b', 'review', 1)];
    const args = collisionArgs({ x: 100, y: 24 }, {
      review: domRect(0, 0, 300, 400),
      a: domRect(0, 0, 300, 20),
      b: domRect(0, 30, 300, 20),
    });
    const collisions = pointerWithin(args);

    expect(collisions.map((c) => c.id)).toEqual(['review']);
    expect(resolveColumnIntent(collisions, args, tasks, COLUMNS)).toEqual({
      column: 'review',
      index: 1,
    });
  });

  it('leaves a card under the pointer alone', () => {
    const tasks = [task('a', 'review', 0), task('b', 'review', 1)];
    const args = collisionArgs({ x: 100, y: 10 }, {
      review: domRect(0, 0, 300, 400),
      a: domRect(0, 0, 300, 20),
      b: domRect(0, 30, 300, 20),
    });
    const collisions = pointerWithin(args);

    expect(collisions[0].id).toBe('a');
    expect(resolveColumnIntent(collisions, args, tasks, COLUMNS)).toBeNull();
  });

  it('resolves a header drop to the top', () => {
    const tasks = [task('a', 'review', 0), task('b', 'review', 1)];
    const args = collisionArgs({ x: 100, y: 25 }, {
      review: domRect(0, 0, 300, 400),
      a: domRect(0, 60, 300, 20),
      b: domRect(0, 90, 300, 20),
    });

    expect(resolveColumnIntent(pointerWithin(args), args, tasks, COLUMNS)).toEqual({
      column: 'review',
      index: 0,
    });
  });

  it('resolves below the last card to append', () => {
    const tasks = [task('a', 'review', 0), task('b', 'review', 1)];
    const args = collisionArgs({ x: 100, y: 100 }, {
      review: domRect(0, 0, 300, 400),
      a: domRect(0, 0, 300, 20),
      b: domRect(0, 30, 300, 20),
    });

    expect(resolveColumnIntent(pointerWithin(args), args, tasks, COLUMNS)).toEqual({
      column: 'review',
      index: 2,
    });
  });

  it('has no intent without pointer coordinates (keyboard)', () => {
    const args = collisionArgs(null, {
      review: domRect(0, 0, 300, 400),
      a: domRect(0, 0, 300, 20),
    });

    expect(pointerWithin(args)).toEqual([]);
    expect(resolveColumnIntent([], args, [task('a', 'review', 0)], COLUMNS)).toBeNull();
  });
});

describe('isHeaderHit', () => {
  function columnWithHeader(bottom: number): HTMLElement {
    const column = document.createElement('div');
    const header = document.createElement('div');
    header.setAttribute('data-kanban-column-header', '');
    header.getBoundingClientRect = () =>
      ({ top: 0, bottom, left: 0, right: 300, width: 300, height: bottom, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    column.appendChild(header);
    return column;
  }

  it('treats a pointer in the fixed header as a header hit', () => {
    expect(isHeaderHit(columnWithHeader(48), 10)).toBe(true);
  });

  it('leaves a pointer inside the scrolling list to the card logic', () => {
    expect(isHeaderHit(columnWithHeader(48), 60)).toBe(false);
  });

  it('is false without a column node', () => {
    expect(isHeaderHit(null, 10)).toBe(false);
  });
});

function box(left: number, top: number, width = 300, height = 20) {
  return { left, top, right: left + width, bottom: top + height };
}

describe('nearestCardInColumn', () => {
  const tasks = [task('a', 'review', 0), task('b', 'review', 1), task('x', 'done', 0)];
  const rects = new Map([
    ['a', box(0, 0)],
    ['b', box(0, 30)],
    ['x', box(0, 0)],
  ]);

  it('picks the card nearest the pointer and ignores other lanes', () => {
    expect(nearestCardInColumn(tasks, 'review', rects, { x: 100, y: 24 }, 'c')).toBe('a');
    expect(nearestCardInColumn(tasks, 'review', rects, { x: 100, y: 100 }, 'c')).toBe('b');
  });

  it('excludes the dragged card', () => {
    expect(nearestCardInColumn(tasks, 'review', rects, { x: 100, y: 10 }, 'a')).toBe('b');
  });

  it('returns null without measured cards', () => {
    expect(nearestCardInColumn(tasks, 'review', new Map(), { x: 0, y: 0 }, 'c')).toBeNull();
  });
});

describe('resolvePointerCollisions', () => {
  it('puts the nearest card first for a gap hit so the list stays a scroll ancestor', () => {
    const tasks = [task('a', 'review', 0), task('b', 'review', 1)];
    const args = collisionArgs({ x: 100, y: 24 }, {
      review: domRect(0, 0, 300, 400),
      a: domRect(0, 0, 300, 20),
      b: domRect(0, 30, 300, 20),
    });

    const resolved = resolvePointerCollisions(pointerWithin(args), args, tasks, COLUMNS);

    expect(resolved.collisions.map((c) => c.id)).toEqual(['a', 'review']);
    expect(resolved.intent).toEqual({ column: 'review', index: 1 });
  });

  it('keeps the column for an empty lane', () => {
    const args = collisionArgs({ x: 100, y: 100 }, { review: domRect(0, 0, 300, 400) });

    const resolved = resolvePointerCollisions(pointerWithin(args), args, [task('c', 'todo', 0)], COLUMNS);

    expect(resolved.collisions.map((c) => c.id)).toEqual(['review']);
    expect(resolved.intent).toEqual({ column: 'review', index: 0 });
  });

  it('leaves a card hit and its semantics alone', () => {
    const tasks = [task('a', 'review', 0), task('b', 'review', 1)];
    const args = collisionArgs({ x: 100, y: 10 }, {
      review: domRect(0, 0, 300, 400),
      a: domRect(0, 0, 300, 20),
      b: domRect(0, 30, 300, 20),
    });

    const resolved = resolvePointerCollisions(pointerWithin(args), args, tasks, COLUMNS);

    expect(resolved.collisions[0].id).toBe('a');
    expect(resolved.intent).toBeNull();
  });
});

describe('formatDragDropError', () => {
  it('uses neutral feedback for superseded conflict refreshes and failure feedback for retrieval errors', () => {
    const okConflict = Object.assign(new Error('version_conflict'), { refreshOutcome: 'ok' as const });
    const supersededConflict = Object.assign(new Error('version_conflict'), { refreshOutcome: 'superseded' as const });
    const failedConflict = Object.assign(new Error('version_conflict'), { refreshOutcome: 'failed' as const });

    expect(formatDragDropError(okConflict)).toBe('Task was modified by someone else (board refreshed)');
    expect(formatDragDropError(supersededConflict)).toBe('Task was modified by someone else (refreshing board)');
    expect(formatDragDropError(failedConflict)).toBe('Task was modified by someone else, but refreshing the board failed');
    expect(formatDragDropError(new Error('network'))).toBe('Failed to move task; reverted');
  });
});
