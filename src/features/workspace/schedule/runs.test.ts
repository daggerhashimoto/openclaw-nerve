import { describe, expect, it } from 'vitest';
import { instantOfAt, nextRuns, runsBetween, runsToCome, scheduleOfJob, type Schedule } from './runs';
import { dayRange, daysBetween, wallTime } from './zonedTime';

const at = Date.parse;
const iso = (runs: number[]) => runs.map((run) => new Date(run).toISOString().replace(':00.000Z', 'Z'));
const cron = (expr: string, tz?: string): Schedule => ({ kind: 'cron', expr, ...(tz ? { tz } : {}) });

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

describe('nextRuns', () => {
  it('counts a date or a weekday when both are set', () => {
    expect(iso(nextRuns(cron('0 9 1 * 1'), at('2026-11-23T10:26:00Z'), 3, 'UTC'))).toEqual([
      '2026-11-30T09:00Z', '2026-12-01T09:00Z', '2026-12-07T09:00Z',
    ]);
  });

  it('keeps the time of day over the night the clocks go forward', () => {
    expect(iso(nextRuns(cron('0 8 * * *', 'America/New_York'), at('2027-03-13T00:00:00Z'), 3, 'UTC'))).toEqual([
      '2027-03-13T13:00Z', '2027-03-14T12:00Z', '2027-03-15T12:00Z',
    ]);
  });

  it('has no run at a time the clocks jump over', () => {
    expect(iso(nextRuns(cron('30 2 * * *', 'Europe/Oslo'), at('2026-03-28T12:00:00Z'), 2, 'UTC'))).toEqual([
      '2026-03-30T00:30Z', '2026-03-31T00:30Z',
    ]);
  });

  it('runs once at a time the clocks show twice, the first time', () => {
    expect(iso(nextRuns(cron('30 1 * * *', 'America/New_York'), at('2026-11-01T00:00:00Z'), 2, 'UTC'))).toEqual([
      '2026-11-01T05:30Z', '2026-11-02T06:30Z',
    ]);
    // Between 01:30 for the first time and 02:00 the hour is shown again, without a run.
    expect(iso(nextRuns(cron('*/30 * * * *', 'America/New_York'), at('2026-11-01T05:00:00Z'), 3, 'UTC'))).toEqual([
      '2026-11-01T05:30Z', '2026-11-01T07:00Z', '2026-11-01T07:30Z',
    ]);
  });

  it('handles a clock change of half an hour', () => {
    expect(iso(nextRuns(cron('0,30 * * * *', 'Australia/Lord_Howe'), at('2026-04-04T14:20:00Z'), 3, 'UTC'))).toEqual([
      '2026-04-04T14:30Z', '2026-04-04T15:30Z', '2026-04-04T16:00Z',
    ]);
  });

  it('follows the server when the cron names no zone', () => {
    expect(iso(nextRuns(cron('0 8 * * *'), at('2026-11-23T00:00:00Z'), 1, 'Europe/Istanbul'))).toEqual(['2026-11-23T05:00Z']);
  });

  it('starts after the instant, never on it', () => {
    const now = at('2026-11-23T08:00:00Z');
    expect(nextRuns(cron('0 8 * * *'), now, 1, 'UTC')).toEqual([now + 24 * HOUR]);
    expect(nextRuns(cron('0 8 * * *'), now - 1, 1, 'UTC')).toEqual([now]);
  });

  it('counts an interval from its anchor and not from midnight', () => {
    const anchorMs = at('2026-11-20T10:15:00Z');
    const every: Schedule = { kind: 'every', everyMs: 90 * MINUTE, anchorMs };
    expect(iso(nextRuns(every, at('2026-11-23T10:26:00Z'), 3, 'UTC'))).toEqual(['2026-11-23T11:45Z', '2026-11-23T13:15Z', '2026-11-23T14:45Z']);
    expect(nextRuns(every, anchorMs - 5 * HOUR, 1, 'UTC')).toEqual([anchorMs]);
  });

  it('counts a new interval from now', () => {
    expect(nextRuns({ kind: 'every', everyMs: 1000 }, 5000, 2, 'UTC')).toEqual([6000, 7000]);
  });

  it('runs a one-time schedule once', () => {
    const once: Schedule = { kind: 'at', at: '2026-11-27T14:00:00.000Z' };
    expect(iso(nextRuns(once, at('2026-11-23T00:00:00Z'), 3, 'UTC'))).toEqual(['2026-11-27T14:00Z']);
    expect(nextRuns(once, at('2026-11-27T14:00:00Z'), 3, 'UTC')).toEqual([]);
  });

  it('finds the rare days, and gives up on those that never come', () => {
    expect(iso(nextRuns(cron('0 0 29 2 *'), at('2026-11-23T00:00:00Z'), 2, 'UTC'))).toEqual(['2028-02-29T00:00Z', '2032-02-29T00:00Z']);
    expect(nextRuns(cron('0 0 30 2 *'), at('2026-11-23T00:00:00Z'), 1, 'UTC')).toEqual([]);
    expect(nextRuns(cron('0 30 2 14 3 * 2025'), at('2026-11-23T00:00:00Z'), 1, 'UTC')).toEqual([]);
  });

  it('lists nothing for what it cannot read', () => {
    expect(nextRuns(cron('0 9 * * funday'), 0, 1, 'UTC')).toEqual([]);
    expect(nextRuns(cron('0 9 * * *', 'Mars/Olympus'), 0, 1, 'UTC')).toEqual([]);
    expect(nextRuns({ kind: 'every', everyMs: 0, anchorMs: 0 }, 0, 1, 'UTC')).toEqual([]);
  });
});

describe('runsBetween', () => {
  it('takes in the start and leaves out the end', () => {
    expect(iso(runsBetween(cron('0 */6 * * *'), at('2026-11-23T00:00:00Z'), at('2026-11-24T00:00:00Z'), 'UTC'))).toEqual([
      '2026-11-23T00:00Z', '2026-11-23T06:00Z', '2026-11-23T12:00Z', '2026-11-23T18:00Z',
    ]);
  });

  it('shows the day of the reader, with a cron of another place', () => {
    const { start, end } = dayRange(at('2026-11-23T10:00:00Z'), 'Asia/Tokyo');
    expect(iso([start, end])).toEqual(['2026-11-22T15:00Z', '2026-11-23T15:00Z']);
    expect(iso(runsBetween(cron('0 8 * * 1', 'America/New_York'), start, end, 'UTC'))).toEqual(['2026-11-23T13:00Z']);
  });

  it('stops at the limit', () => {
    expect(runsBetween(cron('* * * * * *'), 0, HOUR, 'UTC', 10)).toHaveLength(10);
  });

  it('leaves out an interval that does not say from when it counts', () => {
    expect(runsBetween({ kind: 'every', everyMs: HOUR }, 0, 10 * HOUR, 'UTC')).toEqual([]);
  });
});

describe('dayRange and daysBetween', () => {
  it('knows the short and the long day', () => {
    const hours = (instant: string, zone: string) => {
      const { start, end } = dayRange(at(instant), zone);
      return (end - start) / HOUR;
    };
    expect(hours('2027-03-14T12:00:00Z', 'America/New_York')).toBe(23);
    expect(hours('2026-11-01T12:00:00Z', 'America/New_York')).toBe(25);
    expect(hours('2026-11-23T12:00:00Z', 'America/New_York')).toBe(24);
  });

  it('starts a day that has no midnight at its first moment', () => {
    // In Cairo the clocks go from 23:59 to 01:00.
    const { start } = dayRange(at('2026-04-24T12:00:00Z'), 'Africa/Cairo');
    expect(wallTime(start, 'Africa/Cairo')).toMatchObject({ day: 24, hour: 1, minute: 0, second: 0 });
    expect(wallTime(start - 1000, 'Africa/Cairo')).toMatchObject({ day: 23, hour: 23, minute: 59 });
  });

  it('goes to other days, also over a clock change', () => {
    expect(iso([dayRange(at('2026-11-01T12:00:00Z'), 'America/New_York', 1).start])).toEqual(['2026-11-02T05:00Z']);
    expect(daysBetween(at('2026-10-31T23:00:00Z'), at('2026-11-02T04:59:00Z'), 'America/New_York')).toBe(1);
  });
});

describe('runsToCome', () => {
  const now = at('2026-11-23T10:26:00Z');
  const day = [at('2026-11-23T00:00:00Z'), at('2026-11-24T00:00:00Z')] as const;
  const job = (nextRun: number | undefined) => ({ nextRun, now, serverZone: 'UTC' });

  it('lists the rest of the day when the gateway agrees', () => {
    const { runs, agrees } = runsToCome(cron('0 */6 * * *'), job(at('2026-11-23T12:00:00Z')), ...day);
    expect(agrees).toBe(true);
    expect(iso(runs)).toEqual(['2026-11-23T12:00Z', '2026-11-23T18:00Z']);
  });

  it('shows only the time of the gateway when that is another one', () => {
    const later = at('2026-11-23T13:07:00Z');
    expect(runsToCome(cron('0 */6 * * *'), job(later), ...day)).toEqual({ runs: [later], agrees: false });
    expect(runsToCome(cron('0 */6 * * *'), job(at('2026-11-23T18:00:00Z')), ...day).agrees).toBe(false);
    expect(runsToCome(cron('0 9 * * *', 'Mars/Olympus'), job(later), ...day)).toEqual({ runs: [later], agrees: false });
  });

  it('starts a spread cron as late as the gateway does', () => {
    const late = 3 * MINUTE + 217;
    const spread: Schedule = { kind: 'cron', expr: '0 */6 * * *', staggerMs: 5 * MINUTE };
    const { runs, agrees } = runsToCome(spread, job(at('2026-11-23T12:00:00Z') + late), ...day);
    expect(agrees).toBe(true);
    expect(runs).toEqual([at('2026-11-23T12:00:00Z') + late, at('2026-11-23T18:00:00Z') + late]);
    expect(runsToCome(spread, job(at('2026-11-23T12:00:00Z') + 6 * MINUTE), ...day).agrees).toBe(false);
  });

  it('counts an interval on from the next run, since the gateway counts from the last one', () => {
    const next = at('2026-11-23T10:45:03Z');
    const every: Schedule = { kind: 'every', everyMs: 6 * HOUR, anchorMs: at('2026-11-20T00:00:00Z') };
    expect(runsToCome(every, job(next), ...day)).toEqual({ runs: [next, next + 6 * HOUR, next + 12 * HOUR], agrees: true });
  });

  it('leaves an interval alone that waits longer than it should', () => {
    const next = now + 40 * MINUTE;
    expect(runsToCome({ kind: 'every', everyMs: 30 * MINUTE, anchorMs: 0 }, job(next), ...day)).toEqual({ runs: [next], agrees: false });
  });

  it('still agrees when the next run has just passed', () => {
    const noon = at('2026-11-23T12:00:00Z');
    expect(runsToCome(cron('0 */6 * * *'), { nextRun: noon, now: noon + 20_000, serverZone: 'UTC' }, ...day)).toEqual({
      runs: [noon, noon + 6 * HOUR], agrees: true,
    });
  });

  it('has nothing to show without a next run, and nothing on a day before it', () => {
    expect(runsToCome(cron('0 9 * * *'), job(undefined), ...day).runs).toEqual([]);
    expect(runsToCome(cron('0 9 * * *'), job(at('2026-11-24T09:00:00Z')), ...day)).toEqual({ runs: [], agrees: true });
  });

  it('shows the next run of a job that waits for something else', () => {
    expect(runsToCome(null, job(now + HOUR), ...day)).toEqual({ runs: [now + HOUR], agrees: true });
  });
});

describe('reading a job', () => {
  it('takes the schedule out of a job', () => {
    expect(scheduleOfJob({ scheduleKind: 'cron', schedule: '0 8 * * *', scheduleTz: ' Europe/Oslo ' })).toEqual({ kind: 'cron', expr: '0 8 * * *', tz: 'Europe/Oslo' });
    expect(scheduleOfJob({ scheduleKind: 'cron', schedule: '0 8 * * *', scheduleTz: '', staggerMs: 0 })).toEqual({ kind: 'cron', expr: '0 8 * * *', staggerMs: 0 });
    expect(scheduleOfJob({ scheduleKind: 'every', everyMs: 1000, anchorMs: 5 })).toEqual({ kind: 'every', everyMs: 1000, anchorMs: 5 });
    expect(scheduleOfJob({ scheduleKind: 'at', at: '2026-11-27T14:00:00Z' })).toEqual({ kind: 'at', at: '2026-11-27T14:00:00Z' });
    expect(scheduleOfJob({ scheduleKind: 'on-exit' })).toBeNull();
  });

  it('reads a one-time date as the gateway does: without an offset it is UTC', () => {
    expect(instantOfAt('2026-11-27T14:00:00')).toBe(at('2026-11-27T14:00:00Z'));
    expect(instantOfAt('2026-11-27T14:00+03:00')).toBe(at('2026-11-27T11:00:00Z'));
    expect(instantOfAt('2026-11-27')).toBe(at('2026-11-27T00:00:00Z'));
    expect(instantOfAt('1795788000000')).toBe(1795788000000);
    expect(instantOfAt('2026-02-30T14:00:00Z')).toBeNull();
    expect(instantOfAt('tomorrow')).toBeNull();
  });
});
