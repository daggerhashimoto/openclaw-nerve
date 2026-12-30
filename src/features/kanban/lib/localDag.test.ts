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
