import { isLateNight, startOfWorkingDay } from './buildDay';

const WEEKDAYS_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;
const WEEKDAYS_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
// Matches en-GB Intl short month labels without initializing ICU DateTimeFormat per render.
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sept', 'Oct', 'Nov', 'Dec'] as const;

/**
 * The working day's name in labels: "today" from 04:00, its weekday before (working past
 * midnight still shows Friday's board, and says so: "Done Friday").
 */
export function dayWord(now: number): { lower: string; title: string } {
  if (!isLateNight(now)) return { lower: 'today', title: 'Today' };
  const weekday = WEEKDAYS_LONG[new Date(startOfWorkingDay(now)).getDay()];
  return { lower: weekday, title: weekday };
}

/** The Today heading, e.g. "Today, Sat 28 Nov", or "Friday, 27 Nov" before 04:00. */
export function dayHeading(now: number): string {
  const date = new Date(startOfWorkingDay(now));
  const month = MONTHS_SHORT[date.getMonth()];
  if (isLateNight(now)) {
    return `${WEEKDAYS_LONG[date.getDay()]}, ${date.getDate()} ${month}`;
  }
  const weekday = WEEKDAYS_SHORT[date.getDay()];
  return `Today, ${weekday} ${date.getDate()} ${month}`;
}
