import { useSyncExternalStore } from 'react';
import { formatRunningClock } from '@/lib/timeWords';

// One tick a second for every clock on the page, so they all turn over at once.
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;
let second = Math.floor(Date.now() / 1000);

function tick() {
  second = Math.floor(Date.now() / 1000);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  timer ??= setInterval(tick, 1000);
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    clearInterval(timer);
    timer = undefined;
  };
}

function now(): number {
  // Nobody ticked while no clock was on the page
  if (!timer) second = Math.floor(Date.now() / 1000);
  return second;
}

const never = () => () => {};

/** How long something has been under way, counting. With `until` it stands still at that moment. */
export function RowClock({ since, until }: { since: number; until?: number | null }) {
  const current = useSyncExternalStore(until == null ? subscribe : never, now, now) * 1000;
  // The tick is a whole second and can lie a moment before the start
  const passed = Math.max(0, (until ?? current) - Math.floor(since / 1000) * 1000);
  return <span className="tabular">{formatRunningClock(passed)}</span>;
}
