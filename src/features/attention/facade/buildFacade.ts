/**
 * The facade: the fleet read as a building at night. One row per agent, one cell per hour of
 * the working day (it starts at 04:00), and each cell lit by what that hour holds (DESIGN.md, Facade). Pure: every time comes
 * from the input.
 *
 * A cell's state, strongest first:
 * - failing: an item that is still failing arose in that hour (red);
 * - waiting: an item still waiting on the operator arose in that hour (Cantaloupe);
 * - live: the current hour, while the agent works (the live blue);
 * - nodata: no work was counted and the hour is before what the agent's transcripts cover, or
 *   they could not be read;
 * - worked: the agent did work in that hour (a dark pane);
 * - quiet: nothing ran (no pane, only the ruler's tick).
 *
 * Items that arose before the first hour shown take the first cell, so a row never reads dark
 * while something of it still waits or fails. Waiting and failing items with no agent sit on an
 * "Unassigned" row. When nothing fails or waits the facade goes dark (lights out): no cell is
 * warm or red, whatever the entries say.
 */

import type { AgentLine } from '../buildAgents';
import type { BoardEntry } from '../buildBoard';

export const HOUR_MS = 3_600_000;
/** The desk shows the day from 06:00 (a clock hour), or from the first hour anyone worked when that is earlier. */
export const DESK_FIRST_HOUR = 6;
/** Phones show the last six hours, so a row fits on one line beside the agent's name. */
export const PHONE_HOURS = 6;

export type CellState = 'failing' | 'waiting' | 'live' | 'nodata' | 'worked' | 'quiet';

/** One agent's work by hour from the day's start, from GET /api/attention/activity. */
export interface AgentActivity {
  agentId: string;
  hours: number[];
  /** Hours before this time are unknown (a transcript was cut off or could not be read). */
  coveredFrom: number | null;
}

export interface FacadeCell {
  /** Hours since the day started. */
  hour: number;
  /** When the hour starts. */
  at: number;
  state: CellState;
  worked: boolean;
  failing: number;
  waiting: number;
}

export interface FacadeRow {
  key: string;
  agentId?: string;
  name: string;
  /** What the agent is doing now: the Agents line the row ends with. */
  line?: AgentLine;
  cells: FacadeCell[];
}

export interface Facade {
  /** The hours shown, in hours since the day started. */
  hours: number[];
  /** The first hour shown, as a clock ("06:00"), for its spoken label. */
  firstClock: string;
  /** Ruler labels: the clock hour of every third hour ("06", "09"). */
  labels: Array<{ hour: number; text: string }>;
  rows: FacadeRow[];
  /** Where the operator last looked, in cells from the first one shown; null when out of view. */
  notch: { cells: number; at: number } | null;
  /** Nothing fails or waits: every cell is dark or quiet. */
  lightsOut: boolean;
}

export interface FacadeInput {
  now: number;
  dayStart: number;
  lastLook: number | null;
  /** Null until the route has answered once: every hour reads as no data. */
  activity: AgentActivity[] | null;
  /** The board's entries still on the board (the caller leaves out what waits in an undo window). */
  entries: readonly BoardEntry[];
  agents: readonly AgentLine[];
  /** The heading's counts; lights out when both are zero. */
  counts: { failing: number; waiting: number };
  span: 'desk' | 'phone';
  agentNames?: ReadonlyMap<string, string>;
}

const UNASSIGNED = 'Unassigned';

function hourOf(at: number, dayStart: number): number {
  return Math.floor((at - dayStart) / HOUR_MS);
}

function clockLabel(at: number): string {
  return String(new Date(at).getHours()).padStart(2, '0');
}

export function buildFacade(input: FacadeInput): Facade {
  const { now, dayStart, activity, entries, agents, counts, span } = input;
  const current = Math.min(23, Math.max(0, hourOf(now, dayStart)));
  const lightsOut = counts.failing === 0 && counts.waiting === 0;
  const byAgent = new Map((activity ?? []).map((row) => [row.agentId, row] as const));

  // The window: the last eight hours on a phone; at the desk from 06:00 or the first busy hour.
  let first: number;
  if (span === 'phone') {
    first = Math.max(0, current - (PHONE_HOURS - 1));
  } else {
    // The day starts at 04:00, so 06:00 is two cells in; the first hour anyone worked can be earlier.
    const startClock = new Date(dayStart).getHours();
    let earliest = Math.max(0, (DESK_FIRST_HOUR - startClock + 24) % 24);
    for (const row of activity ?? []) {
      const index = row.hours.findIndex((count) => count > 0);
      if (index >= 0) earliest = Math.min(earliest, index);
    }
    first = Math.min(earliest, current);
  }
  const hours = Array.from({ length: current - first + 1 }, (_, index) => first + index);
  const place = (at: number) => Math.min(current, Math.max(first, hourOf(at, dayStart)));

  // Lit items by agent and hour. Lights out leaves them all dark.
  const marks = new Map<string, Map<number, { failing: number; waiting: number }>>();
  if (!lightsOut) {
    for (const entry of entries) {
      if (entry.lane !== 'failing' && entry.lane !== 'waiting') continue;
      const agent = entry.agentId ?? UNASSIGNED;
      const hour = place(entry.at);
      const row = marks.get(agent) ?? new Map<number, { failing: number; waiting: number }>();
      const mark = row.get(hour) ?? { failing: 0, waiting: 0 };
      if (entry.lane === 'failing') mark.failing += 1;
      else mark.waiting += 1;
      row.set(hour, mark);
      marks.set(agent, row);
    }
  }

  const cellsFor = (agentId: string | undefined, working: boolean): FacadeCell[] => {
    const own = agentId ? byAgent.get(agentId) : undefined;
    const lit = marks.get(agentId ?? UNASSIGNED);
    const boundary = own?.coveredFrom != null ? hourOf(own.coveredFrom, dayStart) : null;
    return hours.map((hour) => {
      const count = own?.hours[hour] ?? 0;
      const worked = count > 0;
      const mark = lit?.get(hour) ?? { failing: 0, waiting: 0 };
      // Before the route answers nothing is known; an agent it does not list ran nothing today.
      // Before a cut-off an hour with no work counted is unknown, but work that was counted there
      // (by another of the agent's sessions) is real and shows.
      const unknown = activity === null
        ? agentId !== undefined
        : boundary !== null && hour <= boundary && !worked;
      let state: CellState;
      if (mark.failing > 0) state = 'failing';
      else if (mark.waiting > 0) state = 'waiting';
      else if (working && hour === current) state = 'live';
      else if (unknown) state = 'nodata';
      else state = worked ? 'worked' : 'quiet';
      return { hour, at: dayStart + hour * HOUR_MS, state, worked, failing: mark.failing, waiting: mark.waiting };
    });
  };

  const rows: FacadeRow[] = [];
  const placed = new Set<string>();
  for (const line of agents) {
    const key = line.agentId ?? UNASSIGNED;
    placed.add(key);
    rows.push({ key, agentId: line.agentId, name: line.name, line, cells: cellsFor(line.agentId, line.state === 'working') });
  }
  // Agents that worked today with no line of their own (no main session in the list).
  for (const row of activity ?? []) {
    if (placed.has(row.agentId) || !row.hours.some((count) => count > 0)) continue;
    placed.add(row.agentId);
    rows.push({ key: row.agentId, agentId: row.agentId, name: input.agentNames?.get(row.agentId) ?? row.agentId, cells: cellsFor(row.agentId, false) });
  }
  // Lit items whose agent has no row yet, and items with no agent at all.
  for (const agent of marks.keys()) {
    if (placed.has(agent)) continue;
    placed.add(agent);
    const agentId = agent === UNASSIGNED ? undefined : agent;
    rows.push({ key: agent, agentId, name: agentId ? input.agentNames?.get(agentId) ?? agentId : UNASSIGNED, cells: cellsFor(agentId, false) });
  }

  const windowStart = dayStart + first * HOUR_MS;
  const lastLook = input.lastLook;
  const notch = lastLook !== null && lastLook >= windowStart && lastLook <= now
    ? { cells: (lastLook - windowStart) / HOUR_MS, at: lastLook }
    : null;

  return {
    hours,
    firstClock: `${clockLabel(dayStart + first * HOUR_MS)}:00`,
    labels: hours.filter((hour) => (hour + new Date(dayStart).getHours()) % 3 === 0)
      .map((hour) => ({ hour, text: clockLabel(dayStart + hour * HOUR_MS) })),
    rows,
    notch,
    lightsOut,
  };
}

/** The cell's state in words, for its label: "worked, 1 waiting". */
export function cellWords(cell: FacadeCell): string {
  const parts: string[] = [];
  if (cell.state === 'live') parts.push('working now');
  else if (cell.state === 'nodata') parts.push('no data');
  else if (cell.worked) parts.push('worked');
  if (cell.failing > 0) parts.push(`${cell.failing} failing`);
  if (cell.waiting > 0) parts.push(`${cell.waiting} waiting`);
  if (parts.length === 0) parts.push('quiet');
  return parts.join(', ');
}
