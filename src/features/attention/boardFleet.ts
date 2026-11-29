/**
 * The board's counts for the top bar. While the Attention view is on screen it publishes the
 * counts its heading shows, so the top bar's words say the same thing; when it leaves, it
 * withdraws them and the top bar counts the fleet by agent again (paneState `fleetCounts`).
 */

import { useSyncExternalStore } from 'react';
import type { FleetCounts } from '@/lib/paneState';

let current: FleetCounts | null = null;
const listeners = new Set<() => void>();

function same(a: FleetCounts | null, b: FleetCounts | null): boolean {
  if (a === null || b === null) return a === b;
  return a.total === b.total && a.running === b.running && a.waiting === b.waiting && a.failed === b.failed;
}

export function publishBoardFleet(counts: FleetCounts | null): void {
  if (same(current, counts)) return;
  current = counts;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The counts the Attention view published, or null while it is not on screen. */
export function useBoardFleet(): FleetCounts | null {
  return useSyncExternalStore(subscribe, () => current, () => null);
}
