import { describe, expect, it } from 'vitest';
import { marksFor, rulerTicks } from './rulerMarks';

const turns = (count: number, height = 330) => Array.from({ length: count }, (_, i) => ({ key: `t${i}`, height }));

describe('rulerTicks', () => {
  it('hints at the length of a turn', () => {
    expect([100, 280, 330, 552, 592, 5000].map(marksFor)).toEqual([1, 3, 4, 9, 9, 14]);
  });

  it('shows every turn of a short chat with its marks', () => {
    expect(rulerTicks(turns(3), 2, 800)).toEqual([{ key: 't0', marks: 4 }, { key: 't1', marks: 4 }, { key: 't2', marks: 4 }]);
  });

  it('keeps to 40 ticks around the turn in view', () => {
    const ticks = rulerTicks(turns(500), 250, 2000);
    expect(ticks).toHaveLength(40);
    expect(ticks.some((tick) => tick.key === 't250')).toBe(true);
    expect(rulerTicks(turns(500), 499, 2000).at(-1)?.key).toBe('t499');
    expect(rulerTicks(turns(500), 0, 2000)[0].key).toBe('t0');
  });

  it('gives up marks before ticks, and never leaves its room', () => {
    const high = (room: number) => rulerTicks(turns(60), 59, room).reduce((sum, tick) => sum + 13 + tick.marks * 7, 0);
    expect(rulerTicks(turns(60), 59, 560)).toHaveLength(40);
    for (const room of [100, 300, 560, 900]) expect(high(room)).toBeLessThanOrEqual(room);
  });
});
