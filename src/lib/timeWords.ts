/**
 * How Nerve writes times, days, durations and small numbers. Pure: every `now` is an argument, and
 * every clock is the reader's own, with 24 hours. The words are English, like the rest of the app,
 * so no locale can change their order.
 */

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
const NUMBERS = [
  'no', 'one', 'two', 'three', 'four', 'five', 'six',
  'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
];

const pad = (value: number) => String(value).padStart(2, '0');

function startOfDay(ts: number): number {
  const date = new Date(ts);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** Calendar days from `now` to `ts`: 0 today, 1 tomorrow, -1 yesterday. A change of the clocks does not shift it. */
export function daysFrom(ts: number, now: number): number {
  return Math.round((startOfDay(ts) - startOfDay(now)) / (24 * HOUR));
}

/** A time of day: `08:05`. */
export function formatClock(ts: number): string {
  const date = new Date(ts);
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** A weekday: `Monday`, or `Mon`. */
export function formatWeekday(ts: number, form: 'long' | 'short' = 'long'): string {
  const name = WEEKDAYS[new Date(ts).getDay()];
  return form === 'short' ? name.slice(0, 3) : name;
}

/** A date: `23 November`, or `23 Nov`. The year follows only when it is not the year of `now`. */
export function formatDate(ts: number, now: number, form: 'long' | 'short' = 'long'): string {
  const date = new Date(ts);
  const month = MONTHS[date.getMonth()];
  const year = date.getFullYear() === new Date(now).getFullYear() ? '' : ` ${date.getFullYear()}`;
  return `${date.getDate()} ${form === 'short' ? month.slice(0, 3) : month}${year}`;
}

/** A day in full: `Monday 23 November`. */
export function formatDay(ts: number, now: number): string {
  return `${formatWeekday(ts)} ${formatDate(ts, now)}`;
}

/** A day by its nearest name: `Today`, `Yesterday`, `Tomorrow`, else `Monday 23 November`. */
export function formatNearDay(ts: number, now: number): string {
  switch (daysFrom(ts, now)) {
    case 0: return 'Today';
    case -1: return 'Yesterday';
    case 1: return 'Tomorrow';
    default: return formatDay(ts, now);
  }
}

/** `07:57` on the day of `now`, otherwise `Sat 07:57`. For a time less than a week away. */
export function formatDayClock(ts: number, now: number): string {
  return daysFrom(ts, now) === 0 ? formatClock(ts) : `${formatWeekday(ts, 'short')} ${formatClock(ts)}`;
}

/** The short form for a narrow place: `07:57` today, `Tue 08:00` within a week, `30 Nov` beyond it. */
export function formatWhen(ts: number, now: number): string {
  return Math.abs(daysFrom(ts, now)) < 7 ? formatDayClock(ts, now) : formatDate(ts, now, 'short');
}

/**
 * How long something took: `46s`, `1m 52s`, `2h 05m`. Under a second it keeps one decimal, `0.4s`.
 * Empty when the length is not known.
 */
export function formatDuration(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < SECOND) return `${Math.max(1, Math.floor(ms / 100)) / 10}s`;
  const seconds = Math.round(ms / SECOND);
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${pad(seconds % 60)}s`;
  const minutes = Math.round(ms / MINUTE);
  return `${Math.floor(minutes / 60)}h ${pad(minutes % 60)}m`;
}

/** A clock that runs: `0:09`, `5:07`, and `1:05:07` from an hour on. */
export function formatRunningClock(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / SECOND));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds % 60)}` : `${minutes}:${pad(seconds % 60)}`;
}

/** Time left to answer: `11 min left`, and under two minutes in seconds, `1:48 left`. */
export function formatTimeLeft(ms: number): string {
  const left = Math.max(0, ms);
  if (left < 2 * MINUTE) return `${formatRunningClock(Math.ceil(left / SECOND) * SECOND)} left`;
  if (left < 2 * HOUR) return `${Math.floor(left / MINUTE)} min left`;
  return `${Math.floor(left / HOUR)} hours left`;
}

/** A count with its noun: `1 minute`, `19 minutes`. */
export function countOf(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** A length in words: `30 seconds`, `19 minutes`, `2 hours`. Rounded down to the largest unit. */
export function durationInWords(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / SECOND));
  if (seconds < 60) return countOf(seconds, 'second');
  if (seconds < 3600) return countOf(Math.floor(seconds / 60), 'minute');
  if (seconds < 48 * 3600) return countOf(Math.floor(seconds / 3600), 'hour');
  return countOf(Math.floor(seconds / (24 * 3600)), 'day');
}

/**
 * A time and, when it is near, how far off it is: `at 10:45, in 19 minutes`, `at 10:15, 11 minutes
 * ago`. More than an hour away it is only the time (`at 14:30`), and on another day the day comes
 * first (`tomorrow at 08:00`, `on Friday at 08:00`, `on 30 November at 09:00`).
 */
export function timeInWords(ts: number, now: number): string {
  const clock = formatClock(ts);
  const away = Math.abs(ts - now);
  if (away <= HOUR) {
    // Counted between the minutes the two clocks show, so the words agree with them
    const minutes = Math.abs(Math.floor(ts / MINUTE) - Math.floor(now / MINUTE));
    if (minutes === 0) return `at ${clock}, now`;
    return ts > now ? `at ${clock}, in ${countOf(minutes, 'minute')}` : `at ${clock}, ${countOf(minutes, 'minute')} ago`;
  }
  const days = daysFrom(ts, now);
  if (days === 0) return `at ${clock}`;
  if (days === 1) return `tomorrow at ${clock}`;
  if (days === -1) return `yesterday at ${clock}`;
  return Math.abs(days) < 7 ? `on ${formatWeekday(ts)} at ${clock}` : `on ${formatDate(ts, now)} at ${clock}`;
}

/** A count in a sentence: words up to twelve (`two`), figures beyond (`13`). Zero is `no`. */
export function numberWord(count: number): string {
  return Number.isInteger(count) && count >= 0 && count < NUMBERS.length ? NUMBERS[count] : String(count);
}

/** The same at the start of a sentence: `Two`. */
export function numberWordFirst(count: number): string {
  const word = numberWord(count);
  return word.charAt(0).toUpperCase() + word.slice(1);
}

/** A list in a sentence: `Kim`, `Kim and Tuna`, `10:45, 11:15 and 11:45`. */
export function listInWords(words: readonly string[]): string {
  if (words.length <= 1) return words[0] ?? '';
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}
