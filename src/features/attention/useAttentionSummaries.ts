/**
 * "What happened" summaries, and the ask judged with each, for the board: one request for every
 * session it shows (today's chats, the Start here plate, open rows), repeated with a back-off
 * while any is still being summarized. The server answers cached summaries cheaply, so a new
 * `signal` (Refresh, a changed item, a finished reply) just asks again.
 *
 * The board holds its all-clear until every chat's ask has been read once (a chat read again keeps
 * its last answer meanwhile, see `asksRead` in buildBoard), so the hook never leaves a key
 * looking pending forever: a failed request, a request timeout, or polls run out while a key is
 * still pending marks that key `error` while keeping its previous good fields (including any
 * confirmed ask) so transient faults never wipe live rows. A key left unread, or read without its
 * ask judged (the server holds a failed run back for five minutes), is asked for again after
 * {@link SUMMARY_REASK_MS}, so a quiet board heals without a Refresh.
 *
 * Nothing is asked while the page is hidden (each ask can start a model run); a poll or ask that
 * falls due meanwhile waits, and runs as soon as the page is shown again.
 */

import { useEffect, useRef, useState } from 'react';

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
/** Per-request timeout so a hung summaries endpoint aborts cleanly instead of stalling forever. */
export const SUMMARY_FETCH_TIMEOUT_MS = 15_000;
const MAX_SETTLED_CACHE = 200;

const STATUSES = new Set<ThreadSummary['status']>(['ready', 'pending', 'error', 'empty']);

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
  const res = await fetch(SUMMARIES_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionKeys }),
    signal,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as { summaries?: unknown } | null;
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

  useEffect(() => {
    if (!active) {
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

    // Preserve previous good fields (including confirmed asks) on error or timeout while marking
    // the key `error`, so transient faults keep live rows on screen and surface a quiet warning.
    const mergeState = (
      answered: Record<string, ThreadSummary>,
      askedKeys: string[],
      { finalize = false, failed = false }: { finalize?: boolean; failed?: boolean } = {},
    ) => {
      const shouldForceRef = firstAnswer && forceNewRefOnFirst;
      firstAnswer = false;
      setSummaries((prev) => {
        let changed = false;
        const next: Record<string, ThreadSummary> = { ...prev };
        for (const [key, value] of Object.entries(answered)) {
          if (!summaryEqual(next[key], value)) {
            next[key] = value;
            changed = true;
          }
        }
        if (finalize) {
          for (const key of askedKeys) {
            const entry = next[key];
            if (failed || !(key in answered) || !entry || entry.status === 'pending') {
              const degraded: ThreadSummary = entry ? { ...entry, status: 'error' } : { status: 'error' };
              if (!summaryEqual(next[key], degraded)) {
                next[key] = degraded;
                changed = true;
              }
            }
          }
        }
        return changed || shouldForceRef ? next : prev;
      });
    };

    // Nothing else on a quiet board asks again, so a key left unread would stay so until Refresh.
    const reask = () => {
      timer = setTimeout(() => {
        polls = 0;
        void run();
      }, SUMMARY_REASK_MS);
    };

    const run = async () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        held = true;
        return;
      }
      const requestKeys = keySignalsId !== null
        ? targetKeys.filter((key) => settledRef.current.get(key) !== stamps.get(key))
        : targetKeys;
      if (requestKeys.length === 0) return;

      const reqController = new AbortController();
      const onOuterAbort = () => reqController.abort();
      controller.signal.addEventListener('abort', onOuterAbort, { once: true });
      let reqTimer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<never>((_, reject) => {
        reqTimer = setTimeout(() => {
          reqController.abort();
          reject(new Error(`Summaries request timed out after ${Math.round(SUMMARY_FETCH_TIMEOUT_MS / 1000)}s`));
        }, SUMMARY_FETCH_TIMEOUT_MS);
      });

      try {
        const next = await Promise.race([
          fetchSummaries(requestKeys, reqController.signal),
          timeoutPromise,
        ]);
        if (controller.signal.aborted) return;
        recordSettled(next, requestKeys, false);
        const pending = requestKeys.some((key) => next[key]?.status === 'pending');
        // Done polling: a key the answer left out (or still pending) ends as error, so its
        // shimmer stops while preserving any previous good fields.
        if (!pending || polls >= SUMMARY_MAX_POLLS) {
          mergeState(next, requestKeys, { finalize: true });
          // Left unread: out of the answer, still pending, failed, or read without its ask judged.
          if (requestKeys.some((key) => !next[key] || next[key].status === 'pending' || next[key].status === 'error' || (next[key].status === 'ready' && !next[key].judged))) reask();
          return;
        }
        mergeState(next, requestKeys);
        const delay = SUMMARY_POLL_DELAYS_MS[Math.min(polls, SUMMARY_POLL_DELAYS_MS.length - 1)];
        polls += 1;
        timer = setTimeout(() => { void run(); }, delay);
      } catch {
        // The board preserves last good summary fields and says the chats could not be read.
        if (controller.signal.aborted) return;
        recordSettled({}, requestKeys, true);
        mergeState({}, requestKeys, { finalize: true, failed: true });
        reask();
      } finally {
        if (reqTimer !== undefined) clearTimeout(reqTimer);
        controller.signal.removeEventListener('abort', onOuterAbort);
      }
    };
    void run();
    const onVisible = () => {
      if (document.visibilityState !== 'visible' || !held) return;
      held = false;
      polls = 0;
      void run();
    };
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      controller.abort();
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [active, keysId, keySignalsId, effectSignal, forceSignal]);

  return summaries;
}
