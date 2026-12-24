import { describe, expect, it } from 'vitest';
import { addDays, dateAt, dayWords, lastWeekFor, middayOf, mondayOf, stripWeeks, weekWords } from './dayStrip';

const NOW = new Date(2026, 10, 23, 10, 26).getTime();

describe('the days of the strip', () => {
  it('shows five weeks from Monday to Sunday that end with this one', () => {
    const weeks = stripWeeks(mondayOf(dateAt(NOW)));
    expect(weeks.map(({ monday }) => monday)).toEqual(['2026-10-26', '2026-11-02', '2026-11-09', '2026-11-16', '2026-11-23']);
    expect(weeks[4].days).toEqual(['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27', '2026-11-28', '2026-11-29']);
  });

  it('counts days on the calendar, over a month, a year and a change of the clocks', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-03-28', 2)).toBe('2026-03-30');
    expect(addDays('2028-03-01', -1)).toBe('2028-02-29');
    expect(mondayOf('2026-11-29')).toBe('2026-11-23');
    expect(mondayOf('2026-11-23')).toBe('2026-11-23');
    expect(dateAt(middayOf('2026-10-25'))).toBe('2026-10-25');
  });

  it('names a week by its Monday, also in January when that was last year', () => {
    expect(weekWords('2026-12-28')).toBe('28 Dec');
    expect(dayWords('2026-12-31', middayOf('2027-01-05')).full).toBe('Thursday 31 December 2026');
  });

  it('moves only as far as a day needs that is not on it', () => {
    const last = '2026-11-23';
    expect(lastWeekFor(null, last)).toBe(last);
    expect(lastWeekFor('2026-10-26', last)).toBe(last);
    expect(lastWeekFor('2026-10-25', last)).toBe('2026-11-16');
    expect(lastWeekFor('2026-06-02', last)).toBe('2026-06-29');
    expect(lastWeekFor('2026-11-20', '2026-06-29')).toBe('2026-11-16');
  });

  it('calls near days by their names and others by their weekday', () => {
    expect(dayWords('2026-11-23', NOW)).toEqual({ name: 'Today', date: '23 November', full: 'Monday 23 November' });
    expect(dayWords('2026-11-22', NOW).name).toBe('Yesterday');
    expect(dayWords('2026-11-20', NOW).name).toBe('Friday');
    expect(dayWords('2025-12-31', NOW)).toEqual({ name: 'Wednesday', date: '31 December 2025', full: 'Wednesday 31 December 2025' });
  });
});
