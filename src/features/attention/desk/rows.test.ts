import { describe, expect, it } from 'vitest';
import type { FailedAction, PendingAction } from '../deferredActions';
import type { AttentionItem } from '../types';
import { looseRows, withLoose, type DeskRow } from './rows';

const item = (key: string): AttentionItem => ({
  key, source: 'tasks', sourceId: key, kind: 'review', section: 'decide', title: key, updatedAt: 0, priority: 'normal', freshness: 'live', open: null, detail: {},
});
const row = (key: string): DeskRow => ({ key, type: 'item', item: item(key) });
const entry = (key: string, action: PendingAction['action'] = 'approve'): PendingAction => ({ id: 1, key, item: item(key), action, createdAt: 0, deadline: 0, status: 'waiting' });
const failure = (key: string, action: FailedAction['action'] = 'approve'): FailedAction => ({ key, item: item(key), action, error: 'Could not approve: it is done' });

describe('lines of decisions whose item has left the lists', () => {
  it('are kept for what still waits and for what failed, and not twice', () => {
    const rows = [row('a'), row('b')];
    expect(looseRows(rows, [entry('a'), entry('c')], [failure('b'), failure('d')]).map(({ key, type }) => `${key} ${type}`)).toEqual(['c said', 'd failed']);
  });

  it('leave a stopped run to Working', () => {
    expect(looseRows([], [entry('a', 'stop')], [failure('b', 'stop')])).toEqual([]);
  });

  it('stand where they stood', () => {
    const loose = looseRows([row('a'), row('c')], [], [failure('b'), failure('new')]);
    expect(withLoose([row('a'), row('c')], loose, ['a', 'b', 'c']).map(({ key }) => key)).toEqual(['a', 'b', 'c', 'new']);
    expect(withLoose([row('c')], looseRows([row('c')], [], [failure('b')]), ['b', 'c']).map(({ key }) => key)).toEqual(['b', 'c']);
  });
});
