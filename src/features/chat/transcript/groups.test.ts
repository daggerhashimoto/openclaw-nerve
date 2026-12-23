import { describe, expect, it } from 'vitest';
import { GROUP_SIZE, groupTurns, type TurnGroup } from './groups';
import type { Turn } from './turns';

const turn = (n: number): Turn => ({ key: `t${n}`, head: 'prompt', ask: null, at: new Date(n), day: 'd', parts: [], rows: [] });
const some = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => turn(from + i));
const shape = (groups: readonly TurnGroup[]) => groups.map(({ id, turns }) => [id, turns[0].key, turns.length]);

describe('groupTurns', () => {
  it('makes even groups', () => {
    expect(groupTurns([])).toEqual([]);
    expect(shape(groupTurns(some(0, 3)))).toEqual([[1, 't0', 3]]);
    expect(shape(groupTurns(some(0, GROUP_SIZE + 2)))).toEqual([[1, 't0', GROUP_SIZE + 2]]);
    expect(shape(groupTurns(some(0, GROUP_SIZE * 3)))).toEqual([0, 1, 2].map((g) => [g + 1, `t${g * GROUP_SIZE}`, GROUP_SIZE]));
    const sizes = groupTurns(some(0, 100)).map(({ turns }) => turns.length);
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(100);
    expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThanOrEqual(1);
  });

  it('gives turns that come in above a group of their own, and moves no other', () => {
    const here = some(100, 105);
    const before = groupTurns(here);
    const after = groupTurns([...some(90, 100), ...here], before);
    expect(shape(after)).toEqual([[2, 't90', 10], [1, 't100', 5]]);
    expect(after[1]).toBe(before[0]);
  });

  it('fills the last group with what comes in below, then begins another', () => {
    const all = some(0, GROUP_SIZE + 1);
    const before = groupTurns(all.slice(0, GROUP_SIZE - 1));
    expect(shape(groupTurns(all.slice(0, GROUP_SIZE), before))).toEqual([[1, 't0', GROUP_SIZE]]);
    expect(shape(groupTurns(all, before))).toEqual([[1, 't0', GROUP_SIZE], [2, `t${GROUP_SIZE}`, 1]]);
  });

  it('gives back the same list when nothing changed, and the same groups around one that did', () => {
    const turns = some(0, GROUP_SIZE * 2);
    const before = groupTurns(turns);
    expect(groupTurns([...turns], before)).toBe(before);
    const changed = turns.with(3, { ...turns[3] });
    const after = groupTurns(changed, before);
    expect(after[0]).not.toBe(before[0]);
    expect(after[1]).toBe(before[1]);
    expect(after[0].id).toBe(before[0].id);
  });

  it('keeps a turn that got another name where it stands', () => {
    const turns = some(0, 6);
    const before = groupTurns(turns);
    expect(shape(groupTurns(turns.with(2, turn(50)), before))).toEqual([[1, 't0', 6]]);
    expect(groupTurns(turns.with(0, turn(50)), before).at(-1)?.id).toBe(1);
  });
});
