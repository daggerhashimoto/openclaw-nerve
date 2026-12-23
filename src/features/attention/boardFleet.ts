/**
 * The board's counts for the top bar, so its words say what the Desk's heading says on every
 * view. While the Desk is on screen it publishes the counts its heading shows. When it leaves, the
 * last of them stand until the background reader ({@link ./BoardFleetReader}) has read the board
 * again, and that reader keeps them current for as long as another view is open. Before either
 * has answered (the first moments after a load) there is nothing here, and the top bar counts the
 * fleet by agent (paneState `fleetCounts`).
 */

import { useSyncExternalStore } from 'react';
import type { FleetCounts } from '@/lib/paneState';

/** The Desk's own counts, while it is on screen. */
let desk: FleetCounts | null = null;
/** The counts as last read off screen, or the Desk's last when it left and nothing newer came. */
let background: FleetCounts | null = null;
const listeners = new Set<() => void>();

function same(a: FleetCounts | null, b: FleetCounts | null): boolean {
  if (a === null || b === null) return a === b;
  return a.total === b.total && a.running === b.running && a.waiting === b.waiting && a.failed === b.failed && a.known === b.known;
}

function current(): FleetCounts | null {
  return desk ?? background;
}

function commit(nextDesk: FleetCounts | null, nextBackground: FleetCounts | null): void {
  const before = current();
  desk = nextDesk;
  background = nextBackground;
  if (same(before, current())) return;
  for (const listener of listeners) listener();
}

/** The Desk's counts while it is on screen; null when it leaves, and its last counts stand. */
export function publishBoardFleet(counts: FleetCounts | null): void {
  if (counts === null) commit(null, desk ?? background);
  else commit(same(desk, counts) ? desk : counts, background);
}

/** The counts read while the Desk is off screen. They show only while it is. */
export function publishBackgroundFleet(counts: FleetCounts): void {
  commit(desk, same(background, counts) ? background : counts);
}

/** Forget everything (tests). */
export function resetBoardFleet(): void {
  commit(null, null);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The board's counts: the Desk's while it is on screen, else the last read; null before any. */
export function useBoardFleet(): FleetCounts | null {
  return useSyncExternalStore(subscribe, current, () => null);
}
