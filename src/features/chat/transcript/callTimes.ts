/**
 * How long tool calls took, for those that were watched while they ran.
 *
 * History keeps no time per call. What the live frames said is kept here for as long as the page is
 * open, so a finished turn can still show it. Some providers number the calls of every reply from 0
 * again, so one id can stand for several calls; the one that ran nearest to the row's own time is meant.
 */

export interface CallTime {
  startedAt: number;
  endedAt?: number;
}

const MOST_KEPT = 2000;
/** An id at least this long is not used twice. */
const UNIQUE_FROM = 12;
/** A row is written just before its call starts. Further apart than this, it is another call's time. */
const NEAR_MS = 10 * 60_000;

const times = new Map<string, CallTime[]>();

function keep(id: string, list: CallTime[]) {
  // The id moves to the end, so that the ones nobody spoke of for longest go first.
  times.delete(id);
  times.set(id, list);
  while (times.size > MOST_KEPT) times.delete(times.keys().next().value as string);
}

export function noteCallStarted(id: string, startedAt: number) {
  const list = times.get(id) ?? [];
  const last = list[list.length - 1];
  // Started again while it runs (its arguments arrived late), or told of twice: one call.
  if (last && (last.endedAt === undefined || startedAt <= last.endedAt)) return;
  keep(id, [...list, { startedAt }]);
}

export function noteCallEnded(id: string, endedAt: number) {
  const list = times.get(id);
  const last = list?.[list.length - 1];
  if (!list || !last || last.endedAt !== undefined || endedAt < last.startedAt) return;
  keep(id, [...list.slice(0, -1), { ...last, endedAt }]);
}

export function noteCalls(entries: readonly { id: string; startedAt: number; completedAt?: number }[]) {
  for (const { id, startedAt, completedAt } of entries) {
    noteCallStarted(id, startedAt);
    if (completedAt !== undefined) noteCallEnded(id, completedAt);
  }
}

/** When a call ran, if it was watched. `near` is the time of its row, for ids that come again. */
export function timeOfCall(id: string | undefined, near: number): CallTime | undefined {
  const list = id ? times.get(id) : undefined;
  if (!id || !list) return undefined;
  if (id.length >= UNIQUE_FROM) return list[list.length - 1];
  const apart = (time: CallTime) => Math.abs(time.startedAt - near);
  const nearest = list.reduce((best, time) => (apart(time) < apart(best) ? time : best));
  return apart(nearest) <= NEAR_MS ? nearest : undefined;
}

export function forgetCallTimes() {
  times.clear();
}
