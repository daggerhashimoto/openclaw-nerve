import { describe, expect, it } from 'vitest';
import type { CronRunEntry } from '../cronReceipts';
import { dayRange } from '../schedule';
import { cellsBefore, dayRuns, laneMarks, nearestRun, placeInDay, scaleHours } from './cronDay';

const NEW_YORK = 'America/New_York';
const utc = (time: string) => Date.parse(`${time}Z`);
const run = (time: string, more: Partial<CronRunEntry> = {}): CronRunEntry => ({ at: utc(time) + 9000, runAtMs: utc(time), status: 'ok', ...more });
const day = dayRange(utc('2026-11-23T10:26'), 'UTC');
const ofDay = (runs: CronRunEntry[], planned: number[] = [], runningAt?: number, failing = true) => dayRuns({ runs, failing, planned, runningAt, day, zone: 'UTC' });

describe('the marks of a lane', () => {
  it('joins marks that touch and are alike', () => {
    expect(laneMarks(ofDay([run('2026-11-23T00:15'), run('2026-11-23T00:45'), run('2026-11-23T02:00')], [utc('2026-11-23T16:00')]))).toEqual([
      { mark: 'ran', at: 0, size: 2 }, { mark: 'ran', at: 4, size: 1 }, { mark: 'planned', at: 32, size: 1 },
    ]);
  });

  it('shows the most important of the runs that share a cell', () => {
    const order: Partial<CronRunEntry>[] = [{ status: 'skipped' }, {}, { result: { outcome: 'blocked' } }, { status: 'error' }];
    const seen = order.map((_, i) => laneMarks(ofDay(order.slice(0, i + 1).map((more, j) => run(`2026-11-23T10:0${j}`, more)), [utc('2026-11-23T10:29')]))[0].mark);
    expect(seen).toEqual(['skipped', 'ran', 'needs', 'failed']);
    expect(laneMarks(ofDay([run('2026-11-23T10:05', { status: 'error' })], [], utc('2026-11-23T10:20')))).toEqual([{ mark: 'live', at: 20, size: 1 }]);
  });

  it('is red only for what still stands failed: one good run makes up for what came before it', () => {
    const [first, again] = [run('2026-11-23T08:00', { status: 'error' }), run('2026-11-23T10:15', { status: 'error' })];
    const marks = (runs: CronRunEntry[], failing: boolean) => ofDay(runs, [], undefined, failing).map(({ mark, name }) => `${mark} ${name}`);
    expect(marks([first, again], true)).toEqual(['failed 08:00 failed', 'failed 10:15 failed']);
    expect(marks([first, run('2026-11-23T09:00'), again], true)).toEqual(['recovered 08:00 failed', 'ran 09:00', 'failed 10:15 failed']);
    expect(marks([again, run('2026-11-23T10:26')], false)).toEqual(['recovered 10:15 failed', 'ran 10:26']);
  });

  it('keeps what belongs to another day away', () => {
    expect(ofDay([run('2026-11-22T23:59'), run('2026-11-24T00:00')], [utc('2026-11-24T08:00')], utc('2026-11-22T10:00'))).toEqual([]);
  });

  it('puts a run where the reader’s clock has it, also on a day when the clocks change', () => {
    // 14 March 2027: New York goes from 02:00 to 03:00
    const change = dayRange(utc('2027-03-14T15:00'), NEW_YORK);
    expect((change.end - change.start) / 3_600_000).toBe(23);
    const at = (time: string) => dayRuns({ runs: [run(time)], failing: false, planned: [], runningAt: undefined, day: change, zone: NEW_YORK })[0];
    expect(at('2027-03-14T12:00')).toMatchObject({ cell: 16, name: '08:00' });
    expect(at('2027-03-14T05:30')).toMatchObject({ cell: 1, name: '00:30' });
    expect(placeInDay(utc('2026-11-23T10:26'), 'Europe/Istanbul')).toBeCloseTo(26.87, 2);
  });
});

describe('the run under the pointer', () => {
  const runs = ofDay([run('2026-11-23T10:15', { status: 'error' }), run('2026-11-23T08:00', { deliveryStatus: 'not-delivered' }), run('2026-11-23T07:00')], [utc('2026-11-23T16:00')]);
  const named = (x: number) => nearestRun(runs, x, 287)?.run.name;

  it('is named within 14 pixels, and nothing is beyond them', () => {
    expect([named(122), named(130), named(194), named(150), named(97), named(86)]).toEqual(['10:15 failed', '10:15 failed', '16:00 to come', undefined, '08:00, not delivered', '07:00']);
  });

  it('is the one whose mark shows when several share a cell', () => {
    const shared = ofDay([run('2026-11-23T10:05'), run('2026-11-23T10:15', { status: 'error' })]);
    expect(nearestRun(shared, 122, 287)?.run.name).toBe('10:15 failed');
  });
});

it('says how far the time now is from every hour of the scale, and nothing on another day', () => {
  expect(scaleHours(null)).toEqual([{ hour: '00', at: 0 }, { hour: '06', at: 12 }, { hour: '12', at: 24 }, { hour: '18', at: 36 }, { hour: '24', at: 48 }]);
  expect(scaleHours(20.87).map(({ hour, far }) => [hour, far])).toEqual([['00', 20.87], ['06', 8.87], ['12', 3.13], ['18', 15.13], ['24', 27.13]]);
});

it('stops the empty cells before a time that ends the lane', () => {
  expect([cellsBefore(''), cellsBefore('Tue 08:00'), cellsBefore('30 Nov')]).toEqual([48, 35, 39]);
});
