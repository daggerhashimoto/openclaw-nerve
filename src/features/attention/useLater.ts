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

import { useCallback, useEffect, useRef, useState } from 'react';
import { readOnlineStatus, subscribeToOnlineStatus } from '@/pwa/online';
import { deleteLater, fetchLater, type LaterEntry } from './later';
import type { SourceStatus } from './types';

export const LATER_POLL_MS = 2 * 60_000;
export const LATER_TIMEOUT_MS = 15_000;
const RESUME_COALESCE_MS = 250;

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

export function useLater({ active, signal = 0 }: { active: boolean; signal?: number }): LaterList {
  const [entries, setEntries] = useState<ReadonlyMap<string, LaterEntry>>(readSeed);
  const [status, setStatus] = useState<SourceStatus>({ state: 'loading' });
  const [nonce, setNonce] = useState(0);
  const askRef = useRef<((force?: boolean) => void) | null>(null);
  const lastVisibilityResumeAt = useRef<number | null>(null);
  const prevSignalRef = useRef(signal);
  const prevNonceRef = useRef(nonce);

  useEffect(() => {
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
        setEntries(new Map(list.map((entry) => [entry.key, entry])));
        setStatus({ state: 'live', checkedAt: Date.now() });
      } catch (err) {
        if (cancelled || (nextController.signal.aborted && !timedOut)) return;
        const error = timedOut ? 'Timed out' : (err instanceof Error ? err.message : String(err));
        setStatus({ state: 'error', error });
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

    const startPolling = (fromVisibility: boolean) => {
      if (timer !== null) return;
      paused = false;
      if (fromVisibility) lastVisibilityResumeAt.current = Date.now();
      void ask(false);
      timer = setInterval(() => { void ask(false); }, LATER_POLL_MS);
    };

    if (canPoll()) startPolling(false);
    else paused = true;

    const onVisible = () => {
      if (!isPageVisible()) {
        stopPolling();
      } else if (paused && canPoll()) {
        startPolling(true);
      }
    };
    const unsubscribeOnline = subscribeToOnlineStatus((online) => {
      if (!online) {
        stopPolling();
      } else if (paused && canPoll()) {
        startPolling(false);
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
    if (
      signalChanged &&
      !nonceChanged &&
      lastVisibilityResumeAt.current !== null &&
      Date.now() - lastVisibilityResumeAt.current < RESUME_COALESCE_MS
    ) {
      return;
    }
    askRef.current?.(true);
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
