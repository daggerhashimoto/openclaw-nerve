/**
 * Clocks on the wall: which date and time a place shows at an instant, and the way back.
 *
 * The browser's own dates know one zone, the reader's. A cron follows its own zone or the server's,
 * so every function here takes the zone by its name (`Europe/Istanbul`). Clock changes are read from
 * the browser's time zone data, at the instant they matter.
 *
 * It does not say how long something takes or how to write a time; those words are in
 * `scheduleWords.ts` and in the shared formatting.
 */

export interface WallTime {
  year: number;
  /** 1 to 12. */
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** 0 is Sunday. */
  weekday: number;
}

export const DAY_MS = 86_400_000;
/** No place is further from UTC than this, on either side. */
const WIDEST_OFFSET_MS = 15 * 3_600_000;

const formatters = new Map<string, Intl.DateTimeFormat | null>();

function formatterFor(zone: string): Intl.DateTimeFormat | null {
  let formatter = formatters.get(zone);
  if (formatter === undefined) {
    try {
      formatter = new Intl.DateTimeFormat('en-US-u-ca-gregory-nu-latn', {
        timeZone: zone, hourCycle: 'h23',
        year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
      });
    } catch {
      formatter = null;
    }
    formatters.set(zone, formatter);
  }
  return formatter;
}

/** Whether this browser knows the zone. A cron made elsewhere may name one it does not. */
export function isTimeZone(zone: string): boolean {
  return zone !== '' && formatterFor(zone) !== null;
}

/** The zone the reader's own clock follows. */
export function readerTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/**
 * What the wall shows, written as if it were UTC. Two such numbers can be compared and subtracted,
 * and a day is always 24 hours long.
 */
export function wallMs(instant: number, zone: string): number {
  const formatter = formatterFor(zone);
  if (!formatter) throw new RangeError(`Unknown time zone: ${zone}`);
  const parts: Partial<Record<Intl.DateTimeFormatPartTypes, number>> = {};
  for (const { type, value } of formatter.formatToParts(instant)) parts[type] = Number(value);
  return Date.UTC(parts.year ?? 0, (parts.month ?? 1) - 1, parts.day, parts.hour, parts.minute, parts.second);
}

export function wallTimeOf(wall: number): WallTime {
  const date = new Date(wall);
  return {
    year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(),
    hour: date.getUTCHours(), minute: date.getUTCMinutes(), second: date.getUTCSeconds(), weekday: date.getUTCDay(),
  };
}

export function wallTime(instant: number, zone: string): WallTime {
  return wallTimeOf(wallMs(instant, zone));
}

/** How far the wall is ahead of UTC at an instant. */
export function offsetAt(instant: number, zone: string): number {
  return wallMs(instant, zone) - Math.floor(instant / 1000) * 1000;
}

/** The offsets a day's wall times can have: one, or two when the clocks change around it. */
export function offsetsAround(wall: number, span: number, zone: string): number[] {
  const before = offsetAt(wall - WIDEST_OFFSET_MS, zone);
  const after = offsetAt(wall + span + WIDEST_OFFSET_MS, zone);
  return before === after ? [before] : [before, after];
}

/**
 * The first instant at which the wall shows this time. Null when the clocks jump over it. When they go
 * back and show it twice, the first one counts, as in the gateway.
 */
export function instantOfWall(wall: number, zone: string, offsets = offsetsAround(wall, 0, zone)): number | null {
  const found = offsets.map((offset) => wall - offset).filter((instant) => wallMs(instant, zone) === wall);
  return found.length > 0 ? Math.min(...found) : null;
}

/** The first instant at which the wall shows this time or a later one. */
function instantFromWall(wall: number, zone: string): number {
  const offsets = offsetsAround(wall, 0, zone);
  const exact = instantOfWall(wall, zone, offsets);
  if (exact !== null) return exact;
  let low = Math.floor((wall - Math.max(...offsets)) / 1000);
  let high = Math.ceil((wall - Math.min(...offsets)) / 1000);
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (wallMs(middle * 1000, zone) >= wall) high = middle;
    else low = middle;
  }
  return high * 1000;
}

/** Midnight of the day an instant falls on, as {@link wallMs} writes it. */
export function wallDay(instant: number, zone: string): number {
  return Math.floor(wallMs(instant, zone) / DAY_MS) * DAY_MS;
}

/** Whole days on the calendar from one instant to another; 1 is tomorrow, also after a night with a clock change. */
export function daysBetween(from: number, to: number, zone: string): number {
  return (wallDay(to, zone) - wallDay(from, zone)) / DAY_MS;
}

/**
 * The day an instant falls on, from its first moment up to the next day's; `shift` days later. It is
 * 23 or 25 hours long when the clocks change.
 */
export function dayRange(instant: number, zone: string, shift = 0): { start: number; end: number } {
  const day = wallDay(instant, zone) + shift * DAY_MS;
  return { start: instantFromWall(day, zone), end: instantFromWall(day + DAY_MS, zone) };
}
