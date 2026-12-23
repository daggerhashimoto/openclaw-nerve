const KEY = 28;
const GAP = 4;
/** "All" in its key. */
const ALL = 36;

/**
 * How many of `count` agent keys stand in `room` design pixels. When not all do, one place is kept
 * for the key that opens the rest.
 */
export function keysThatFit(count: number, room: number, all: boolean): number {
  if (room === Infinity) return count;
  const left = room - (all ? ALL + GAP : 0) + GAP;
  const places = Math.max(1, Math.floor(left / (KEY + GAP)));
  return count <= places ? count : places - 1;
}
