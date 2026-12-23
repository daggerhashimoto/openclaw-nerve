/** What stands on the ruler: a tick per turn, and shorter marks that hint at how long each turn is. */

export interface RulerTurn {
  key: string;
  /** Height on the page in design pixels; estimated for a turn that is not on it. */
  height: number;
}

export interface RulerTick {
  key: string;
  marks: number;
}

export const MOST_TICKS = 40;
const MOST_MARKS = 14;
/** A mark for every two lines of text, beyond the space around a turn. */
const LINES = 52;
const AROUND = 78;
const TICK_HIGH = 13;
const MARK_HIGH = 7;

export function marksFor(height: number): number {
  return Math.max(1, Math.min(MOST_MARKS, Math.floor((height - AROUND) / LINES)));
}

/**
 * Up to 40 ticks around the turn in view, in the room there is. When they do not fit with all their marks,
 * every turn gives up the same share of its marks, and only then do ticks at the far end go.
 */
export function rulerTicks(turns: readonly RulerTurn[], here: number, room: number): RulerTick[] {
  const most = Math.max(1, Math.min(MOST_TICKS, turns.length, Math.floor(room / TICK_HIGH)));
  const from = Math.max(0, Math.min(turns.length - most, here - Math.floor(most / 2)));
  const shown = turns.slice(from, from + most).map(({ key, height }) => ({ key, marks: marksFor(height) }));
  const marks = shown.reduce((sum, tick) => sum + tick.marks, 0);
  const left = Math.max(0, room - shown.length * TICK_HIGH);
  const share = marks * MARK_HIGH <= left ? 1 : left / (marks * MARK_HIGH);
  return share === 1 ? shown : shown.map((tick) => ({ ...tick, marks: Math.floor(tick.marks * share) }));
}
