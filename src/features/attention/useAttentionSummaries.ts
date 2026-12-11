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

function chunkKeys(keys: readonly string[], size: number): string[][] {
  const chunks: string[][] = [];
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

export function useAttentionSummaries({ active, sessionKeys, signal, forceSignal, keySignals }: Options): Record<string, ThreadSummary> {
  const [summaries, setSummaries] = useState<Record<string, ThreadSummary>>({});
  const settledRef = useRef<Map<string, string>>(new Map());
  const lastForceRef = useRef<string | undefined>(undefined);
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

  useEffect(() => {
    if (!active || agentAbsent) {
      settledRef.current.clear();
      return;
    }
    if (!keysId) return;
    const keys = keysId.split('\n');
    const stamps = new Map<string, string>();
    let targetKeys = keys;
    let forceNewRefOnFirst = true;

    if (keySignalsId !== null) {
      const effectiveForce = forceSignal ?? '';
      const forceChanged = lastForceRef.current !== undefined && lastForceRef.current !== effectiveForce;
      if (forceChanged) {
        settledRef.current.clear();
      }
      lastForceRef.current = effectiveForce;
      for (const entry of keySignalsId.split('\u0001')) {
        const cut = entry.indexOf('\u0000');
        if (cut > 0) stamps.set(entry.slice(0, cut), `${effectiveForce}\u0000${entry.slice(cut + 1)}`);
      }
      targetKeys = keys.filter((key) => settledRef.current.get(key) !== stamps.get(key));
      if (targetKeys.length === 0) return;
      forceNewRefOnFirst = forceChanged || settledRef.current.size === 0;
    }

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let polls = 0;
    // An ask that fell due while the page was hidden, to make once it shows.
    let held = false;
    let firstAnswer = true;

    const recordSettled = (answered: Record<string, ThreadSummary>, askedKeys: string[], failed: boolean) => {
      if (keySignalsId === null) return;
      for (const key of askedKeys) {
        const entry = answered[key];
        if (!failed && isSettledSummary(entry)) {
          const stamp = stamps.get(key);
          if (stamp !== undefined) {
            settledRef.current.delete(key);
            settledRef.current.set(key, stamp);
          }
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
      askedKeys: string[],
      { finalize = false, failed = false }: { finalize?: boolean; failed?: boolean } = {},
    ) => {
      const shouldForceRef = firstAnswer && forceNewRefOnFirst;
      firstAnswer = false;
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
        if (finalize) {
          for (const key of askedKeys) {
            const entry = next[key];
            if (failed || !(key in answered) || !entry || entry.status === 'pending') {
              const degraded = degradeSummary(entry);
              if (!summaryEqual(next[key], degraded)) {
                next[key] = degraded;
                changed = true;
              }
            }
          }
        }
        return changed || shouldForceRef ? next : prev;
      });
      });
    };

    // Nothing else on a quiet board asks again, so a key left unread would stay so until Refresh.
    const reask = () => {
      if (isPaused()) {
        held = true;
        return;
      }
      timer = setTimeout(() => {
        timer = undefined;
        polls = 0;
        void run();
      }, SUMMARY_REASK_MS);
    };

    const isPaused = () => (
      (typeof document !== 'undefined' && document.visibilityState === 'hidden')
      || !readOnlineStatus()
    );

    const run = async () => {
      if (isPaused()) {
        held = true;
        return;
      }
      const requestKeys = keySignalsId !== null
        ? targetKeys.filter((key) => settledRef.current.get(key) !== stamps.get(key))
        : targetKeys;
      if (requestKeys.length === 0) return;

      const chunks = chunkKeys(requestKeys, SUMMARY_CLIENT_BATCH_SIZE);
      const finalizeNow = polls >= SUMMARY_MAX_POLLS;
      let anyPending = false;
      let anyNeedsReask = false;

      for (const chunk of chunks) {
        if (controller.signal.aborted) return;
        try {
          const next = await fetchChunkWithTimeout(chunk, controller.signal);
          if (controller.signal.aborted) return;
          recordSettled(next, chunk, false);
          const chunkPending = chunk.some((key) => next[key]?.status === 'pending');
          if (chunkPending) anyPending = true;
          const chunkFinalize = !chunkPending || finalizeNow;
          mergeState(next, chunk, { finalize: chunkFinalize });
          if (
            chunkFinalize
            && chunk.some((key) => !next[key] || next[key].status === 'pending' || next[key].status === 'error' || (next[key].status === 'ready' && !next[key].judged))
          ) {
            anyNeedsReask = true;
          }
        } catch {
          // Preserve confirmed ask fallbacks and drop stale all-clear flags so the board warns.
          if (controller.signal.aborted) return;
          if (!readOnlineStatus()) {
            held = true;
            return;
          }
          recordSettled({}, chunk, true);
          mergeState({}, chunk, { finalize: true, failed: true });
          anyNeedsReask = true;
        }
      }

      if (controller.signal.aborted) return;
      if (anyPending && !finalizeNow) {
        if (isPaused()) {
          held = true;
          return;
        }
        const delay = SUMMARY_POLL_DELAYS_MS[Math.min(polls, SUMMARY_POLL_DELAYS_MS.length - 1)];
        polls += 1;
        timer = setTimeout(() => {
          timer = undefined;
          void run();
        }, delay);
        return;
      }
      if (anyNeedsReask) reask();
    };
    void run();
    const resumeIfHeld = () => {
      if (!held || isPaused()) return;
      held = false;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      polls = 0;
      void run();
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

    return () => {
      controller.abort();
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
      unsubscribeOnline();
    };
  }, [active, agentAbsent, keysId, keySignalsId, effectSignal, forceSignal]);

  return none ?? summaries;
}
