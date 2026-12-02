/**
 * The board's Later list, read from the server when the view shows, every two minutes while it
 * is on screen and the page is visible, and again on Refresh. Parking goes through the board's
 * deferred sends (Undo first); once a park lands its entry is added here at once. Bring back
 * wakes the entry at once and tells the server; if that fails the list is read again.
 *
 * Until the first answer the last list this browser saw stands in, so a reload does not flash
 * parked items back into their lanes. When the list cannot be read nothing counts as parked, so
 * a parked item shows as waiting rather than disappearing.
 */

import { useCallback, useEffect, useState } from 'react';
import { deleteLater, fetchLater, type LaterEntry } from './later';
import type { SourceStatus } from './types';

export const LATER_POLL_MS = 2 * 60_000;

export interface LaterList {
  entries: ReadonlyMap<string, LaterEntry>;
  status: SourceStatus;
  /** Adds an entry the server has just accepted. */
  put: (entry: LaterEntry) => void;
  /** Brings an item back now; returns when its entry woke, for the board's clock. */
  bringBack: (key: string) => number;
  reload: () => void;
}

const EMPTY: ReadonlyMap<string, LaterEntry> = new Map();
/** The last list this browser saw, a stand-in until the server answers. */
const SEED_KEY = 'nerve:attention:later';

function readSeed(): ReadonlyMap<string, LaterEntry> {
  try {
    const raw = JSON.parse(localStorage.getItem(SEED_KEY) ?? '[]') as LaterEntry[];
    return Array.isArray(raw) ? new Map(raw.filter((entry) => typeof entry?.key === 'string').map((entry) => [entry.key, entry])) : EMPTY;
  } catch {
    return EMPTY;
  }
}

function writeSeed(entries: ReadonlyMap<string, LaterEntry>) {
  try {
    localStorage.setItem(SEED_KEY, JSON.stringify([...entries.values()]));
  } catch {
    // Not remembered: the next load waits for the server.
  }
}

export function useLater({ active, signal = 0 }: { active: boolean; signal?: number }): LaterList {
  const [entries, setEntries] = useState<ReadonlyMap<string, LaterEntry>>(readSeed);
  const [status, setStatus] = useState<SourceStatus>({ state: 'loading' });
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    writeSeed(entries);
  }, [entries]);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    let controller: AbortController | null = null;
    const ask = async () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      controller?.abort();
      controller = new AbortController();
      try {
        const list = await fetchLater(controller.signal);
        if (cancelled) return;
        setEntries(new Map(list.map((entry) => [entry.key, entry])));
        setStatus({ state: 'live', checkedAt: Date.now() });
      } catch (err) {
        if (cancelled || (err instanceof DOMException && err.name === 'AbortError')) return;
        // Unread, nothing is held back: parked items show as waiting.
        setEntries(EMPTY);
        setStatus({ state: 'error', error: err instanceof Error ? err.message : String(err) });
      }
    };
    void ask();
    const timer = setInterval(() => { void ask(); }, LATER_POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void ask();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      controller?.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [active, signal, nonce]);

  const put = useCallback((entry: LaterEntry) => {
    setEntries((prev) => new Map(prev).set(entry.key, entry));
  }, []);

  const reload = useCallback(() => setNonce((n) => n + 1), []);

  const bringBack = useCallback((key: string) => {
    const woke = Date.now();
    setEntries((prev) => {
      const entry = prev.get(key);
      if (!entry) return prev;
      // It wakes now, as the server keeps it: a woken entry still lets an old question come back.
      return new Map(prev).set(key, { key, wake: 'time', until: woke, parkedAt: entry.parkedAt });
    });
    deleteLater(key).catch(() => reload());
    return woke;
  }, [reload]);

  return { entries, status, put, bringBack, reload };
}
