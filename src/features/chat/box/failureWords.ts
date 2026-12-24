import { daysFrom, formatClock, timeInWords } from '@/lib/timeWords';
import type { RunFailure } from './needs';

const sentence = (words: string) => (/[.!?…]$/.test(words) ? words : `${words}.`);

/** "Inbox triage failed at 10:15", and "… on Friday at 14:00" on another day. */
export function failureTitle({ what, at }: Pick<RunFailure, 'what' | 'at'>, now: number): string {
  if (at === undefined) return `${what} failed`;
  return `${what} failed ${daysFrom(at, now) === 0 ? `at ${formatClock(at)}` : timeInWords(at, now)}`;
}

/** What happens next, and without that why it failed. */
export function failureNote({ next, reason }: Pick<RunFailure, 'next' | 'reason'>, now: number): string {
  if (next !== undefined && next > now) {
    return `It tries again by itself ${daysFrom(next, now) === 0 ? `at ${formatClock(next)}` : timeInWords(next, now)}.`;
  }
  return reason?.trim() ? sentence(reason.trim()) : '';
}
