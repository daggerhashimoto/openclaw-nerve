/**
 * Between the form's Days and a cron expression.
 *
 * An expression with one time of day and only weekdays opens as Days, any other as Expression. What a
 * wrong expression is told comes from `readExpression`. What a save sends is up to `cronForm.ts`.
 */

import { readExpression } from './cronExpression';
import { plainCron, type TimeOfDay } from './scheduleWords';

export interface DaysSchedule {
  /** The weekdays it runs on, 0 for Sunday, in the order Monday to Sunday. */
  days: number[];
  time: TimeOfDay;
}

/** The days and the time of an expression, or null when it has to be shown as it is. */
export function daysOfExpression(expr: string): DaysSchedule | null {
  const { cron } = readExpression(expr);
  const plain = cron && plainCron(cron);
  return plain?.every === 'week' && plain.times.length === 1 ? { days: plain.days, time: plain.times[0] } : null;
}

function weekdayPart(days: ReadonlySet<number>): string {
  if (days.size === 7) return '*';
  const key = [...days].sort((a, b) => a - b).join();
  if (key === '1,2,3,4,5') return '1-5';
  return key === '0,6' ? '6,0' : key;
}

/**
 * The expression for some days at one time, or null when no day is picked. Pass the expression the form
 * was opened with: while it means the same, it is returned as it was written.
 */
export function expressionOfDays({ days, time }: DaysSchedule, opened?: string): string | null {
  const picked = new Set(days);
  if (picked.size === 0) return null;
  const before = opened === undefined ? null : daysOfExpression(opened);
  if (opened !== undefined && before && before.time.hour === time.hour && before.time.minute === time.minute
    && before.days.length === picked.size && before.days.every((day) => picked.has(day))) return opened;
  return `${time.minute} ${time.hour} * * ${weekdayPart(picked)}`;
}
