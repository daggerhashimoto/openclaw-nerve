import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { makeTask } from '../testTasks';
import type { ShownTask } from '../lib/taskState';
import { useStandingPage } from './useStandingPage';

const task = (id: string, status = 'todo') => makeTask({ id, status });
const show = (ordered: ShownTask[], needy?: ShownTask) => renderHook(({ list, needs }) => useStandingPage(list, needs), { initialProps: { list: ordered, needs: needy } as { list: ShownTask[]; needs?: ShownTask } });

describe('the page beside the list', () => {
  const [a, b, c] = ['a', 'b', 'c'].map((id) => task(id));

  it('is the one that needs you, or the first in the list, or nothing', () => {
    expect(show([a, b], b).result.current.id).toBe('b');
    expect(show([a, b]).result.current.id).toBe('a');
    expect(show([]).result.current.id).toBeNull();
    expect(show([task('d', 'done'), a]).result.current.id).toBe('a');
    expect(show([task('d', 'done')]).result.current.id).toBe('d');
  });

  it('stays when something else comes to need you, and follows once it is finished, gone or left', () => {
    const { result, rerender } = show([a, b, c], a);
    rerender({ list: [c, a, b], needs: c });
    expect(result.current.id).toBe('a');
    rerender({ list: [c, b, task('a', 'done')], needs: c });
    expect(result.current.id).toBe('c');
    rerender({ list: [b], needs: undefined });
    expect(result.current.id).toBe('b');
    rerender({ list: [b, c], needs: c });
    expect(result.current.id).toBe('b');
    act(() => result.current.leave());
    expect(result.current.id).toBe('c');
  });
});
