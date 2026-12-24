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
import type { WorkingSlotsBoard } from './slots/buildWorkingSlots';
import type { AttentionItem, OpenTarget } from './types';

/** One thing that a count counts, for the list that a press on the count opens. */
export interface FleetThing {
  key: string;
  title: string;
  agentId?: string;
  /** Its chat, when it has one. The list may not hold it. */
  sessionKey?: string;
  /** The cron it is a run of. */
  cronId?: string;
  /** When it failed, or began to work. */
  at?: number;
  open: OpenTarget | null;
}

/** What failed and what works, as many as the numbers say. */
export interface FleetThings {
  failed: readonly FleetThing[];
  working: readonly FleetThing[];
}

/** The things behind the counts: the failures that are not marked seen or parked, and everything at work. */
export function fleetThings(failing: readonly AttentionItem[], { groups }: Pick<WorkingSlotsBoard, 'groups'>): FleetThings {
  return {
    failed: failing.map(({ key, title, ownerId, updatedAt, detail, open }) => ({
      key, title, agentId: ownerId, sessionKey: detail.sessionKey, at: updatedAt, open,
      ...(open?.type === 'cron' ? { cronId: open.id } : {}),
    })),
    working: groups.flatMap(({ slots }) => slots.map(({ key, title, agentId, sessionKey, since, open }) => ({ key, title, agentId, sessionKey, at: since, open }))),
  };
}

/** The Desk's own counts, while it is on screen. */
let desk: FleetCounts | null = null;
/** The counts as last read off screen, or the Desk's last when it left and nothing newer came. */
let background: FleetCounts | null = null;
let deskThings: FleetThings | null = null;
let backgroundThings: FleetThings | null = null;
const listeners = new Set<() => void>();

function same(a: FleetCounts | null, b: FleetCounts | null): boolean {
  if (a === null || b === null) return a === b;
  return a.total === b.total && a.running === b.running && a.waiting === b.waiting && a.failed === b.failed && a.known === b.known;
}

function current(): FleetCounts | null {
  return desk ?? background;
}

function currentThings(): FleetThings | null {
  return desk ? deskThings : backgroundThings;
}

const sameThings = (a: FleetThings | null, b: FleetThings | null) => a === b || JSON.stringify(a) === JSON.stringify(b);

function commit(
  nextDesk: FleetCounts | null, nextBackground: FleetCounts | null, nextDeskThings: FleetThings | null, nextBackgroundThings: FleetThings | null,
): void {
  const before = current();
  const thingsBefore = currentThings();
  desk = nextDesk;
  background = nextBackground;
  deskThings = sameThings(deskThings, nextDeskThings) ? deskThings : nextDeskThings;
  backgroundThings = sameThings(backgroundThings, nextBackgroundThings) ? backgroundThings : nextBackgroundThings;
  if (same(before, current()) && thingsBefore === currentThings()) return;
  for (const listener of listeners) listener();
}

/** The Desk's counts while it is on screen; null when it leaves, and its last counts stand. */
export function publishBoardFleet(counts: FleetCounts | null, things: FleetThings | null = null): void {
  if (counts === null) commit(null, desk ?? background, null, desk ? deskThings : backgroundThings);
  else commit(same(desk, counts) ? desk : counts, background, things, backgroundThings);
}

/** The counts read while the Desk is off screen. They show only while it is. */
export function publishBackgroundFleet(counts: FleetCounts, things: FleetThings | null = null): void {
  commit(desk, same(background, counts) ? background : counts, deskThings, things);
}

/** Forget everything (tests). */
export function resetBoardFleet(): void {
  commit(null, null, null, null);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The board's counts: the Desk's while it is on screen, else the last read; null before any. */
export function useBoardFleet(): FleetCounts | null {
  return useSyncExternalStore(subscribe, current, () => null);
}

/** The things those counts count, so that a list can show exactly them; null when nobody has said. */
export function useFleetThings(): FleetThings | null {
  return useSyncExternalStore(subscribe, currentThings, () => null);
}
