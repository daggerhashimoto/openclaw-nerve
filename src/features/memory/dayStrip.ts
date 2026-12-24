/**
 * The days of the strip: five weeks, from Monday to Sunday. Days are written as in the names of the
 * files, `2026-11-23`, and counted on the calendar, so a change of the clocks moves none.
 *
 * Which day is open and what a day holds is up to the page.
 */

import { formatDate, formatDay, formatNearDay, formatWeekday, daysFrom } from '@/lib/timeWords';

export const WEEKS = 5;

const DAY = 86_400_000;
const asUtc = (date: string) => Date.parse(`${date}T00:00:00Z`);

export function addDays(date: string, count: number): string {
  return new Date(asUtc(date) + count * DAY).toISOString().slice(0, 10);
}

export function mondayOf(date: string): string {
  return addDays(date, -((new Date(asUtc(date)).getUTCDay() + 6) % 7));
}

/** The reader's day at a moment. */
export function dateAt(ts: number): string {
  const day = new Date(ts);
  return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
}

/** A moment in the middle of a day, for the words about it. */
export function middayOf(date: string): number {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(year, month - 1, day, 12).getTime();
}

/** Under a week stands its Monday, without a year, which has no room there. The days say it in full. */
export function weekWords(monday: string): string {
  const midday = middayOf(monday);
  return formatDate(midday, midday, 'short');
}

/** The Monday of the last week on the strip that shows a day: the one there is, or the nearest that does. */
export function lastWeekFor(day: string | null, lastWeek: string): string {
  if (day === null) return lastWeek;
  const monday = mondayOf(day);
  if (monday > lastWeek) return monday;
  const first = addDays(lastWeek, -7 * (WEEKS - 1));
  return monday < first ? addDays(monday, 7 * (WEEKS - 1)) : lastWeek;
}

export interface StripWeek {
  monday: string;
  days: string[];
}

export function stripWeeks(lastWeek: string): StripWeek[] {
  return Array.from({ length: WEEKS }, (_, week) => {
    const monday = addDays(lastWeek, 7 * (week - WEEKS + 1));
    return { monday, days: Array.from({ length: 7 }, (__, day) => addDays(monday, day)) };
  });
}

/** How a day is called: "Today" over "23 November", "Friday" over "20 November". */
export function dayWords(date: string, now: number): { name: string; date: string; full: string } {
  const at = middayOf(date);
  const near = daysFrom(at, now);
  return {
    name: near === 0 || near === -1 || near === 1 ? formatNearDay(at, now) : formatWeekday(at),
    date: formatDate(at, now),
    full: formatDay(at, now),
  };
}
