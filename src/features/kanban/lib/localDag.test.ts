import { describe, expect, it } from 'vitest';
import type { KanbanTask } from '../types';
import { localDagCards } from './localDag';
import { dagEdges } from './workboardDag';

const task = (id: string, status: string, prerequisiteIds?: string[]) => ({
  id, title: id, status, priority: 'normal', createdBy: 'operator', createdAt: 1, updatedAt: 1, version: 1,
  labels: [], columnOrder: 0, feedback: [], prerequisiteIds, assignee: 'agent:forge',
}) as unknown as KanbanTask;

describe('localDagCards', () => {
  it('turns prerequisites into upstream edges and maps local statuses', () => {
    const cards = localDagCards([task('a', 'done'), task('b', 'in-progress', ['a']), task('c', 'todo', ['b', 'missing'])]);
    expect(cards.map((card) => card.status)).toEqual(['done', 'running', 'todo']);
    expect(cards[1].agentId).toBe('forge');
    expect(dagEdges(cards)).toEqual([{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }]);
  });
});

import { layoutDag } from './workboardDag';

describe('loose graph', () => {
  it('shows open cards without links, after the linked ones, and leaves out done ones', () => {
    const cards = localDagCards([task('a', 'todo'), task('b', 'todo', ['a']), task('c', 'review'), task('d', 'done'), task('e', 'in-progress')]);
    const layout = layoutDag(cards, undefined, [], { loose: true });
    expect(layout.nodes.map((node) => node.card.id)).toEqual(['a', 'b', 'e', 'c']);
    expect(layout.unlinked.map((card) => card.id)).toEqual(['d']);
    const boxes = layout.nodes.map((n) => [n.x, n.y].join());
    expect(new Set(boxes).size).toBe(boxes.length);
    expect(layoutDag(cards).nodes).toHaveLength(2);
  });
});
