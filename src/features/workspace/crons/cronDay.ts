/**
 * One day of a cron, as 48 cells of half an hour: which mark each cell shows, where the scale has
 * its hours, and which run is nearest to a point.
 *
 * A cell is a place on the reader's clock, taken at the time of the run. So 08:00 stands under 08
 * also on the days when the clocks change.
 *
 * A failure is red while the cron stands failed. Once a later run went well it is history: as high as
 * before, so the day still tells it, and grey.
 */

import { runLabel, wallTime } from '../schedule';
import type { CronRunEntry } from '../cronReceipts';
import { runKind, startOfRun, type RunKind } from './cronRun';

export const CELLS = 48;

export type CellMark = 'live' | 'failed' | 'recovered' | 'needs' | 'ran' | 'skipped' | 'planned';

/** Where several runs share a cell, the first of these shows. */
const ORDER: readonly CellMark[] = ['live', 'failed', 'recovered', 'needs', 'ran', 'skipped', 'planned'];

const MARK: Record<RunKind, CellMark> = {
  failed: 'failed', needs: 'needs', skipped: 'skipped', ran: 'ran', quiet: 'ran', lost: 'ran', record: 'ran',
};

/** After the time, where a run of the lane is named. A run that went well needs no word. */
const NAMED: Record<RunKind, string> = {
  failed: ' failed', needs: ', needs you', skipped: ' skipped', lost: ', not delivered', quiet: '', record: '', ran: '',
};

export interface DayRun {
  at: number;
  cell: number;
  mark: CellMark;
  /** "10:15 failed", "16:00 to come". */
  name: string;
}

/** Marks that touch and are alike are one. */
export interface LaneMark {
  mark: CellMark;
  at: number;
  size: number;
}

/** How many half hours after midnight an instant is, by the clock. */
export function placeInDay(instant: number, zone: string): number {
  const { hour, minute, second } = wallTime(instant, zone);
  return ((hour * 60 + minute) * 60 + second) / 1800;
}

const clockOf = (instant: number, zone: string) => runLabel(instant, instant, zone);

/** When the last run began that did not fail. What failed before it has been made up for. */
function lastGoodRun(runs: readonly CronRunEntry[]): number {
  return Math.max(-Infinity, ...runs.filter((run) => !['failed', 'skipped', 'record'].includes(runKind(run))).map(startOfRun));
}

export function dayRuns({ runs, failing, runningAt, planned, day, zone }: {
  runs: readonly CronRunEntry[];
  /** The cron stands failed. */
  failing: boolean;
  runningAt: number | undefined;
  planned: readonly number[];
  day: { start: number; end: number };
  zone: string;
}): DayRun[] {
  const good = lastGoodRun(runs);
  const markOf = (kind: RunKind, at: number) => (kind === 'failed' && (!failing || at < good) ? 'recovered' : MARK[kind]);
  const inDay = (at: number) => at >= day.start && at < day.end;
  const place = (at: number, mark: CellMark, word: string): DayRun => ({ at, mark, cell: Math.floor(placeInDay(at, zone)), name: clockOf(at, zone) + word });
  return [
    ...runs.map((run) => ({ at: startOfRun(run), kind: runKind(run) })).filter(({ at }) => inDay(at)).map(({ at, kind }) => place(at, markOf(kind, at), NAMED[kind])),
    ...(runningAt !== undefined && inDay(runningAt) ? [place(runningAt, 'live', ', running')] : []),
    ...planned.filter(inDay).map((at) => place(at, 'planned', ' to come')),
  ];
}

export function laneMarks(runs: readonly DayRun[]): LaneMark[] {
  const cells: (CellMark | undefined)[] = [];
  for (const { cell, mark } of runs) {
    const there = cells[cell];
    if (there === undefined || ORDER.indexOf(mark) < ORDER.indexOf(there)) cells[cell] = mark;
  }
  const marks: LaneMark[] = [];
  for (let at = 0; at < CELLS; at += 1) {
    const mark = cells[at];
    if (!mark) continue;
    const last = marks[marks.length - 1];
    if (last && last.mark === mark && last.at + last.size === at) last.size += 1;
    else marks.push({ mark, at, size: 1 });
  }
  return marks;
}

/** From a run to the point that names it, at most. In design pixels. */
const NEAR = 14;

/** The run nearest to a point of the lane, `x` in design pixels from its start. */
export function nearestRun(runs: readonly DayRun[], x: number, width: number): { run: DayRun; x: number } | null {
  let best: { run: DayRun; x: number } | null = null;
  let near = NEAR;
  for (const run of runs) {
    const middle = ((run.cell + 0.5) / CELLS) * width;
    const away = Math.abs(middle - x);
    // The mark that shows is the one that is named
    if (away < near || (best && away === near && best.run.cell === run.cell && ORDER.indexOf(run.mark) < ORDER.indexOf(best.run.mark))) {
      near = away;
      best = { run, x: middle };
    }
  }
  return best;
}

/** How far the time now keeps the hours of the scale away, in cells. The first and the last hour reach inwards. */
const CLEAR = 4.6;
const CLEAR_AT_ENDS = 6.6;

/** The hours of the scale that do not touch the time now. `now` is its place, or null on another day. */
export function scaleHours(now: number | null): { hour: string; at: number }[] {
  return [0, 12, 24, 36, 48]
    .filter((at) => now === null || Math.abs(at - now) > (at % CELLS === 0 ? CLEAR_AT_ENDS : CLEAR))
    .map((at) => ({ hour: String(at / 2).padStart(2, '0'), at }));
}

/** How many empty cells to draw when a time ends the lane, set in mono of 12 with 8 before it. */
export function cellsBefore(label: string): number {
  return label ? CELLS - Math.ceil((label.length * 7.2 + 8) / 6) : CELLS;
}
