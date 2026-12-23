import { isLateNight, startOfWorkingDay } from './buildDay';

const WEEKDAYS_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

/**
 * The working day's name in labels: "today" from 04:00, its weekday before (working past
 * midnight still shows Friday's board, and says so: "Done Friday").
 */
export function dayWord(now: number): { lower: string; title: string } {
  if (!isLateNight(now)) return { lower: 'today', title: 'Today' };
  const weekday = WEEKDAYS_LONG[new Date(startOfWorkingDay(now)).getDay()];
  return { lower: weekday, title: weekday };
}
