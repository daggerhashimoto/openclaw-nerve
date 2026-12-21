/**
 * One shared poll of `GET /api/system/resources` for everything on screen that
 * shows the host: the Host tab of Settings and the status bar readout. Each
 * asks for what it needs; the store makes a single request per round, at the
 * fastest pace any reader wants, and only for as long as a reader exists. It
 * pauses while the page is hidden and stops when the last reader leaves, so
 * with the toggle off and Settings not on Host nothing is requested.
 */

import { useEffect, useSyncExternalStore } from 'react';
import type { HistoryPoint, ResourcesSnapshot, ResourcesSummary } from './types';
import { summaryFromSnapshot } from './format';

export interface SystemResourcesState {
  snapshot: ResourcesSnapshot | null;
  summary: ResourcesSummary | null;
  history: HistoryPoint[];
  /** The last request failed (the previous values, if any, stay on screen). */
  error: boolean;
}

interface Reader {
  detail: boolean;
  intervalMs: number;
}

const URL_PATH = '/api/system/resources';
const EMPTY: SystemResourcesState = { snapshot: null, summary: null, history: [], error: false };

let state: SystemResourcesState = EMPTY;
const listeners = new Set<() => void>();
const readers = new Set<Reader>();
let timer: ReturnType<typeof setTimeout> | null = null;
let inflight: AbortController | null = null;
let inflightDetail = false;
let listening = false;

function publish(next: SystemResourcesState): void {
  state = next;
  for (const listener of listeners) listener();
}

function pageHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

function pace(): number {
  let fastest = Infinity;
  for (const reader of readers) fastest = Math.min(fastest, reader.intervalMs);
  return Number.isFinite(fastest) ? fastest : 5000;
}

function wantsDetail(): boolean {
  for (const reader of readers) if (reader.detail) return true;
  return false;
}

function mergeHistory(current: HistoryPoint[], incoming: HistoryPoint[], windowMs: number): HistoryPoint[] {
  const last = current.length > 0 ? current[current.length - 1]!.t : 0;
  const merged = incoming.length > 0 ? current.concat(incoming.filter((p) => p.t > last)) : current;
  const newest = merged.length > 0 ? merged[merged.length - 1]!.t : 0;
  const oldestAllowed = newest - windowMs;
  const start = merged.findIndex((p) => p.t >= oldestAllowed);
  return start > 0 ? merged.slice(start) : merged;
}

function clearTimer(): void {
  if (timer) clearTimeout(timer);
  timer = null;
}

function schedule(): void {
  clearTimer();
  if (readers.size === 0 || pageHidden()) return;
  timer = setTimeout(() => { void poll(); }, pace());
}

async function poll(): Promise<void> {
  clearTimer();
  if (readers.size === 0 || pageHidden() || inflight) return;
  const detail = wantsDetail();
  const since = state.history.length > 0 ? state.history[state.history.length - 1]!.t : 0;
  const query = detail ? (since > 0 ? `?since=${since}` : '') : '?view=summary';
  const controller = new AbortController();
  inflight = controller;
  inflightDetail = detail;
  try {
    const res = await fetch(`${URL_PATH}${query}`, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json() as unknown;
    if (controller.signal.aborted) return;
    if (detail) {
      const full = body as ResourcesSnapshot & { history: HistoryPoint[] };
      const { history: incoming, ...snapshot } = full;
      publish({
        snapshot,
        summary: summaryFromSnapshot(snapshot),
        history: mergeHistory(state.history, incoming ?? [], snapshot.historyWindowMs),
        error: false,
      });
    } else {
      publish({ ...state, summary: body as ResourcesSummary, error: false });
    }
  } catch {
    if (!controller.signal.aborted) publish({ ...state, error: true });
  } finally {
    if (inflight === controller) {
      inflight = null;
      inflightDetail = false;
    }
  }
  if (!controller.signal.aborted) schedule();
}

function onVisibility(): void {
  if (pageHidden()) clearTimer();
  else void poll();
}

function addReader(reader: Reader): () => void {
  const first = readers.size === 0;
  const upgradesToDetail = reader.detail && !wantsDetail();
  readers.add(reader);
  // Whatever an earlier visit left behind is out of date, and would stay on screen if the new request failed.
  // The first reader starts from nothing; a detail reader joining summary readers loses only the old snapshot,
  // since the readers still mounted keep showing their current summary. The history stays: it carries its own timestamps.
  if (first || upgradesToDetail) {
    publish({ ...state, snapshot: null, summary: first ? null : state.summary, error: false });
  }
  if (first) {
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
      listening = true;
    }
  }
  if (upgradesToDetail && inflight && !inflightDetail) {
    inflight.abort();
    inflight = null;
    inflightDetail = false;
  }
  if (first || upgradesToDetail || !timer) void poll();
  return () => {
    readers.delete(reader);
    if (readers.size === 0) {
      clearTimer();
      inflight?.abort();
      inflight = null;
      inflightDetail = false;
      if (listening && typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
      listening = false;
    } else {
      schedule();
    }
  };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function getState(): SystemResourcesState {
  return state;
}

/**
 * Read the host's resources while the calling component is mounted.
 *
 * @param detail `true` for the full snapshot (Settings), `false` for the three numbers of the status bar.
 * @param intervalMs How often this reader wants fresh values; the store polls at the fastest of its readers.
 */
export function useSystemResources(detail: boolean, intervalMs: number): SystemResourcesState {
  useEffect(() => addReader({ detail, intervalMs }), [detail, intervalMs]);
  return useSyncExternalStore(subscribe, getState, getState);
}

/** Poll pace of the Host tab and of the status bar readout, and the slower pace in performance mode. */
export const HOST_POLL_MS = 2000;
export const READOUT_POLL_MS = 5000;
export const PERFORMANCE_POLL_FACTOR = 2;

/** Forget everything (tests). */
export function resetSystemResourcesStore(): void {
  clearTimer();
  inflight?.abort();
  inflight = null;
  inflightDetail = false;
  readers.clear();
  if (listening && typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
  listening = false;
  state = EMPTY;
  for (const listener of listeners) listener();
}
