/** When a cron runs, in a few words for a table column: `every 10 min`, `daily 08:30`, `Sun 17:30`. */

import type { CronSchedule } from './types';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const two = (value: number) => String(value).padStart(2, '0');

function interval(ms: number): string {
  const minutes = ms / 60_000;
  if (minutes < 1) return `every ${Math.round(ms / 1000)} s`;
  if (minutes % 1440 === 0) return minutes === 1440 ? 'daily' : `every ${minutes / 1440} days`;
  if (minutes % 60 === 0) return minutes === 60 ? 'hourly' : `every ${minutes / 60} h`;
  return `every ${Math.round(minutes)} min`;
}

/** `1-5` or `0,3` as day names; null for anything else. Sunday is 0 or 7. */
function days(field: string): string | null {
  const range = /^([0-7])-([0-7])$/.exec(field);
  if (range) return `${DAYS[Number(range[1]) % 7]} to ${DAYS[Number(range[2]) % 7]}`;
  if (!/^[0-7](,[0-7])*$/.test(field)) return null;
  return field.split(',').map((day) => DAYS[Number(day) % 7]).join(', ');
}

/**
 * How far apart the runs of a step field are, or null when that is not one number: steps start again
 * with each cycle, so one that does not divide it leaves a shorter gap at its end.
 */
function step(field: string, cycle: number): number | null {
  if (field === '*') return 1;
  const size = Number(/^\*\/(\d+)$/.exec(field)?.[1] ?? 0);
  return size > 0 && cycle % size === 0 ? size : null;
}

function expression(expr: string): string | null {
  const [minute, hour, date, month, day, ...rest] = expr.trim().split(/\s+/);
  if (day === undefined || rest.length > 0 || date !== '*' || month !== '*') return null;
  const minutes = step(minute, 60);
  if (minutes && hour === '*' && day === '*') return interval(minutes * 60_000);
  if (!/^\d+$/.test(minute)) return null;
  const hours = step(hour, 24);
  if (hours && day === '*') return interval(hours * 3_600_000);
  if (!/^\d+(,\d+)*$/.test(hour)) return null;
  const times = hour.split(',').map((value) => `${two(Number(value))}:${two(Number(minute))}`).join(', ');
  if (day === '*') return `daily ${times}`;
  const on = days(day);
  return on && `${on} ${times}`;
}

/** The gateway may start a run some minutes after its time, to spread runs out. */
const SPREAD_MINUTES = 15;

/** Whether the next run falls on one of the clock times in `words` as a clock in `zone` shows it. */
function fallsOn(words: string, nextRunAtMs: number, zone: string): boolean {
  const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
  const next = minutes(new Date(nextRunAtMs).toLocaleTimeString('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit' }));
  return (words.match(/\d\d:\d\d/g) ?? []).some((time) => (next - minutes(time) + 1440) % 1440 <= SPREAD_MINUTES);
}

/**
 * The schedule in words. A clock time is in the cron's own time zone, named when it is not `here`. A
 * cron that names none goes by the gateway's clock, which the next run tells apart from this one.
 */
export function scheduleWords(
  schedule: CronSchedule | null,
  nextRunAtMs: number | null = null,
  here = Intl.DateTimeFormat().resolvedOptions().timeZone,
): string {
  if (!schedule) return '';
  if (schedule.kind === 'every') return schedule.everyMs ? interval(schedule.everyMs) : '';
  if (schedule.kind === 'at') {
    const at = schedule.at ? new Date(schedule.at) : null;
    if (!at || Number.isNaN(at.getTime())) return 'once';
    return `once, ${at.toLocaleString('en-GB', { timeZone: here, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).replace(',', '')}`;
  }
  const { expr = '', tz } = schedule;
  const words = expression(expr);
  if (!words) return expr;
  if (!/:/.test(words)) return words;
  if (tz) return tz === here ? words : `${words}, ${tz.split('/').at(-1)?.replaceAll('_', ' ')}`;
  return nextRunAtMs === null || fallsOn(words, nextRunAtMs, here) ? words : `${words}, gateway time`;
}
