import { describe, it, expect } from 'vitest';
import { anchorOf, anchorShift, firstVisibleIndex } from './scrollAnchor';

/** Rows 100px tall, one after the other, the first starting at `offset`. */
const bottoms = (offset: number) => (i: number) => offset + (i + 1) * 100;

describe('firstVisibleIndex', () => {
  it('finds the first row that ends below the top edge', () => {
    // The view is scrolled 250px: rows end at -150, -50, 50, 150, ...
    expect(firstVisibleIndex(10, bottoms(-250))).toBe(2);
    expect(firstVisibleIndex(10, bottoms(0))).toBe(0);
  });

  it('counts a row that ends exactly at the edge as out of view', () => {
    expect(firstVisibleIndex(10, bottoms(-100))).toBe(1);
  });

  it('gives -1 when every row is above the view, or there are none', () => {
    expect(firstVisibleIndex(3, bottoms(-1000))).toBe(-1);
    expect(firstVisibleIndex(0, bottoms(0))).toBe(-1);
  });

  it('finds the row among thousands, reading few of them', () => {
    let reads = 0;
    const bottom = (i: number) => { reads += 1; return -8_000 + (i + 1) * 3; };
    expect(firstVisibleIndex(5_000, bottom)).toBe(2_666);
    expect(reads).toBeLessThan(20);
  });
});

describe('anchorShift', () => {
  const anchor = anchorOf([
    { key: 'a', top: -30 },
    { key: 'b', top: 40 },
    { key: 'c', top: 90 },
    { key: 'd', top: 150 },
    { key: 'e', top: 210 },
  ])!;

  it('remembers the first row in view and a few after it', () => {
    expect(anchor.rows.map((row) => row.key)).toEqual(['a', 'b', 'c', 'd']);
    expect(anchorOf([])).toBeNull();
  });

  it('moves the view down by what rows added above pushed the anchor down', () => {
    // 340px of older rows came in above: the anchor row is now 340px lower
    expect(anchorShift(anchor, (key) => ({ a: 310, b: 380 }[key] ?? null))).toBe(340);
  });

  it('moves the view up when a row above shrank, and not at all when nothing moved', () => {
    expect(anchorShift(anchor, (key) => ({ a: -50 }[key] ?? null))).toBe(-20);
    expect(anchorShift(anchor, (key) => ({ a: -30 }[key] ?? null))).toBe(0);
  });

  it('holds the next row when the first is gone, its rows made again under other ids', () => {
    expect(anchorShift(anchor, (key) => ({ b: 140, c: 190 }[key] ?? null))).toBe(100);
  });

  it('holds nothing when none of the remembered rows is on the page', () => {
    expect(anchorShift(anchor, () => null)).toBe(0);
  });
});
