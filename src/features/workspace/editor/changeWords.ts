import { daysFrom, formatClock, timeInWords } from '@/lib/timeWords';

/** When something changed, for the middle of a sentence: `at 10:24`, or with its day `on Friday at 14:00`. */
export function changedAt(ts: number, now: number): string {
  return daysFrom(ts, now) === 0 ? `at ${formatClock(ts)}` : timeInWords(ts, now);
}
