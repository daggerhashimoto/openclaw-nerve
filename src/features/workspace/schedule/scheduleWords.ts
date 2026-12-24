/**
 * Schedules and run times as people say them: "Weekdays at 08:00", "Tue 08:00", "Next at 10:45, 11:15
 * and 11:45."
 *
 * The words come from what an expression does and not from how it is written, so `0 9 * * 7`, `@weekly`
 * and `0 0 9 * * sun` all read as days. What has no plain words is quoted: nothing here guesses.
 *
 * It does not count down ("in 19 minutes") and does not say how long a run took; that is the shared
 * formatting. Callers pass such words in where a sentence needs them.
 */

import { joinWords } from '@/lib/text/lists';
import { readExpression, type CronExpression } from './cronExpression';
import { instantOfAt, nextRuns, type Schedule } from './runs';
import { daysBetween, isTimeZone, offsetAt, wallTime, type WallTime } from './zonedTime';

const SHORT_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const LONG_DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const LONG_MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December',
];
/** The week as people read it. */
const MONDAY_FIRST = [1, 2, 3, 4, 5, 6, 0];
/** More times of day than this are quicker to read as the expression itself. */
const MOST_TIMES = 4;

const pad = (n: number) => String(n).padStart(2, '0');

function clock({ hour, minute }: Pick<WallTime, 'hour' | 'minute'>): string {
  return `${pad(hour)}:${pad(minute)}`;
}

const shortMonth = (month: number) => LONG_MONTHS[month - 1].slice(0, 3);

// ─── What an expression says ───

export interface TimeOfDay {
  hour: number;
  minute: number;
}

/** An expression that has plain words. Null for any other. */
export type PlainCron =
  /** On some weekdays, or on all seven, at a few times of day. */
  | { every: 'week'; days: number[]; times: TimeOfDay[] }
  | { every: 'month'; dates: number[]; times: TimeOfDay[] }
  | { every: 'hours'; hours: number; minute: number }
  | { every: 'minutes'; minutes: number };

/** The step that takes these numbers evenly around the whole clock, from zero on. */
function evenStep(numbers: readonly number[], length: number): number | null {
  const step = length / numbers.length;
  return Number.isInteger(step) && numbers.every((n, i) => n === i * step) ? step : null;
}

export function plainCron(cron: CronExpression): PlainCron | null {
  if (cron.years !== null || cron.months.length < 12 || cron.seconds.length !== 1 || cron.seconds[0] !== 0) return null;
  const byDate = cron.dayRule !== 'weekday';
  const byWeekday = cron.dayRule !== 'date';
  const everyDate = cron.dates.length === 31;
  const rules = [...cron.weekdays.values()];
  const everyWeekday = rules.length === 7 && rules.every((rule) => rule.every);
  const everyDay = cron.dayRule === 'either' ? everyDate || everyWeekday
    : (!byDate || everyDate) && (!byWeekday || everyWeekday);

  if (everyDay) {
    const minutes = evenStep(cron.minutes, 60);
    if (cron.hours.length === 24 && minutes !== null && minutes < 60) return { every: 'minutes', minutes };
    // Once or twice a day, the times say more than the distance between them.
    const hours = cron.hours.length > 2 ? evenStep(cron.hours, 24) : null;
    if (cron.minutes.length === 1 && hours !== null) return { every: 'hours', hours, minute: cron.minutes[0] };
  }

  if (cron.hours.length * cron.minutes.length > MOST_TIMES) return null;
  const times = cron.hours.flatMap((hour) => cron.minutes.map((minute) => ({ hour, minute })));
  if (everyDay) return { every: 'week', days: [...MONDAY_FIRST], times };
  if (byDate && (!byWeekday || (cron.dayRule === 'both' && everyWeekday))) {
    if (cron.lastDate || cron.lastWorkday || cron.nearWorkdays.length > 0 || cron.dates.length > MOST_TIMES) return null;
    return { every: 'month', dates: [...cron.dates], times };
  }
  if (byWeekday && (!byDate || (cron.dayRule === 'both' && everyDate)) && rules.every((rule) => rule.every)) {
    return { every: 'week', days: MONDAY_FIRST.filter((day) => cron.weekdays.has(day)), times };
  }
  return null;
}

function ordinal(n: number): string {
  const ending = n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th';
  return `${n}${ending}`;
}

function daysInWords(days: readonly number[]): string {
  const key = days.join();
  if (days.length === 7) return 'Every day';
  if (key === '1,2,3,4,5') return 'Weekdays';
  if (key === '6,0') return 'Weekends';
  return days.length === 1 ? `${LONG_DAYS[days[0]]}s` : joinWords(days.map((day) => SHORT_DAYS[day]));
}

const everyOf = (count: number, unit: string) => (count === 1 ? `Every ${unit}` : `Every ${count} ${unit}s`);
const past = (minute: number) => `at ${minute} ${minute === 1 ? 'minute' : 'minutes'} past`;

/** How often, without the time of day. */
function plainRhythm(plain: PlainCron): string {
  switch (plain.every) {
    case 'minutes': return everyOf(plain.minutes, 'minute');
    case 'hours': return everyOf(plain.hours, 'hour');
    case 'week': return daysInWords(plain.days);
    case 'month': return `On the ${joinWords(plain.dates.map(ordinal))} of every month`;
  }
}

/** The clock part of the sentence. Empty when the rhythm says it all. */
function plainTimes(plain: PlainCron): string {
  if (plain.every === 'week' || plain.every === 'month') return ` at ${joinWords(plain.times.map(clock))}`;
  return plain.every === 'hours' && plain.minute > 0 ? `, ${past(plain.minute)}` : '';
}

// ─── Intervals ───

export type IntervalUnit = 'second' | 'minute' | 'hour' | 'day';

const UNIT_MS: Record<IntervalUnit, number> = { day: 86_400_000, hour: 3_600_000, minute: 60_000, second: 1000 };

/** An interval as a number and the largest unit it is a whole number of: 90 minutes, but 2 hours. */
export function intervalOf(everyMs: number): { count: number; unit: IntervalUnit } {
  const unit = (['day', 'hour', 'minute'] as const).find((name) => everyMs >= UNIT_MS[name] && everyMs % UNIT_MS[name] === 0) ?? 'second';
  return { count: everyMs / UNIT_MS[unit], unit };
}

export function everyMsOf(count: number, unit: IntervalUnit): number {
  return Math.round(count * UNIT_MS[unit]);
}

// ─── A schedule in words ───

function onceInWords(at: string, now: number, readerZone: string): string {
  const instant = instantOfAt(at);
  if (instant === null) return 'Once';
  return `Once, on ${longDay(instant, now, readerZone)} at ${clock(wallTime(instant, readerZone))}`;
}

/** "Friday 27 November", with the year when it is another one. */
function longDay(instant: number, now: number, zone: string): string {
  const { weekday, day, month, year } = wallTime(instant, zone);
  return `${LONG_DAYS[weekday]} ${day} ${LONG_MONTHS[month - 1]}${year === wallTime(now, zone).year ? '' : ` ${year}`}`;
}

/**
 * A schedule as a line of its own: "Weekdays at 08:00". A cron is read on its own clock, and a
 * one-time date on the reader's.
 */
export function scheduleInWords(schedule: Schedule, now: number, readerZone: string): string {
  if (schedule.kind === 'at') return onceInWords(schedule.at, now, readerZone);
  if (schedule.kind === 'every') {
    const { count, unit } = intervalOf(schedule.everyMs);
    return everyOf(count, unit);
  }
  const { cron } = readExpression(schedule.expr);
  const plain = cron && plainCron(cron);
  return plain ? plainRhythm(plain) + plainTimes(plain) : `When “${schedule.expr.trim()}” matches`;
}

/** How often, for the end of a row that already shows the time: "weekdays", "every 30 minutes", "Mondays". */
export function howOften(schedule: Schedule): string {
  if (schedule.kind === 'at') return 'once';
  const cron = schedule.kind === 'cron' ? readExpression(schedule.expr).cron : null;
  const plain = cron && plainCron(cron);
  const words = plain ? plainRhythm(plain) : scheduleInWords(schedule, 0, 'UTC');
  // A weekday keeps its capital; every other first word is a common one.
  return /^(?:Every|Weekdays|Weekends|On|When)\b/.test(words) ? words.charAt(0).toLowerCase() + words.slice(1) : words;
}

// ─── Two clocks ───

/** A zone as people name it: "New York time", "server time". */
export function clockName(tz: string | undefined): string {
  if (!tz) return 'server time';
  if (/^(?:Etc\/)?(?:UTC|UCT|GMT|Zulu)$/i.test(tz)) return 'UTC';
  return tz.startsWith('Etc/') || !tz.includes('/') ? `${tz} time` : `${tz.slice(tz.lastIndexOf('/') + 1).replaceAll('_', ' ')} time`;
}

export interface TwoClocks {
  /** The schedule on its own clock: "Weekdays at 08:00". */
  words: string;
  /** Whose clock that is, when it is not the reader's: "server time". Null while both show the same. */
  clock: string | null;
  /** The same on the reader's clock: "11:00", "01:00 the next day". Null when there is nothing to add or it is not known. */
  here: string | null;
  /** All of it: "Weekdays at 08:00, server time. Here that is 11:00." Without a period when it is only the words. */
  text: string;
}

/**
 * A schedule for a reader whose clock may differ from the cron's. The reader's time is the one of the
 * next run, since either clock may change with the season. `serverZone` is undefined until it is known.
 */
export function scheduleOnTwoClocks(schedule: Schedule, now: number, serverZone: string | undefined, readerZone: string): TwoClocks {
  const words = scheduleInWords(schedule, now, readerZone);
  const same: TwoClocks = { words, clock: null, here: null, text: words };
  if (schedule.kind !== 'cron') return same;
  const { cron } = readExpression(schedule.expr);
  const plain = cron && plainCron(cron);
  if (plain?.every === 'minutes') return same;

  const tz = schedule.tz?.trim() || undefined;
  const zone = tz ?? serverZone;
  const name = clockName(tz);
  const unsure: TwoClocks = { words, clock: name, here: null, text: `${words}, ${name}.` };
  if (zone === undefined || !isTimeZone(zone)) return unsure;
  const [next = now] = nextRuns(schedule, now, 1, zone);
  const ahead = offsetAt(next, readerZone) - offsetAt(next, zone);
  if (ahead === 0) return same;
  if (!plain) return unsure;

  let here: string;
  if (plain.every === 'hours') {
    // Whole hours apart, "at 5 minutes past" is true on both clocks.
    if (ahead % 3_600_000 === 0) return same;
    here = past(wallTime(next, readerZone).minute).slice('at '.length);
  } else {
    const times = plain.times.map((time) => {
      const expr = `${time.minute} ${time.hour} * * *`;
      // The day matters only for the offset, so any run at this time of day around the next one will do.
      const [run = next] = nextRuns({ kind: 'cron', expr, tz: zone }, next - 1, 1, zone);
      const local = wallTime(run, readerZone);
      const day = wallTime(run, zone);
      const shift = Math.sign(Date.UTC(local.year, local.month - 1, local.day) - Date.UTC(day.year, day.month - 1, day.day));
      return { clock: clock(local), shift: plain.every === 'week' && plain.days.length === 7 ? 0 : shift };
    });
    const shiftWords = (shift: number) => (shift > 0 ? ' the next day' : shift < 0 ? ' the day before' : '');
    here = times.every(({ shift }) => shift === times[0].shift)
      ? joinWords(times.map((time) => time.clock)) + shiftWords(times[0].shift)
      : joinWords(times.map((time) => time.clock + shiftWords(time.shift)));
  }
  return { words, clock: name, here, text: `${words}, ${name}. Here that is ${here}.` };
}

// ─── Run times ───

/** "Mon 30 Nov", with the year when that is a year or more away from now. */
export function runDay(run: number, now: number, zone: string): string {
  const { weekday } = wallTime(run, zone);
  return `${SHORT_DAYS[weekday]} ${runDate(run, now, zone)}`;
}

function runDate(run: number, now: number, zone: string): string {
  const { day, month, year } = wallTime(run, zone);
  // Without the year, 29 Feb of 2028 would read as next February.
  return `${day} ${shortMonth(month)}${Math.abs(daysBetween(now, run, zone)) >= 365 ? ` ${year}` : ''}`;
}

/** A run as shortly as it can be told from the others: "16:00" today, "Tue 08:00" within a week, else "30 Nov". */
export function runLabel(run: number, now: number, zone: string): string {
  const days = daysBetween(now, run, zone);
  const at = clock(wallTime(run, zone));
  if (days === 0) return at;
  return Math.abs(days) < 7 ? `${SHORT_DAYS[wallTime(run, zone).weekday]} ${at}` : runDate(run, now, zone);
}

/**
 * Whether a schedule in words already says at what time these runs are, on the reader's clock. It does not
 * for one that the gateway plans at another time: the retry of a failed run, or a start it puts off a little.
 */
export function wordsNameTime({ words, clock: whose, here }: TwoClocks, runs: readonly number[], zone: string): boolean {
  const named = (whose === null ? words : here ?? '').match(/\b\d\d:\d\d\b/g) ?? [];
  return named.length === 1 && runs.every((run) => clock(wallTime(run, zone)) === named[0]);
}

/**
 * The runs after a schedule that was just said in words: "Next at 10:45, 11:15 and 11:45.", or "Next
 * tomorrow, Wed 25 Nov and Thu 26 Nov." when all of them have the time that the words name. When the
 * words do not name it (`saysTime` is false, see `wordsNameTime`) each day has its time. Empty without runs.
 */
export function nextRunsSentence(runs: readonly number[], now: number, zone: string, saysTime = true): string {
  if (runs.length === 0) return '';
  const today = (run: number) => daysBetween(now, run, zone) === 0;
  const at = (run: number) => clock(wallTime(run, zone));
  if (runs.every(today)) return `Next at ${joinWords(runs.map(at))}.`;
  const near = (run: number) => ({ 0: 'today', 1: 'tomorrow' })[daysBetween(now, run, zone)] ?? runDay(run, now, zone);
  const bare = saysTime && runs.every((run) => at(run) === at(runs[0]));
  const words = runs.map((run, i) => (bare ? near(run) : i > 0 && daysBetween(runs[i - 1], run, zone) === 0 ? at(run) : `${near(run)} at ${at(run)}`));
  return `Next ${/^(?:today|tomorrow)/.test(words[0]) ? '' : 'on '}${joinWords(words)}.`;
}

/**
 * The line under a schedule in the form: "First run at 18:30, in 2 hours. Then Thu 3 Dec and Thu 10 Dec."
 * For one that runs `once` it is "Runs on Thursday 3 December at 18:30." `until` is the "in 2 hours", from
 * the shared formatting. Nothing is planned for a cron that is off, so there it says "Once it is on, …".
 */
export function firstRunsSentence(runs: readonly number[], now: number, zone: string, until?: string, once = runs.length === 1, on = true): string {
  if (runs.length === 0) return '';
  const [first, ...rest] = runs;
  const lead = on ? (once ? 'Runs' : 'First run') : `Once it is on, it ${once ? '' : 'first '}runs`;
  const firstClock = clock(wallTime(first, zone));
  const today = daysBetween(now, first, zone) === 0;
  const ending = until && on ? `, ${until}` : '';
  if (rest.length === 0) return `${lead} ${today ? '' : `on ${longDay(first, now, zone)} `}at ${firstClock}${ending}.`;
  const day = today ? '' : `on ${runDay(first, now, zone)} `;
  const steady = rest.every((run) => clock(wallTime(run, zone)) === firstClock);
  const later = rest.map((run, i) => {
    const at = clock(wallTime(run, zone));
    if (daysBetween(runs[i], run, zone) === 0) return at;
    return steady ? runDay(run, now, zone) : `${runDay(run, now, zone)} at ${at}`;
  });
  return `${lead} ${day}at ${firstClock}${ending}. Then ${joinWords(later)}.`;
}
