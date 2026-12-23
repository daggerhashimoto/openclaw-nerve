import { describe, expect, it } from 'vitest';
import {
  countOf,
  daysFrom,
  durationInWords,
  formatClock,
  formatDate,
  formatDay,
  formatDayClock,
  formatDuration,
  formatNearDay,
  formatRunningClock,
  formatTimeLeft,
  formatWeekday,
  formatWhen,
  listInWords,
  numberWord,
  numberWordFirst,
  timeInWords,
} from './timeWords';

const at = (day: number, hour = 0, minute = 0, second = 0, month = 10, year = 2026) =>
  new Date(year, month, day, hour, minute, second).getTime();
/** Monday 23 November 2026, 10:26, the clock of the design. */
const NOW = at(23, 10, 26);

describe('clocks and days', () => {
  it('writes a time with 24 hours', () => {
    expect([at(23, 8, 5), at(23), at(23, 23, 59)].map(formatClock)).toEqual(['08:05', '00:00', '23:59']);
  });

  it('writes weekdays, dates and days', () => {
    expect(formatWeekday(NOW)).toBe('Monday');
    expect(formatWeekday(NOW, 'short')).toBe('Mon');
    expect(formatDate(NOW, NOW)).toBe('23 November');
    expect(formatDate(NOW, NOW, 'short')).toBe('23 Nov');
    expect(formatDay(NOW, NOW)).toBe('Monday 23 November');
  });

  it('adds the year only when it is another one', () => {
    expect(formatDay(at(2, 9, 0, 0, 0, 2027), NOW)).toBe('Saturday 2 January 2027');
  });

  it('counts calendar days, not spans of 24 hours', () => {
    expect(daysFrom(at(24, 0, 1), at(23, 23, 59))).toBe(1);
    expect(daysFrom(at(22, 23, 59), at(23, 0, 1))).toBe(-1);
    expect(daysFrom(at(23, 23, 59), at(23, 0, 1))).toBe(0);
  });

  it('names the days next to now', () => {
    expect([22, 23, 24, 27].map((day) => formatNearDay(at(day, 12), NOW)))
      .toEqual(['Yesterday', 'Today', 'Tomorrow', 'Friday 27 November']);
  });

  it('puts the weekday before a time on another day', () => {
    expect(formatDayClock(at(23, 7, 57), NOW)).toBe('07:57');
    expect(formatDayClock(at(21, 7, 57), NOW)).toBe('Sat 07:57');
  });

  it('ends a lane with the weekday, or the date from a week on', () => {
    expect(formatWhen(at(23, 16), NOW)).toBe('16:00');
    expect(formatWhen(at(24, 8), NOW)).toBe('Tue 08:00');
    expect(formatWhen(at(30, 9), NOW)).toBe('30 Nov');
  });
});

describe('durations', () => {
  it.each([
    [46_000, '46s'],
    [112_000, '1m 52s'],
    [125 * 60_000, '2h 05m'],
    [8_400, '8s'],
    [59_600, '1m 00s'],
    [3_599_800, '1h 00m'],
    [420, '0.4s'],
    [0, '0.1s'],
  ])('writes %i ms as %s', (ms, words) => {
    expect(formatDuration(ms)).toBe(words);
  });

  it('writes nothing for a length nobody recorded', () => {
    expect([null, undefined, NaN, -5].map(formatDuration)).toEqual(['', '', '', '']);
  });

  it('writes a running clock', () => {
    expect([9_000, 307_999, 3_907_000, -1].map(formatRunningClock)).toEqual(['0:09', '5:07', '1:05:07', '0:00']);
  });

  it('counts the time left in minutes, and in seconds under two minutes', () => {
    expect([11.5 * 60_000, 120_000, 107_400, 0, -5, 5 * 3_600_000].map(formatTimeLeft))
      .toEqual(['11 min left', '2 min left', '1:48 left', '0:00 left', '0:00 left', '5 hours left']);
  });

  it('says a length in words', () => {
    expect([30_000, 60_000, 19 * 60_000, 5 * 3_600_000, 72 * 3_600_000].map(durationInWords))
      .toEqual(['30 seconds', '1 minute', '19 minutes', '5 hours', '3 days']);
  });
});

describe('timeInWords', () => {
  it.each([
    [at(23, 10, 45), 'at 10:45, in 19 minutes'],
    [at(23, 10, 27), 'at 10:27, in 1 minute'],
    [at(23, 10, 15), 'at 10:15, 11 minutes ago'],
    [NOW, 'at 10:26, now'],
    [at(23, 14, 30), 'at 14:30'],
    [at(24, 8), 'tomorrow at 08:00'],
    [at(22, 18, 45), 'yesterday at 18:45'],
    [at(27, 14), 'on Friday at 14:00'],
    [at(30, 9), 'on 30 November at 09:00'],
  ])('says %i as "%s"', (ts, words) => {
    expect(timeInWords(ts, NOW)).toBe(words);
  });

  it('counts between the minutes the clocks show', () => {
    expect(timeInWords(at(23, 10, 45), at(23, 10, 26, 40))).toBe('at 10:45, in 19 minutes');
  });
});

describe('numbers and lists', () => {
  it('writes numbers up to twelve as words', () => {
    expect([0, 1, 2, 12, 13, 1.5].map(numberWord)).toEqual(['no', 'one', 'two', 'twelve', '13', '1.5']);
    expect(numberWordFirst(3)).toBe('Three');
  });

  it('counts with a noun', () => {
    expect(countOf(1, 'reply', 'replies')).toBe('1 reply');
    expect(countOf(3, 'reply', 'replies')).toBe('3 replies');
  });

  it('joins a list as a sentence does', () => {
    expect([[], ['Kim'], ['Kim', 'Tuna'], ['10:45', '11:15', '11:45']].map(listInWords))
      .toEqual(['', 'Kim', 'Kim and Tuna', '10:45, 11:15 and 11:45']);
  });
});
