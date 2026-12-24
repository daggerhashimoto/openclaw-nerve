/**
 * The board's seen keys, kept on the server beside Later (`/api/attention/seen`) so a failure
 * marked seen on the phone also leaves Failing on desktop. The list is read when the view shows,
 * every two minutes while it is on screen, visible and online, when the page or window comes
 * back, and again on Refresh. Marking is immediate and tells the server.
 *
 * This browser's own copy (localStorage) stands in until the server answers, so a reload does not
 * flash seen failures back. An answer is joined to it, never swapped in, because a key is only
 * ever added: what this browser marked before the server kept any, or while it could not be
 * reached, is sent up on the next answer instead of lost. When the list cannot be read, this
 * browser's own marks stand and `status` reports the degraded state until recovery.
 *
 * The Desk, the chat and the agents list each read it here. What one of them learns, all of them know at
 * once, so a reader with `active: false` asks the server for nothing and is still up to date.
 */

import { startTransition, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { readOnlineStatus, subscribeToOnlineStatus } from '@/pwa/online';
import {
  addPendingSeen,
  addSeen,
  readPendingSeen,
  readSeen,
  removePendingSeen,
  SEEN_CAP,
  writeSeen,
} from './attentionStorage';
import type { SourceStatus } from './types';

const SEEN_URL = '/api/attention/seen';
const SEEN_POLL_MS = 2 * 60_000;
export const SEEN_TIMEOUT_MS = 15_000;
const RESUME_COALESCE_MS = 250;

function isPageVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden';
}

function canPoll(): boolean {
  return isPageVisible() && readOnlineStatus();
}

async function fetchSeen(signal: AbortSignal): Promise<string[]> {
  const res = await fetch(SEEN_URL, { signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json() as { seen?: unknown } | null;
  if (!Array.isArray(data?.seen)) throw new Error('Unexpected answer');
  return data.seen.filter((key): key is string => typeof key === 'string');
}

async function postSeen(keys: string[]): Promise<void> {
  const res = await fetch(SEEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ keys }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

/** The other readers of the list on this page. */
type Take = (keys: readonly string[], areMarks?: boolean) => void;
const readers = new Set<Take>();

function tellOthers(own: Take, keys: readonly string[], areMarks = false): void {
  for (const take of readers) if (take !== own) take(keys, areMarks);
}

export interface SeenList {
  seen: ReadonlySet<string>;
  status: SourceStatus;
  /** Marks board item keys seen now, and tells the server. */
  mark: (keys: string[]) => void;
}

export function useSeen({ active, signal = 0 }: { active: boolean; signal?: number }): SeenList {
  const [seen, setSeen] = useState<ReadonlySet<string>>(readSeen);
  const seenRef = useRef<ReadonlySet<string>>(seen);
  const pendingRef = useRef<Set<string>>(new Set(readPendingSeen()));
  const markEpochRef = useRef(0);
  const markedAtEpochRef = useRef<Map<string, number>>(new Map());
  const [status, setStatus] = useState<SourceStatus>({ state: 'loading' });
  const statusRef = useRef(status);
  useLayoutEffect(() => {
    seenRef.current = seen;
    statusRef.current = status;
  });
  const askRef = useRef<((force?: boolean) => void) | null>(null);
  /** Another reader knows these. It has stored them and told the server already. */
  const take = useCallback<Take>((keys, areMarks = false) => {
    if (areMarks) {
      // An answer that is on its way here was given before them, and must not count as the newer word
      const epoch = ++markEpochRef.current;
      for (const key of keys) markedAtEpochRef.current.set(key, epoch);
    }
    if (keys.every((key) => seenRef.current.has(key))) return;
    const next = new Set([...[...seenRef.current].filter((key) => !keys.includes(key)), ...keys].slice(-SEEN_CAP));
    seenRef.current = next;
    setSeen(next);
  }, []);
  useEffect(() => {
    readers.add(take);
    return () => { readers.delete(take); };
  }, [take]);
  const lastVisibilityResumeAt = useRef<number | null>(null);
  const prevSignalRef = useRef(signal);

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
      const askEpoch = markEpochRef.current;
      let timedOut = false;
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timeoutId = setTimeout(() => {
          timedOut = true;
          nextController.abort();
          reject(new Error('Timed out'));
        }, SEEN_TIMEOUT_MS);
      });
      try {
        const keys = await Promise.race([fetchSeen(nextController.signal), timeoutPromise]);
        if (cancelled || nextController.signal.aborted) return;
        const onServer = new Set(keys);
        // Reconcile marks persisted in localStorage (for example from another tab while offline)
        // with in-memory seen state before computing what the server is still missing.
        const persisted = readSeen();
        const localUnion = new Set<string>(seenRef.current);
        for (const key of persisted) {
          // Move persisted keys to the newest end so cross-tab marks survive the SEEN_CAP trim.
          localUnion.delete(key);
          localUnion.add(key);
        }
        const cappedLocal =
          localUnion.size > SEEN_CAP
            ? new Set([...localUnion].slice(-SEEN_CAP))
            : localUnion;

        // Track locally marked keys waiting for server upload separately from aged-out cache keys,
        // so offline/failed/raced marks survive even when the server list is already at SEEN_CAP.
        const persistedPending = readPendingSeen();
        const pendingUnion = new Set<string>(pendingRef.current);
        for (const key of persistedPending) {
          pendingUnion.delete(key);
          pendingUnion.add(key);
        }
        const confirmedOnServer: string[] = [];
        const stillPending: string[] = [];
        for (const key of pendingUnion) {
          if (onServer.has(key)) confirmedOnServer.push(key);
          else stillPending.push(key);
        }
        if (confirmedOnServer.length > 0) {
          for (const key of confirmedOnServer) pendingRef.current.delete(key);
          removePendingSeen(confirmedOnServer);
        }
        const cappedPending = stillPending.slice(-SEEN_CAP);
        const pendingSet = new Set(cappedPending);

        // Marks whose POST succeeded while this GET was in flight stay at the newest tail too.
        const racedConfirmed: string[] = [];
        for (const [key, markedEpoch] of markedAtEpochRef.current) {
          if (markedEpoch > askEpoch && !onServer.has(key) && !pendingSet.has(key)) {
            racedConfirmed.push(key);
          }
        }
        const tailKeys = [...racedConfirmed, ...cappedPending].slice(-SEEN_CAP);
        const tailSet = new Set(tailKeys);

        // When the server is below cap, bootstrap any pre-existing local keys it lacks too.
        const legacyUnsent =
          keys.length < SEEN_CAP
            ? [...cappedLocal].filter((key) => !onServer.has(key) && !tailSet.has(key))
            : [];
        const unsent = [...legacyUnsent, ...cappedPending].slice(-SEEN_CAP);

        const isInitial = statusRef.current.state === 'loading';
        // Place server keys ahead of aged local keys and keep pending/raced marks at the newest tail.
        const mergedList = keys.length > 0
          ? [...[...cappedLocal].filter((key) => !onServer.has(key) && !tailSet.has(key)), ...keys, ...tailKeys]
          : [...[...cappedLocal].filter((key) => !tailSet.has(key)), ...tailKeys];
        const cappedMergedList = mergedList.slice(-SEEN_CAP);
        const cappedMerged = new Set(cappedMergedList);

        const hasServerAdditions = keys.some((key) => !persisted.has(key));
        const hasTailAdditions = tailKeys.some((key) => !persisted.has(key));
        if (hasServerAdditions || hasTailAdditions) {
          writeSeen(cappedMergedList);
        }

        const membershipChanged =
          cappedMerged.size !== seenRef.current.size ||
          [...cappedMerged].some((key) => !seenRef.current.has(key));
        const stamp = statusRef.current.state !== 'live' || membershipChanged || force;
        if (membershipChanged || stamp) {
          const nextSeen = membershipChanged ? cappedMerged : null;
          if (nextSeen) seenRef.current = nextSeen;
          const nextStatus: SourceStatus | null = stamp ? { state: 'live', checkedAt: Date.now() } : null;
          if (nextStatus) statusRef.current = nextStatus;
          const commit = () => {
            if (nextSeen) setSeen(nextSeen);
            if (nextStatus) setStatus(nextStatus);
          };
          if (isInitial) startTransition(commit);
          else commit();
          if (nextSeen) tellOthers(take, cappedMergedList);
        }
        if (unsent.length > 0) {
          postSeen(unsent)
            .then(() => {
              const uploaded = new Set(unsent);
              for (const key of uploaded) pendingRef.current.delete(key);
              removePendingSeen(uploaded);
            })
            .catch(() => {});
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

    const startPolling = (fromVisibility: boolean) => {
      if (timer !== null) return;
      paused = false;
      if (fromVisibility) lastVisibilityResumeAt.current = Date.now();
      void ask(false);
      timer = setInterval(() => { void ask(false); }, SEEN_POLL_MS);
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
    // Coming back to the window (a desktop window switch does not change visibility) reads too,
    // coalesced with a visibilitychange resume that just ran.
    const onFocus = () => {
      if (!canPoll()) return;
      if (
        lastVisibilityResumeAt.current !== null &&
        Date.now() - lastVisibilityResumeAt.current < RESUME_COALESCE_MS
      ) {
        return;
      }
      void ask(false);
    };
    const unsubscribeOnline = subscribeToOnlineStatus((online) => {
      if (!online) {
        stopPolling();
      } else if (paused && canPoll()) {
        startPolling(false);
      }
    });
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onFocus);
    return () => {
      cancelled = true;
      askRef.current = null;
      if (timer !== null) clearInterval(timer);
      abortRequest();
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onFocus);
      unsubscribeOnline();
    };
  }, [active, take]);

  useEffect(() => {
    const signalChanged = signal !== prevSignalRef.current;
    prevSignalRef.current = signal;
    if (!active || !signalChanged) return;
    askRef.current?.(true);
  }, [active, signal]);

  const mark = useCallback((keys: string[]) => {
    const clean = [...new Set(keys.filter(Boolean))];
    if (clean.length === 0) return;
    const epoch = ++markEpochRef.current;
    for (const key of clean) {
      pendingRef.current.delete(key);
      pendingRef.current.add(key);
      markedAtEpochRef.current.delete(key);
      markedAtEpochRef.current.set(key, epoch);
    }
    while (pendingRef.current.size > SEEN_CAP) {
      const oldest = pendingRef.current.keys().next().value;
      if (oldest === undefined) break;
      pendingRef.current.delete(oldest);
    }
    while (markedAtEpochRef.current.size > SEEN_CAP) {
      const oldest = markedAtEpochRef.current.keys().next().value;
      if (oldest === undefined) break;
      markedAtEpochRef.current.delete(oldest);
    }
    addPendingSeen(clean);
    if (clean.some((key) => !seenRef.current.has(key))) {
      // Joined to what is known here: where nothing can be stored, the stored list lacks what others said
      const stored = addSeen(clean);
      const next = new Set([...[...seenRef.current].filter((key) => !stored.has(key)), ...stored].slice(-SEEN_CAP));
      seenRef.current = next;
      setSeen(next);
      tellOthers(take, clean, true);
    }
    // If this fails the keys stay in the pending queue, and the next answer sends them up.
    postSeen(clean)
      .then(() => {
        for (const key of clean) pendingRef.current.delete(key);
        removePendingSeen(clean);
      })
      .catch(() => {});
  }, [take]);

  return { seen, status, mark };
}
