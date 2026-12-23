import { expect, it } from 'vitest';
import { chartScale } from './runChart';

const runs = (...seconds: (number | undefined)[]) => seconds.map((s) => ({ status: 'ok', durationMs: s === undefined ? undefined : s * 1000 }));

it('ends at the longest run, and lets a run without a length show', () => {
  expect(chartScale(runs(60, 30, 0, undefined))).toEqual({ longest: 60_000, limit: null, heights: [44, 22, 3, 3] });
});

it('ends at the time limit when a run came near it', () => {
  expect(chartScale(runs(7, 30), 30)).toMatchObject({ limit: 30_000, heights: [10, 44] });
  expect(chartScale(runs(50), 70)).toMatchObject({ limit: 70_000 });
  expect(chartScale(runs(50), 71).limit).toBeNull();
  // A run that went on past its limit does not leave the chart
  expect(chartScale(runs(35), 30).heights).toEqual([44]);
  expect(chartScale(runs(35), 0).limit).toBeNull();
});
