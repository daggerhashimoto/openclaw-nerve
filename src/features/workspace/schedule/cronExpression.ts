/**
 * Reads a cron expression the way the OpenClaw gateway does, and says what is wrong with one.
 *
 * The gateway reads expressions with the library `croner`. This follows its rules, also where they
 * surprise: five parts, or six with the seconds first, or seven with the year last; `@daily` and its
 * kin; names of days and months; `L`, `W`, `#` and `+`; and `?`, which stands for every value but,
 * unlike `*`, does not leave the choice of the day to the other part.
 *
 * It does not know about time zones or lists of runs (`runs.ts`), nor does it have the last word: the
 * gateway may read a form that this cannot. So `blocks` is set only for what no gateway could take.
 */

export type CronPartName = 'second' | 'minute' | 'hour' | 'date' | 'month' | 'weekday' | 'year';

/** On which of a month's days of one name it runs. */
export interface WeekdayRule {
  every: boolean;
  /** The first to the fifth of the month. */
  nth: readonly number[];
  last: boolean;
}

export interface CronExpression {
  seconds: readonly number[];
  minutes: readonly number[];
  hours: readonly number[];
  /** 1 to 31. All of them when the part is `*`. */
  dates: readonly number[];
  /** `L`: the last day of the month. */
  lastDate: boolean;
  /** `LW`: the last Monday to Friday of the month. */
  lastWorkday: boolean;
  /** `15W`: the Monday to Friday nearest to the 15th. */
  nearWorkdays: readonly number[];
  /** 1 to 12. */
  months: readonly number[];
  /** By weekday, 0 for Sunday. */
  weekdays: ReadonlyMap<number, WeekdayRule>;
  /** Null for every year. */
  years: readonly number[] | null;
  /** Which part picks the days. With both a date and a weekday either one counts, unless a `+` asks for both. */
  dayRule: 'date' | 'weekday' | 'either' | 'both';
}

export interface ExpressionPart {
  name: CronPartName;
  text: string;
  /** Set when this part cannot be right. */
  problem: string | null;
}

export interface ReadExpression {
  /** The parts as they were typed. Fewer than five while some are missing, none for `@daily`. */
  parts: ExpressionPart[];
  /** Null when it could not be read. */
  cron: CronExpression | null;
  /** What to say about it, the first thing first. */
  problem: string | null;
  /** Plainly wrong, so there is no point in sending it. Anything else is for the gateway to judge. */
  blocks: boolean;
}

interface Range {
  low: number;
  high: number;
  hint: string;
}

const RANGES: Record<CronPartName, Range> = {
  second: { low: 0, high: 59, hint: 'Use 0 to 59.' },
  minute: { low: 0, high: 59, hint: 'Use 0 to 59.' },
  hour: { low: 0, high: 23, hint: 'Use 0 to 23.' },
  date: { low: 1, high: 31, hint: 'Use 1 to 31.' },
  month: { low: 1, high: 12, hint: 'Use 1 to 12, or jan to dec.' },
  weekday: { low: 0, high: 7, hint: 'Use 0 to 7, or sun to sat.' },
  year: { low: 1, high: 9999, hint: 'Use a year such as 2027.' },
};

const FIVE: CronPartName[] = ['minute', 'hour', 'date', 'month', 'weekday'];
const SIX: CronPartName[] = ['second', ...FIVE];
const SEVEN: CronPartName[] = [...SIX, 'year'];

const NICKNAMES: Record<string, string> = {
  '@yearly': '0 0 1 1 *', '@annually': '0 0 1 1 *', '@monthly': '0 0 1 * *', '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *', '@midnight': '0 0 * * *', '@hourly': '0 * * * *',
};

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** One piece of a part, between two commas, cannot be read. */
class PieceError extends Error {
  readonly outOfRange: boolean;

  constructor(hint: string, outOfRange = false) {
    super(hint);
    this.outOfRange = outOfRange;
  }
}

function withNumbers(text: string, name: CronPartName): string {
  if (name === 'month') return MONTHS.reduce((out, month, i) => out.replaceAll(month, String(i + 1)), text);
  // A range that ends on Sunday ends the week: fri-sun is 5-7.
  if (name === 'weekday') return WEEKDAYS.reduce((out, day, i) => out.replaceAll(day, String(i)), text.replaceAll('-sun', '-7'));
  return text;
}

/** How a range that runs over the end of the hour, the day or the week has to be written. */
function wrapped(from: number, to: number, name: CronPartName): string {
  const { low, high } = RANGES[name];
  // Sunday is both ends of the week.
  const start = name === 'weekday' ? 1 : low;
  const run = (a: number, b: number) => (a === b ? String(a) : `${a}-${b}`);
  return to < start ? run(from, high) : `${run(from, high)},${run(start, to)}`;
}

/** The numbers that a piece without a `#`, `L` or `W` stands for. */
function numbersOf(piece: string, name: CronPartName): number[] {
  const { low, high, hint } = RANGES[name];
  const match = /^(?:(\*)|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(piece);
  if (!match) throw new PieceError(/^\/\d+$/.test(piece) ? `Write *${piece}.` : hint);
  const [, star, first, second, stepText] = match;
  const from = star ? low : Number(first);
  // A weekday has two names for Sunday, and a star counts it once.
  const to = star ? (name === 'weekday' ? 6 : high) : second === undefined ? from : Number(second);
  if (from < low || from > high || to < low || to > high) throw new PieceError(hint, true);
  if (stepText !== undefined && !star && second === undefined) throw new PieceError(`Write ${from}-${name === 'weekday' ? 6 : high}/${stepText}.`);
  if (from > to) throw new PieceError(stepText === undefined ? `Write ${wrapped(from, to, name)}.` : 'Put the smaller number first.');
  // The gateway takes no star with a step for the year.
  if (star && name === 'year') throw new PieceError(hint);
  const step = stepText === undefined ? 1 : Number(stepText);
  const widest = name === 'weekday' ? 7 : high - (low === 0 ? -1 : 0);
  if (step < 1 || step > widest) throw new PieceError(`The step can be 1 to ${widest}.`);
  const numbers: number[] = [];
  for (let n = from; n <= to; n += step) numbers.push(n);
  return numbers;
}

interface Field {
  numbers: Set<number>;
  star: boolean;
  problem: string | null;
  outOfRange: boolean;
}

/** Reads every piece of a part, and keeps the first problem with the words that caused it. */
function readField(name: CronPartName, typed: string, special: (piece: string, field: Field) => boolean): Field {
  const field: Field = { numbers: new Set(), star: typed === '*', problem: null, outOfRange: false };
  // Lower case for names and for the letters L and W. A question mark is a star with other manners.
  const pieces = typed.toLowerCase().replaceAll('?', '*').split(',');
  const typedPieces = typed.split(',');
  pieces.forEach((piece, i) => {
    if (field.problem !== null) return;
    try {
      const text = withNumbers(piece, name);
      if (special(text, field)) return;
      if (text === '') throw new PieceError('Take out the extra comma.');
      if (text === '*' && name === 'year') field.star = true;
      else for (const n of numbersOf(text, name)) field.numbers.add(n);
    } catch (error) {
      if (!(error instanceof PieceError)) throw error;
      const words = piece === '' ? typed : typedPieces[i];
      field.problem = `“${words}” does not work as the ${name}. ${error.message}`;
      field.outOfRange = error.outOfRange;
    }
  });
  return field;
}

const sorted = (numbers: Iterable<number>) => [...numbers].sort((a, b) => a - b);

function missing(count: number): string {
  const names = FIVE.slice(count).map((name) => `the ${name}`);
  const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  return `It needs five parts. ${list.charAt(0).toUpperCase()}${list.slice(1)} ${names.length === 1 ? 'is' : 'are'} missing.`;
}

export function readExpression(text: string): ReadExpression {
  const typed = text.trim();
  if (typed === '') return { parts: [], cron: null, problem: 'Type a schedule, such as 0 8 * * 1-5.', blocks: true };
  if (typed.startsWith('@')) {
    const meaning = NICKNAMES[typed.toLowerCase()];
    if (meaning) return { ...readExpression(meaning), parts: [] };
    return { parts: [], cron: null, problem: `“${typed}” is not a schedule Nerve knows. Use five parts, such as 0 8 * * 1-5.`, blocks: false };
  }

  const words = typed.split(/\s+/);
  const names = words.length <= 5 ? FIVE : words.length === 6 ? SIX : SEVEN;
  const parts: ExpressionPart[] = words.slice(0, 7).map((word, i) => ({ name: names[i], text: word, problem: null }));
  const fields = new Map<CronPartName, Field>();

  let lastDate = false;
  let lastWorkday = false;
  const nearWorkdays = new Set<number>();
  const weekdays = new Map<number, { every: boolean; nth: Set<number>; last: boolean }>();
  let both = false;

  for (const part of parts) {
    let source = part.text;
    if (part.name === 'date') {
      if (source.toUpperCase() === 'LW') {
        lastWorkday = true;
        source = '';
      } else if (/l/i.test(source)) {
        lastDate = true;
        source = source.replace(/l/gi, '');
      }
    }
    if (part.name === 'weekday' && source.startsWith('+')) {
      both = true;
      source = source.slice(1);
    }
    const field = readField(part.name, source, (piece, into) => {
      if (part.name === 'date') {
        if (piece === '' && (lastDate || lastWorkday)) return true;
        const near = /^(\d+)w$/.exec(piece);
        if (!near) return false;
        for (const n of numbersOf(near[1], 'date')) nearWorkdays.add(n);
        return true;
      }
      if (part.name !== 'weekday' || piece === '') return false;
      const which = /^(.*?)(?:#(.*)|(l))$/.exec(piece);
      const nth = which?.[2] ?? which?.[3];
      if (nth !== undefined && nth !== 'l' && !/^[1-5]$/.test(nth)) throw new PieceError('After # comes 1 to 5, or L.');
      if (which && which[1] === '*') throw new PieceError(RANGES.weekday.hint);
      for (const n of numbersOf(which ? which[1] : piece, 'weekday')) {
        const day = n % 7;
        into.numbers.add(day);
        const rule = weekdays.get(day) ?? { every: false, nth: new Set<number>(), last: false };
        if (nth === undefined) rule.every = true;
        else if (nth === 'l') rule.last = true;
        else rule.nth.add(Number(nth));
        weekdays.set(day, rule);
      }
      return true;
    });
    part.problem = field.problem === null ? null : source === part.text ? field.problem : field.problem.replace(`“${source}”`, `“${part.text}”`);
    fields.set(part.name, field);
  }

  const wrong = parts.find((part) => part.problem !== null);
  const outOfRange = [...fields.values()].some((field) => field.outOfRange);
  if (words.length < 5) return { parts, cron: null, problem: missing(words.length), blocks: true };
  if (words.length > 7) return { parts, cron: null, problem: `It has ${words.length} parts. Five are enough.`, blocks: false };
  if (wrong) return { parts, cron: null, problem: wrong.problem, blocks: outOfRange };

  const numbers = (name: CronPartName) => sorted(fields.get(name)?.numbers ?? []);
  const anyDate = fields.get('date')?.star === true;
  const anyWeekday = fields.get('weekday')?.star === true;
  const year = fields.get('year');
  return {
    parts,
    problem: null,
    blocks: false,
    cron: {
      seconds: fields.has('second') ? numbers('second') : [0],
      minutes: numbers('minute'),
      hours: numbers('hour'),
      dates: numbers('date'),
      lastDate,
      lastWorkday,
      nearWorkdays: sorted(nearWorkdays),
      months: numbers('month'),
      weekdays: new Map([...weekdays].map(([day, rule]) => [day, { every: rule.every, nth: sorted(rule.nth), last: rule.last }])),
      years: !year || year.star ? null : numbers('year'),
      dayRule: anyWeekday ? 'date' : both ? 'both' : anyDate ? 'weekday' : 'either',
    },
  };
}

// ─── Which days ───

const weekdayOf = (year: number, month: number, date: number) => new Date(Date.UTC(year, month - 1, date)).getUTCDay();

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** The Monday to Friday nearest to a date, without leaving its month. Null when the month has no such date. */
function nearestWorkday(year: number, month: number, date: number): number | null {
  const length = daysInMonth(year, month);
  if (date > length) return null;
  const weekday = weekdayOf(year, month, date);
  if (weekday === 0) return date === length ? date - 2 : date + 1;
  if (weekday === 6) return date === 1 ? date + 2 : date - 1;
  return date;
}

function matchesWeekday(cron: CronExpression, year: number, month: number, date: number): boolean {
  const rule = cron.weekdays.get(weekdayOf(year, month, date));
  if (!rule) return false;
  return rule.every || rule.nth.includes(Math.ceil(date / 7)) || (rule.last && date + 7 > daysInMonth(year, month));
}

function matchesDate(cron: CronExpression, year: number, month: number, date: number): boolean {
  if (cron.dates.includes(date) || cron.nearWorkdays.some((near) => nearestWorkday(year, month, near) === date)) return true;
  const length = daysInMonth(year, month);
  return (cron.lastDate && date === length) || (cron.lastWorkday && date === nearestWorkday(year, month, length));
}

/** Whether it runs on a day. The month is 1 to 12. */
export function runsOnDay(cron: CronExpression, year: number, month: number, date: number): boolean {
  if (!cron.months.includes(month) || (cron.years !== null && !cron.years.includes(year))) return false;
  switch (cron.dayRule) {
    case 'date': return matchesDate(cron, year, month, date);
    case 'weekday': return matchesWeekday(cron, year, month, date);
    case 'either': return matchesDate(cron, year, month, date) || matchesWeekday(cron, year, month, date);
    case 'both': return matchesDate(cron, year, month, date) && matchesWeekday(cron, year, month, date);
  }
}
