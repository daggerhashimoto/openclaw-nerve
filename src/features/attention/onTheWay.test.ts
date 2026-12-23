import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { makeTask, running } from '@/features/kanban/testTasks';
import { isAhead, NOTHING_ON_THE_WAY, publishOnTheWay, stillOpen, tasksAsDecided, useOnTheWay } from './onTheWay';

afterEach(() => act(() => publishOnTheWay(NOTHING_ON_THE_WAY)));

describe('what is on its way from the Desk', () => {
  it('tells a view only of the part it shows', () => {
    let draws = 0;
    const { result } = renderHook(() => { draws += 1; return useOnTheWay('commands'); });
    act(() => publishOnTheWay({ ...NOTHING_ON_THE_WAY, questions: new Set(['q']) }));
    expect(draws).toBe(1);
    act(() => publishOnTheWay({ ...NOTHING_ON_THE_WAY, commands: new Set(['c']) }));
    expect([...result.current]).toEqual(['c']);
    const before = result.current;
    act(() => publishOnTheWay({ ...NOTHING_ON_THE_WAY, commands: new Set(['c']) }));
    expect(result.current).toBe(before);
    expect(draws).toBe(2);
  });

  it('leaves out what was decided, and keeps the list when nothing in it was', () => {
    const list = ['a', 'b'];
    expect(stillOpen(list, new Set(['b']), (one) => one)).toEqual(['a']);
    expect(stillOpen(list, new Set(['c']), (one) => one)).toBe(list);
  });

  it('shows a task where the decision takes it, until its row has caught up', () => {
    const tasks = [makeTask({ id: 'one', status: 'review', version: 3 }), makeTask({ id: 'two', status: 'in-progress', version: 5, run: running })];
    const decided = new Map([['one', { to: 'done', how: 'moves' as const }], ['two', { to: 'todo', how: 'stops' as const, version: 6 }]]);
    expect(tasksAsDecided(tasks, decided)).toMatchObject([{ status: 'done' }, { status: 'todo', run: { status: 'aborted' } }]);
    const read = [{ ...tasks[1], version: 6, status: 'backlog' }];
    expect(tasksAsDecided(read, decided)).toBe(read);
    expect(isAhead(undefined, 1)).toBe(false);
  });
});
