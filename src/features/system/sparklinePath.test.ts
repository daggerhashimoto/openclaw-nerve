import { describe, expect, it } from 'vitest';
import { sparklinePath, spanLabel } from './sparklinePath';

const box = { start: 0, end: 100, max: 100, gapMs: 10, width: 100, height: 20 };

describe('sparklinePath', () => {
  it('draws one stroke through points that follow each other', () => {
    const d = sparklinePath([{ t: 0, v: 0 }, { t: 50, v: 50 }, { t: 100, v: 100 }], { ...box, gapMs: 60 });
    expect(d).toBe('M0.00 19.00 L50.00 10.00 L100.00 1.00');
  });

  it('breaks the line at a long pause instead of drawing across it', () => {
    const d = sparklinePath([{ t: 0, v: 10 }, { t: 5, v: 10 }, { t: 60, v: 10 }, { t: 65, v: 10 }], box);
    expect(d.match(/M/g)).toHaveLength(2);
  });

  it('breaks the line at a missing value and skips what is before the axis', () => {
    const d = sparklinePath([{ t: -50, v: 5 }, { t: 0, v: 10 }, { t: 5, v: null }, { t: 8, v: 10 }, { t: 12, v: 10 }], box);
    expect(d.match(/M/g)).toHaveLength(2);
    expect(d.startsWith('M0.00')).toBe(true);
  });

  it('keeps values inside the box', () => {
    const d = sparklinePath([{ t: 0, v: 500 }, { t: 5, v: -5 }], box);
    expect(d).toBe('M0.00 1.00 L5.00 19.00');
  });

  it('is empty without points', () => {
    expect(sparklinePath([], box)).toBe('');
  });
});

describe('spanLabel', () => {
  it('says how much history the line holds', () => {
    const points = [{ t: 0, v: 1 }, { t: 4 * 60_000, v: 2 }];
    expect(spanLabel(points, 15 * 60_000)).toBe('4 min');
    expect(spanLabel(points, 2 * 60_000)).toBe('2 min');
    expect(spanLabel([{ t: 0, v: 1 }], 900000)).toBe('');
  });
});
