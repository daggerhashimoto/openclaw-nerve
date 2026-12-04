/**
 * The gateway event log. It takes a line for every frame of every session, so it lives outside React
 * state: the session context does not change with it, and only the top bar's count and the open Events
 * panel render when it grows. The session provider makes one and feeds it.
 */

import { createContext, useContext, useSyncExternalStore } from 'react';
import type { EventEntry } from '@/types';

const MAX_EVENTS = 50;

export class EventLogStore {
  private entries: EventEntry[] = [];
  private listeners = new Set<() => void>();

  add(entry: EventEntry): void {
    this.entries = [entry, ...this.entries].slice(0, MAX_EVENTS);
    for (const listener of this.listeners) listener();
  }

  getEntries = (): EventEntry[] => this.entries;

  getCount = (): number => this.entries.length;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
}

export const EventLogContext = createContext<EventLogStore | null>(null);

function useEventLogStore(): EventLogStore {
  const store = useContext(EventLogContext);
  if (!store) throw new Error('The event log is read within SessionProvider');
  return store;
}

/** The latest events, newest first. Its reader renders with every gateway frame. */
export function useEventEntries(): EventEntry[] {
  const store = useEventLogStore();
  return useSyncExternalStore(store.subscribe, store.getEntries);
}

/** How many events the log holds; it stops changing once the log is full. */
export function useEventCount(): number {
  const store = useEventLogStore();
  return useSyncExternalStore(store.subscribe, store.getCount);
}
