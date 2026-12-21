/**
 * "What happened" summaries, and the ask judged with each, for the board: requests for every
 * session it shows (today's chats, the Start here plate, open rows), chunked to match the
 * server's history concurrency ({@link SUMMARY_CLIENT_BATCH_SIZE}) so each request finishes in a
 * single wave within {@link SUMMARY_FETCH_TIMEOUT_MS}, and repeated with a back-off while any is
 * still being summarized. The server answers cached summaries cheaply, so a new `signal`
 * (Refresh, a changed item, a finished reply) just asks again.
 *
 * The board holds its all-clear until every chat's ask has been read once (a chat read again keeps
 * its last answer meanwhile, see `asksRead` in buildBoard), so the hook never leaves a key
 * looking pending forever: a failed request, a request timeout, or polls run out while a key is
 * still pending marks that key `error`. Confirmed agent asks are preserved across transient
 * pending and error responses until a new judgment arrives (or the operator replies), while
 * previous all-clear judgments without an ask drop their `judged` and `lastSpeaker` markers on
 * error so a failed refresh cannot hide a newer agent question. A key left unread, or read without
 * its ask judged (the server holds a failed run back for five minutes), is asked for again after
 * {@link SUMMARY_REASK_MS}, so a quiet board heals without a Refresh.
 *
 * Nothing is asked while the page is hidden (each ask can start a model run); a poll or ask that
 * falls due meanwhile waits, and runs as soon as the page is shown again.
 */

import { startTransition, useEffect, useMemo, useRef, useState } from 'react';
import { readOnlineStatus, subscribeToOnlineStatus } from '@/pwa/online';
import { fetchGatewayRoute, useGatewayLacks } from '@/lib/gatewayMethods';
import { isGatewayUnsupported } from '@/lib/gatewayPolicy';

export interface ThreadSummary {
  status: 'ready' | 'pending' | 'error' | 'empty';
  text?: string;
  updatedAt?: number;
  /** Who wrote the thread's newest text message. */
  lastSpeaker?: 'operator' | 'agent';
  lastAt?: number;
  /** The text and the ask were written for the newest message; without it no ask can be read. */
  judged?: boolean;
  /** Judged, with the agent last: the question it put to the operator, in one sentence. */
  ask?: string;
}

export const SUMMARIES_URL = '/api/attention/summaries';
/** Waits between polls while a summary is pending; the last one repeats. */
export const SUMMARY_POLL_DELAYS_MS = [2_000, 4_000, 8_000, 15_000, 30_000];
/** Polls per request before giving up until the next signal. */
export const SUMMARY_MAX_POLLS = 20;
/** A key left unread is asked for again this often: the server's back-off after a failed run. */
export const SUMMARY_REASK_MS = 5 * 60_000;
/** Per-chunk request timeout; exceeds server HISTORY_TIMEOUT_MS (10s) for a single wave of <= 8 keys. */
export const SUMMARY_FETCH_TIMEOUT_MS = 15_000;
/** Keys per client HTTP request; matches server HISTORY_CONCURRENCY = 8 so each chunk runs in 1 wave. */
export const SUMMARY_CLIENT_BATCH_SIZE = 8;
const MAX_SETTLED_CACHE = 200;

const STATUSES = new Set<ThreadSummary['status']>(['ready', 'pending', 'error', 'empty']);
const NO_SUMMARY: ThreadSummary = { status: 'empty' };

function summaryEqual(a: ThreadSummary | undefined, b: ThreadSummary | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.status === b.status
    && a.text === b.text
    && a.updatedAt === b.updatedAt
    && a.lastSpeaker === b.lastSpeaker
    && a.lastAt === b.lastAt
    && a.judged === b.judged
    && a.ask === b.ask
  );
}

function isSettledSummary(summary: ThreadSummary | undefined): boolean {
  if (!summary) return false;
  return summary.status === 'empty' || (summary.status === 'ready' && summary.judged === true);
}

function hasConfirmedAsk(summary: ThreadSummary | undefined): boolean {
  return Boolean(summary && summary.judged === true && summary.lastSpeaker === 'agent' && summary.ask);
}

function mergeAnsweredEntry(prevEntry: ThreadSummary | undefined, incoming: ThreadSummary): ThreadSummary {
  if (
    (incoming.status === 'pending' || incoming.status === 'error')
    && !incoming.judged
    && incoming.lastSpeaker !== 'operator'
    && hasConfirmedAsk(prevEntry)
  ) {
    return {
      ...incoming,
      ...(incoming.text === undefined && prevEntry!.text ? { text: prevEntry!.text } : {}),
      ...(incoming.updatedAt === undefined && prevEntry!.updatedAt !== undefined ? { updatedAt: prevEntry!.updatedAt } : {}),
      lastSpeaker: incoming.lastSpeaker ?? prevEntry!.lastSpeaker,
      ...(incoming.lastAt === undefined && prevEntry!.lastAt !== undefined ? { lastAt: prevEntry!.lastAt } : {}),
      judged: true,
      ask: prevEntry!.ask,
    };
  }
  return incoming;
}

function degradeSummary(entry: ThreadSummary | undefined): ThreadSummary {
  if (!entry) return { status: 'error' };
  if (hasConfirmedAsk(entry)) return { ...entry, status: 'error' };
  return {
    status: 'error',
    ...(entry.text ? { text: entry.text } : {}),
    ...(entry.updatedAt !== undefined ? { updatedAt: entry.updatedAt } : {}),
  };
}

function chunkKeys<T>(keys: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < keys.length; i += size) {
    chunks.push(keys.slice(i, i + size));
  }
  return chunks;
}

function readSummary(value: unknown): ThreadSummary | null {
  if (!value || typeof value !== 'object') return null;
  const { status, text, updatedAt, lastSpeaker, lastAt, judged, ask } = value as Record<string, unknown>;
  if (typeof status !== 'string' || !STATUSES.has(status as ThreadSummary['status'])) return null;
  return {
    status: status as ThreadSummary['status'],
    ...(typeof text === 'string' && text.trim() ? { text: text.trim() } : {}),
    ...(typeof updatedAt === 'number' ? { updatedAt } : {}),
    ...(lastSpeaker === 'operator' || lastSpeaker === 'agent' ? { lastSpeaker } : {}),
    ...(typeof lastAt === 'number' ? { lastAt } : {}),
    ...(judged === true ? { judged: true } : {}),
    ...(typeof ask === 'string' && ask.trim() ? { ask: ask.trim() } : {}),
  };
}

export async function fetchSummaries(sessionKeys: string[], signal?: AbortSignal): Promise<Record<string, ThreadSummary>> {
  const res = await fetchGatewayRoute(SUMMARIES_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionKeys }),
    signal,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as { summaries?: unknown } | null;
  // No summaries on this gateway: every thread has none, which is not a failed read
  if (isGatewayUnsupported(data)) return Object.fromEntries(sessionKeys.map((key) => [key, NO_SUMMARY]));
  if (!data || typeof data !== 'object' || !data.summaries || typeof data.summaries !== 'object' || Array.isArray(data.summaries)) {
    throw new Error('Malformed summaries response');
  }
  const map = data.summaries as Record<string, unknown>;
  const out: Record<string, ThreadSummary> = {};
  for (const key of sessionKeys) {
    const summary = readSummary(map[key]);
    if (summary) out[key] = summary;
  }
  return out;
}

async function fetchChunkWithTimeout(sessionKeys: string[], outerSignal: AbortSignal): Promise<Record<string, ThreadSummary>> {
  const reqController = new AbortController();
  const onOuterAbort = () => reqController.abort();
  outerSignal.addEventListener('abort', onOuterAbort, { once: true });
  let reqTimer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    reqTimer = setTimeout(() => {
      reqController.abort();
      reject(new Error(`Summaries request timed out after ${Math.round(SUMMARY_FETCH_TIMEOUT_MS / 1000)}s`));
    }, SUMMARY_FETCH_TIMEOUT_MS);
  });
  try {
    return await Promise.race([
      fetchSummaries(sessionKeys, reqController.signal),
      timeoutPromise,
    ]);
  } finally {
    if (reqTimer !== undefined) clearTimeout(reqTimer);
    outerSignal.removeEventListener('abort', onOuterAbort);
  }
}

interface Options {
  /** The board is on screen; nothing is requested while it is not. */
  active: boolean;
  /** Sessions of the items shown as cards or Start here. */
  sessionKeys: string[];
  /** Any change asks again (unless `keySignals` narrows updates to changed/unsettled keys). */
  signal: string;
  /** Optional global refresh token (Refresh, WS reconnect) that forces every key to re-fetch when `keySignals` is used. */
  forceSignal?: string;
  /** Optional per-key stamps; when given, already-settled keys whose stamp and `forceSignal` are unchanged are skipped. */
  keySignals?: Readonly<Record<string, string>>;
}

interface KeyScheduleEntry {
  stamp: string;
  status: 'queued' | 'in-flight' | 'backoff' | 'reask' | 'settled';
  polls: number;
  nextAt: number;
  held: boolean;
}

interface ActiveBatch {
  items: Array<{ key: string; stamp: string }>;
  controller: AbortController;
}

interface SchedulerState {
  disposed: boolean;
  entries: Map<string, KeyScheduleEntry>;
  activeBatches: Set<ActiveBatch>;
  wakeTimer: ReturnType<typeof setTimeout> | undefined;
  forceRefPending: boolean;
  useKeySignals: boolean;
  lastForce: string | undefined;
  pumpDue: () => void;
  scheduleNextWake: () => void;
  abortObsoleteBatches: () => void;
  dispose: () => void;
}

function isSummariesPaused(): boolean {
  return (
    (typeof document !== 'undefined' && document.visibilityState === 'hidden')
    || !readOnlineStatus()
  );
}

export function useAttentionSummaries({ active, sessionKeys, signal, forceSignal, keySignals }: Options): Record<string, ThreadSummary> {
  const [summaries, setSummaries] = useState<Record<string, ThreadSummary>>({});
  const settledRef = useRef<Map<string, string>>(new Map());
  const schedulerRef = useRef<SchedulerState | null>(null);
  const uniqueKeys = [...new Set(sessionKeys.filter(Boolean))];
  const keysId = uniqueKeys.join('\n');
  const keySignalsId = keySignals
    ? uniqueKeys.map((key) => `${key}\u0000${keySignals[key] ?? ''}`).join('\u0001')
    : null;
  const effectSignal = keySignalsId !== null ? `${forceSignal ?? ''}\u0002${keySignalsId}` : signal;
  // Summaries are written by an agent turn (`agent`). A gateway that does not offer it has none to
  // give: nothing is asked, and every thread reads as having no summary rather than a failed one.
  const agentAbsent = useGatewayLacks('agent');
  const none = useMemo(
    () => (agentAbsent ? Object.fromEntries(keysId.split('\n').filter(Boolean).map((key) => [key, NO_SUMMARY])) : null),
    [agentAbsent, keysId],
  );

  // Lifecycle effect: owns the per-key/per-batch scheduler and pause/resume listeners while active.
  useEffect(() => {
    if (!active || agentAbsent) {
      settledRef.current.clear();
      schedulerRef.current?.dispose();
      schedulerRef.current = null;
      return;
    }

    const state: SchedulerState = {
      disposed: false,
      entries: new Map(),
      activeBatches: new Set(),
      wakeTimer: undefined,
      forceRefPending: true,
      useKeySignals: false,
      lastForce: undefined,
      pumpDue: () => {},
      scheduleNextWake: () => {},
      abortObsoleteBatches: () => {},
      dispose: () => {},
    };

    const clearWakeTimer = () => {
      if (state.wakeTimer !== undefined) {
        clearTimeout(state.wakeTimer);
        state.wakeTimer = undefined;
      }
    };

    const isItemCurrent = (key: string, stamp: string): boolean => {
      const entry = state.entries.get(key);
      return Boolean(entry && entry.stamp === stamp);
    };

    const recordSettled = (answered: Record<string, ThreadSummary>, items: Array<{ key: string; stamp: string }>, failed: boolean) => {
      if (!state.useKeySignals) return;
      for (const { key, stamp } of items) {
        const entry = answered[key];
        if (!failed && isSettledSummary(entry)) {
          settledRef.current.delete(key);
          settledRef.current.set(key, stamp);
        } else {
          settledRef.current.delete(key);
        }
      }
      while (settledRef.current.size > MAX_SETTLED_CACHE) {
        const oldest = settledRef.current.keys().next().value;
        if (oldest === undefined) break;
        settledRef.current.delete(oldest);
      }
    };

    const mergeState = (
      answered: Record<string, ThreadSummary>,
      degradeKeys: string[],
    ) => {
      const shouldForceRef = state.forceRefPending;
      state.forceRefPending = false;
      startTransition(() => {
        setSummaries((prev) => {
          let changed = false;
          const next: Record<string, ThreadSummary> = { ...prev };
          for (const [key, value] of Object.entries(answered)) {
            const merged = mergeAnsweredEntry(prev[key], value);
            if (!summaryEqual(next[key], merged)) {
              next[key] = merged;
              changed = true;
            }
          }
          for (const key of degradeKeys) {
            const degraded = degradeSummary(next[key]);
            if (!summaryEqual(next[key], degraded)) {
              next[key] = degraded;
              changed = true;
            }
          }
          return changed || shouldForceRef ? next : prev;
        });
      });
    };

    const scheduleNextWake = () => {
      clearWakeTimer();
      if (state.disposed) return;
      let earliest = Number.POSITIVE_INFINITY;
      for (const entry of state.entries.values()) {
        if (entry.held) continue;
        if ((entry.status === 'backoff' || entry.status === 'reask') && entry.nextAt < earliest) {
          earliest = entry.nextAt;
        }
      }
      if (!Number.isFinite(earliest)) return;
      const delay = Math.max(0, earliest - Date.now());
      state.wakeTimer = setTimeout(() => {
        state.wakeTimer = undefined;
        state.pumpDue();
      }, delay);
    };

    const runWave = async (waveItems: Array<{ key: string; stamp: string }>) => {
      const chunks = chunkKeys(waveItems, SUMMARY_CLIENT_BATCH_SIZE);
      for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
        if (state.disposed) return;
        const activeItems = chunks[chunkIndex].filter(({ key, stamp }) => {
          const entry = state.entries.get(key);
          return Boolean(entry && entry.stamp === stamp && entry.status === 'in-flight');
        });
        if (activeItems.length === 0) continue;

        const batchController = new AbortController();
        const batch: ActiveBatch = { items: activeItems, controller: batchController };
        state.activeBatches.add(batch);

        try {
          const next = await fetchChunkWithTimeout(
            activeItems.map((item) => item.key),
            batchController.signal,
          );
          state.activeBatches.delete(batch);
          if (state.disposed) return;
          // Every chat in this batch moved on; the batches after it are still owed.
          if (batchController.signal.aborted) continue;

          const liveItems = activeItems.filter(({ key, stamp }) => isItemCurrent(key, stamp));
          if (liveItems.length === 0) continue;

          recordSettled(next, liveItems, false);
          const toMerge: Record<string, ThreadSummary> = {};
          const toDegrade: string[] = [];
          const now = Date.now();
          for (const { key } of liveItems) {
            const entry = state.entries.get(key)!;
            const summary = next[key];
            if (!summary) {
              toDegrade.push(key);
              entry.status = 'reask';
              entry.nextAt = now + SUMMARY_REASK_MS;
              continue;
            }
            if (isSettledSummary(summary)) {
              toMerge[key] = summary;
              entry.status = 'settled';
              entry.nextAt = 0;
              continue;
            }
            if (summary.status === 'pending') {
              if (entry.polls >= SUMMARY_MAX_POLLS) {
                toDegrade.push(key);
                entry.status = 'reask';
                entry.nextAt = now + SUMMARY_REASK_MS;
              } else {
                toMerge[key] = summary;
                const delay = SUMMARY_POLL_DELAYS_MS[Math.min(entry.polls, SUMMARY_POLL_DELAYS_MS.length - 1)];
                entry.polls += 1;
                if (isSummariesPaused()) {
                  entry.status = 'backoff';
                  entry.held = true;
                  entry.nextAt = now + delay;
                } else {
                  entry.status = 'backoff';
                  entry.nextAt = now + delay;
                }
              }
              continue;
            }
            toMerge[key] = summary;
            entry.status = 'reask';
            entry.nextAt = now + SUMMARY_REASK_MS;
          }
          mergeState(toMerge, toDegrade);
          scheduleNextWake();
        } catch {
          state.activeBatches.delete(batch);
          if (state.disposed) return;
          if (batchController.signal.aborted) continue;

          const liveItems = activeItems.filter(({ key, stamp }) => isItemCurrent(key, stamp));
          if (!readOnlineStatus()) {
            for (let rem = chunkIndex; rem < chunks.length; rem += 1) {
              for (const { key, stamp } of chunks[rem]) {
                if (!isItemCurrent(key, stamp)) continue;
                const entry = state.entries.get(key)!;
                entry.status = 'queued';
                entry.held = true;
                entry.nextAt = 0;
              }
            }
            return;
          }
          if (liveItems.length === 0) continue;

          recordSettled({}, liveItems, true);
          const now = Date.now();
          for (const { key } of liveItems) {
            const entry = state.entries.get(key)!;
            entry.status = 'reask';
            entry.nextAt = now + SUMMARY_REASK_MS;
          }
          mergeState({}, liveItems.map((item) => item.key));
          scheduleNextWake();
        }
      }
      scheduleNextWake();
    };

    const pumpDue = () => {
      if (state.disposed) return;
      const now = Date.now();
      if (isSummariesPaused()) {
        for (const entry of state.entries.values()) {
          if (entry.status === 'queued' || ((entry.status === 'backoff' || entry.status === 'reask') && entry.nextAt <= now)) {
            entry.held = true;
          }
        }
        return;
      }
      const due: Array<{ key: string; stamp: string }> = [];
      for (const [key, entry] of state.entries) {
        if (entry.status === 'queued') {
          entry.status = 'in-flight';
          entry.held = false;
          entry.nextAt = 0;
          due.push({ key, stamp: entry.stamp });
        } else if ((entry.status === 'backoff' || entry.status === 'reask') && entry.nextAt <= now) {
          if (entry.status === 'reask') entry.polls = 0;
          entry.status = 'in-flight';
          entry.held = false;
          entry.nextAt = 0;
          due.push({ key, stamp: entry.stamp });
        }
      }
      if (due.length > 0) void runWave(due);
      scheduleNextWake();
    };

    const abortObsoleteBatches = () => {
      for (const batch of [...state.activeBatches]) {
        const hasLiveKey = batch.items.some(({ key, stamp }) => isItemCurrent(key, stamp));
        if (!hasLiveKey) {
          state.activeBatches.delete(batch);
          batch.controller.abort();
        }
      }
    };

    const resumeIfHeld = () => {
      if (state.disposed || isSummariesPaused()) return;
      const now = Date.now();
      let anyResumed = false;
      for (const entry of state.entries.values()) {
        const dueWhileAway =
          entry.held
          || entry.status === 'queued'
          || ((entry.status === 'backoff' || entry.status === 'reask') && entry.nextAt <= now);
        if (!dueWhileAway) continue;
        entry.held = false;
        entry.polls = 0;
        entry.status = 'queued';
        entry.nextAt = 0;
        anyResumed = true;
      }
      if (anyResumed) pumpDue();
      else scheduleNextWake();
    };

    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      resumeIfHeld();
    };
    const unsubscribeOnline = subscribeToOnlineStatus((online) => {
      if (!online) return;
      resumeIfHeld();
    });
    document.addEventListener('visibilitychange', onVisible);

    state.pumpDue = pumpDue;
    state.scheduleNextWake = scheduleNextWake;
    state.abortObsoleteBatches = abortObsoleteBatches;
    state.dispose = () => {
      state.disposed = true;
      clearWakeTimer();
      for (const batch of state.activeBatches) batch.controller.abort();
      state.activeBatches.clear();
      state.entries.clear();
      document.removeEventListener('visibilitychange', onVisible);
      unsubscribeOnline();
    };

    schedulerRef.current = state;
    return () => {
      state.dispose();
      if (schedulerRef.current === state) schedulerRef.current = null;
    };
  }, [active, agentAbsent]);

  // Reconciliation effect: updates only added, removed, or re-stamped keys without aborting unrelated batches.
  useEffect(() => {
    const state = schedulerRef.current;
    if (!active || agentAbsent || !state || state.disposed) return;

    const keys = keysId ? keysId.split('\n') : [];
    const useKeySignals = keySignalsId !== null;
    state.useKeySignals = useKeySignals;

    const desiredStamps = new Map<string, string>();
    if (useKeySignals) {
      const effectiveForce = forceSignal ?? '';
      const forceChanged = state.lastForce !== undefined && state.lastForce !== effectiveForce;
      if (forceChanged) {
        settledRef.current.clear();
        state.forceRefPending = true;
      }
      state.lastForce = effectiveForce;
      if (keySignalsId) {
        for (const entry of keySignalsId.split('\u0001')) {
          const cut = entry.indexOf('\u0000');
          if (cut > 0) desiredStamps.set(entry.slice(0, cut), `${effectiveForce}\u0000${entry.slice(cut + 1)}`);
        }
      }
    } else {
      const signalChanged = state.lastForce !== undefined && state.lastForce !== signal;
      if (signalChanged) state.forceRefPending = true;
      state.lastForce = signal;
      for (const key of keys) desiredStamps.set(key, signal);
    }

    const desiredKeySet = new Set(keys);
    for (const key of [...state.entries.keys()]) {
      if (!desiredKeySet.has(key)) state.entries.delete(key);
    }

    for (const key of keys) {
      const stamp = desiredStamps.get(key) ?? '';
      const existing = state.entries.get(key);
      if (existing && existing.stamp === stamp) continue;
      if (useKeySignals && settledRef.current.get(key) === stamp) {
        state.entries.set(key, {
          stamp,
          status: 'settled',
          polls: 0,
          nextAt: 0,
          held: false,
        });
      } else {
        state.entries.set(key, {
          stamp,
          status: 'queued',
          polls: 0,
          nextAt: 0,
          held: false,
        });
      }
    }

    state.abortObsoleteBatches();
    state.pumpDue();
  }, [active, agentAbsent, keysId, keySignalsId, effectSignal, forceSignal, signal]);

  return none ?? summaries;
}
