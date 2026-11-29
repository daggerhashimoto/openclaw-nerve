import { isLateNight, startOfWorkingDay } from './buildDay';

/**
 * The working day's name in labels: "today" from 04:00, its weekday before (working past
 * midnight still shows Friday's board, and says so: "Done Friday").
 */
export function dayWord(now: number): { lower: string; title: string } {
  if (!isLateNight(now)) return { lower: 'today', title: 'Today' };
  const weekday = new Date(startOfWorkingDay(now)).toLocaleDateString('en-GB', { weekday: 'long' });
  return { lower: weekday, title: weekday };
}

/** The Today heading, e.g. "Today, Sat 28 Nov", or "Friday, 27 Nov" before 04:00. */
export function dayHeading(now: number): string {
  const date = new Date(startOfWorkingDay(now));
  const month = date.toLocaleDateString('en-GB', { month: 'short' });
  if (isLateNight(now)) {
    return `${date.toLocaleDateString('en-GB', { weekday: 'long' })}, ${date.getDate()} ${month}`;
  }
  const weekday = date.toLocaleDateString('en-GB', { weekday: 'short' });
  return `Today, ${weekday} ${date.getDate()} ${month}`;
}
