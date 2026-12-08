/**
 * The board's Later list, read from the server when the view shows, every two minutes while it
 * is on screen, visible and online, and again on Refresh. Parking goes through the board's
 * deferred sends (Undo first); once a park lands its entry is added here at once. Bring back
 * wakes the entry at once and tells the server; if that fails the list is read again.
 *
 * Until the first answer the last list this browser saw stands in, so a reload does not flash
 * parked items back into their lanes. When a poll fails, times out, or returns a malformed
 * payload, last good entries in memory and localStorage are preserved and the error is surfaced
 * through `status` until recovery.
 */

import { startTransition, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { readOnlineStatus, subscribeToOnlineStatus } from '@/pwa/online';
import { deleteLater, fetchLater, type LaterEntry } from './later';
import type { SourceStatus } from './types';

export const LATER_POLL_MS = 2 * 60_000;
export const LATER_TIMEOUT_MS = 15_000;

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

function isPageVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden';
}

function canPoll(): boolean {
  return isPageVisible() && readOnlineStatus();
}

function sameLaterEntries(prev: ReadonlyMap<string, LaterEntry>, list: LaterEntry[]): boolean {
  if (prev.size !== list.length) return false;
  for (const entry of list) {
    const cur = prev.get(entry.key);
    if (
      !cur ||
      cur.wake !== entry.wake ||
      cur.until !== entry.until ||
      cur.stamp !== entry.stamp ||
      cur.parkedAt !== entry.parkedAt
    ) {
      return false;
    }
  }
  return true;
}

export function useLater({ active, signal = 0 }: { active: boolean; signal?: number }): LaterList {
  const [entries, setEntries] = useState<ReadonlyMap<string, LaterEntry>>(readSeed);
  const entriesRef = useRef<ReadonlyMap<string, LaterEntry>>(entries);
  const didMountRef = useRef(false);
  const [status, setStatus] = useState<SourceStatus>({ state: 'loading' });
  const statusRef = useRef(status);
  useLayoutEffect(() => {
    entriesRef.current = entries;
    statusRef.current = status;
  });
  const [nonce, setNonce] = useState(0);
  const askRef = useRef<((force?: boolean) => void) | null>(null);
  const prevSignalRef = useRef(signal);
  const prevNonceRef = useRef(nonce);

  useEffect(() => {
    if (!didMountRef.current) {
      didMountRef.current = true;
      return;
    }
    writeSeed(entries);
  }, [entries]);

  useEffect(() => {
    if (!active) {
      askRef.current = null;
      return;
    }
    let cancelled = false;
    let controller: AbortController | null = null;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    let inFlight = false;
    let timer: ReturnType<typeof setInterval> | null = null;
    let paused = false;

    const clearReqTimeout = () => {
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
    };

    const abortRequest = () => {
      clearReqTimeout();
      controller?.abort();
      controller = null;
      inFlight = false;
    };

    const ask = async (force = false) => {
      if (cancelled || !canPoll()) return;
      if (!force && inFlight) return;
      abortRequest();
      const nextController = new AbortController();
      controller = nextController;
      inFlight = true;
      let timedOut = false;
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timeoutId = setTimeout(() => {
          timedOut = true;
          nextController.abort();
          reject(new Error('Timed out'));
        }, LATER_TIMEOUT_MS);
      });
      try {
        const list = await Promise.race([fetchLater(nextController.signal), timeoutPromise]);
        if (cancelled || nextController.signal.aborted) return;
        const isInitial = statusRef.current.state === 'loading';
        const same = sameLaterEntries(entriesRef.current, list);
        const stamp = statusRef.current.state !== 'live' || !same || force;
        if (!same || stamp) {
          const nextEntries = !same ? new Map(list.map((entry) => [entry.key, entry])) : null;
          if (nextEntries) entriesRef.current = nextEntries;
          const nextStatus: SourceStatus | null = stamp ? { state: 'live', checkedAt: Date.now() } : null;
          if (nextStatus) statusRef.current = nextStatus;
          const commit = () => {
            if (nextEntries) setEntries(nextEntries);
            if (nextStatus) setStatus(nextStatus);
          };
          if (isInitial) startTransition(commit);
          else commit();
        }
      } catch (err) {
        if (cancelled || (nextController.signal.aborted && !timedOut)) return;
        const error = timedOut ? 'Timed out' : (err instanceof Error ? err.message : String(err));
        if (statusRef.current.state !== 'error' || statusRef.current.error !== error) {
          const nextStatus: SourceStatus = { state: 'error', error };
          statusRef.current = nextStatus;
          setStatus(nextStatus);
        }
      } finally {
        if (controller === nextController) {
          clearReqTimeout();
          controller = null;
          inFlight = false;
        }
      }
    };

    askRef.current = (force = false) => { void ask(force); };

    const stopPolling = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      abortRequest();
      paused = true;
    };

    const startPolling = () => {
      if (timer !== null) return;
      paused = false;
      void ask(false);
      timer = setInterval(() => { void ask(false); }, LATER_POLL_MS);
    };

    if (canPoll()) startPolling();
    else paused = true;

    const onVisible = () => {
      if (!isPageVisible()) {
        stopPolling();
      } else if (paused && canPoll()) {
        startPolling();
      }
    };
    const unsubscribeOnline = subscribeToOnlineStatus((online) => {
      if (!online) {
        stopPolling();
      } else if (paused && canPoll()) {
        startPolling();
      }
    });
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      askRef.current = null;
      if (timer !== null) clearInterval(timer);
      abortRequest();
      document.removeEventListener('visibilitychange', onVisible);
      unsubscribeOnline();
    };
  }, [active]);

  useEffect(() => {
    const signalChanged = signal !== prevSignalRef.current;
    const nonceChanged = nonce !== prevNonceRef.current;
    prevSignalRef.current = signal;
    prevNonceRef.current = nonce;
    if (!active || (!signalChanged && !nonceChanged)) return;
    askRef.current?.(true);
  }, [active, signal, nonce]);

  const put = useCallback((entry: LaterEntry) => {
    setEntries((prev) => {
      const next = new Map(prev).set(entry.key, entry);
      entriesRef.current = next;
      return next;
    });
  }, []);

  const reload = useCallback(() => setNonce((n) => n + 1), []);

  const bringBack = useCallback((key: string) => {
    const woke = Date.now();
    setEntries((prev) => {
      const entry = prev.get(key);
      if (!entry) return prev;
      // It wakes now, as the server keeps it: a woken entry still lets an old question come back.
      const next = new Map(prev).set(key, { key, wake: 'time', until: woke, parkedAt: entry.parkedAt });
      entriesRef.current = next;
      return next;
    });
    deleteLater(key).catch(() => reload());
    return woke;
  }, [reload]);

  return { entries, status, put, bringBack, reload };
}
