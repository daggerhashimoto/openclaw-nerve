/**
 * When a schedule runs: the runs between two times, the next few, and the ones still to come of a job
 * the gateway has.
 *
 * A cron expression is read on the clock of its own zone, so a clock change moves the instant and not
 * the time of day. A time that the clocks jump over has no run that day, and a time they show twice
 * runs once, the first time. That is how the gateway counts.
 *
 * It lists times only. Whether a run took place is in the run history (`cronReceipts.ts`), and what
 * the gateway plans is its own `nextRun`, which `runsToCome` puts before everything worked out here.
 */

import type { CronJob } from '../hooks/useCrons';
import { daysInMonth, readExpression, runsOnDay, type CronExpression } from './cronExpression';
import { DAY_MS, instantOfWall, isTimeZone, offsetsAround, wallMs, wallTimeOf } from './zonedTime';

/** A schedule by the clock, in the shape the gateway keeps it. A cron without `tz` follows the server's zone. */
export type Schedule =
  | { kind: 'cron'; expr: string; tz?: string; staggerMs?: number }
  | { kind: 'every'; everyMs: number; anchorMs?: number }
  | { kind: 'at'; at: string };

/** Enough for a day with a run every minute, and short of filling the memory with one every second. */
const MOST_RUNS = 5000;
/** The calendar repeats after this, so an expression without a match by then never has one. */
const CALENDAR_YEARS = 400;

/** The schedule of a job. Null for one that waits for something else than the clock. */
export function scheduleOfJob(
  job: Pick<CronJob, 'scheduleKind' | 'schedule' | 'scheduleTz' | 'everyMs' | 'anchorMs' | 'staggerMs' | 'at'>,
): Schedule | null {
  if (job.scheduleKind === 'cron' && job.schedule) {
    const tz = job.scheduleTz?.trim();
    return { kind: 'cron', expr: job.schedule, ...(tz ? { tz } : {}), ...(job.staggerMs === undefined ? {} : { staggerMs: job.staggerMs }) };
  }
  if (job.scheduleKind === 'every' && job.everyMs) {
    return { kind: 'every', everyMs: job.everyMs, ...(job.anchorMs === undefined ? {} : { anchorMs: job.anchorMs }) };
  }
  if (job.scheduleKind === 'at' && job.at) return { kind: 'at', at: job.at };
  return null;
}

/**
 * The instant of a one-time schedule, as the gateway reads it: an ISO time, which is UTC when it names
 * no offset, or milliseconds written as digits.
 */
export function instantOfAt(at: string): number | null {
  const text = at.trim();
  if (/^\d+$/.test(text)) {
    const instant = Number(text);
    return instant > 0 && !Number.isNaN(new Date(instant).getTime()) ? instant : null;
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?([Zz]|[+-]\d{2}:?\d{2})?)?$/.exec(text);
  if (!match || Number(match[3]) < 1 || Number(match[3]) > daysInMonth(Number(match[1]), Number(match[2]))) return null;
  const instant = Date.parse(match[4] || !/[Tt]/.test(text) ? text : `${text}Z`);
  return Number.isNaN(instant) ? null : instant;
}

/** Midnights, as the wall shows them, of the days on which an expression runs. */
function* daysFrom(cron: CronExpression, wall: number): Generator<number> {
  const first = wallTimeOf(wall);
  const lastYear = cron.years === null ? first.year + CALENDAR_YEARS : Math.max(...cron.years);
  for (let year = first.year; year <= lastYear; year++) {
    if (cron.years !== null && !cron.years.includes(year)) continue;
    for (const month of cron.months) {
      if (year === first.year && month < first.month) continue;
      const length = daysInMonth(year, month);
      for (let date = year === first.year && month === first.month ? first.day : 1; date <= length; date++) {
        if (runsOnDay(cron, year, month, date)) yield Date.UTC(year, month - 1, date);
      }
    }
  }
}

/** The runs of an expression from an instant on, in order. */
function* cronRunsFrom(cron: CronExpression, zone: string, from: number): Generator<number> {
  for (const day of daysFrom(cron, wallMs(from, zone))) {
    const offsets = offsetsAround(day, DAY_MS, zone);
    for (const hour of cron.hours) {
      for (const minute of cron.minutes) {
        for (const second of cron.seconds) {
          const wall = day + ((hour * 60 + minute) * 60 + second) * 1000;
          const run = offsets.length === 1 ? wall - offsets[0] : instantOfWall(wall, zone, offsets);
          if (run !== null && run >= from) yield run;
        }
      }
    }
  }
}

function* intervalRunsFrom(everyMs: number, anchorMs: number, from: number): Generator<number> {
  const every = Math.floor(everyMs);
  const anchor = Math.floor(anchorMs);
  if (!(every >= 1) || !(anchor >= 0)) return;
  for (let step = Math.max(0, Math.ceil((from - anchor) / every)); ; step++) yield anchor + step * every;
}

function* runsFrom(schedule: Schedule, from: number, serverZone: string, anchor: number | undefined): Generator<number> {
  if (schedule.kind === 'at') {
    const run = instantOfAt(schedule.at);
    if (run !== null && run >= from) yield run;
  } else if (schedule.kind === 'every') {
    const start = schedule.anchorMs ?? anchor;
    if (start !== undefined) yield* intervalRunsFrom(schedule.everyMs, start, from);
  } else {
    const zone = schedule.tz?.trim() || serverZone;
    const { cron } = readExpression(schedule.expr);
    if (cron && isTimeZone(zone)) yield* cronRunsFrom(cron, zone, from);
  }
}

/**
 * The runs from one time up to, and not including, another. Empty also when the expression or its zone
 * cannot be read here, and for an interval that does not say from when it counts.
 */
export function runsBetween(schedule: Schedule, from: number, to: number, serverZone: string, limit = MOST_RUNS): number[] {
  const runs: number[] = [];
  for (const run of runsFrom(schedule, from, serverZone, undefined)) {
    if (run >= to || runs.length >= limit) break;
    runs.push(run);
  }
  return runs;
}

/**
 * The next runs after an instant, fewer than `count` when there are no more. An interval without an
 * anchor counts from that instant, as the gateway does with a new job.
 */
export function nextRuns(schedule: Schedule, after: number, count: number, serverZone: string): number[] {
  const runs: number[] = [];
  if (count < 1) return runs;
  for (const run of runsFrom(schedule, Math.floor(after) + 1, serverZone, Math.floor(after))) {
    runs.push(run);
    if (runs.length >= count) break;
  }
  return runs;
}

export interface RunsToCome {
  runs: number[];
  /** False when the gateway plans something else than the schedule says: then only its own next run is listed. */
  agrees: boolean;
}

/**
 * The runs still to come of a job between two times, from the gateway's own next run on.
 *
 * The gateway has the last word, so its time comes first and the others only follow while it is one that
 * the schedule leads to. Two of its habits are no disagreement. It spreads the starts of some crons:
 * all runs of such a job come the same few minutes late, up to `staggerMs`. And it counts an interval
 * from the start of the last run, so the runs of an interval follow its next run and not the anchor.
 */
export function runsToCome(
  schedule: Schedule | null,
  job: { nextRun: number | undefined; now: number; serverZone: string },
  from: number, to: number, limit = MOST_RUNS,
): RunsToCome {
  const { nextRun, now, serverZone } = job;
  if (nextRun === undefined) return { runs: [], agrees: true };
  const only = (agrees: boolean) => ({ runs: nextRun >= from && nextRun < to ? [nextRun] : [], agrees });
  if (!schedule) return only(true);
  if (schedule.kind === 'at') return only(instantOfAt(schedule.at) === nextRun);
  if (schedule.kind === 'every') {
    const planned = nextRun - now <= schedule.everyMs || nextRun === schedule.anchorMs;
    return planned
      ? { runs: runsBetween({ kind: 'every', everyMs: schedule.everyMs, anchorMs: nextRun }, Math.max(from, nextRun), to, serverZone, limit), agrees: true }
      : only(false);
  }

  const spread = Math.max(1, schedule.staggerMs ?? 0);
  // The list may be older than its next run, by up to one reload.
  const asOf = Math.min(now, nextRun - 1);
  // The late start is the same for every run, so it is known once the time it belongs to is.
  const base = runsBetween(schedule, nextRun - spread + 1, nextRun + 1, serverZone).reverse().find(
    (run) => nextRuns(schedule, asOf - (nextRun - run), 1, serverZone)[0] === run,
  );
  if (base === undefined) return only(false);
  const late = nextRun - base;
  return { runs: runsBetween(schedule, Math.max(from, nextRun) - late, to - late, serverZone, limit).map((run) => run + late), agrees: true };
}
