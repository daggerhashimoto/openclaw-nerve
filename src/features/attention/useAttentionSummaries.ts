/**
 * "What happened" summaries, and the ask judged with each, for the board: one request for every
 * session it shows (today's chats, the Start here plate, open rows), repeated with a back-off
 * while any is still being summarized. The server answers cached summaries cheaply, so a new
 * `signal` (Refresh, a changed item, a finished reply) just asks again.
 *
 * The board holds its all-clear until every chat's ask has been read once (a chat read again keeps
 * its last answer meanwhile, see `asksRead` in buildBoard), so the hook never leaves a key
 * looking pending forever: a failed request, or polls run out while a key is still pending,
 * marks that key `error` (keeping any text it had). A key left unread, or read without its ask
 * judged (the server holds a failed run back for five minutes), is asked for again after
 * {@link SUMMARY_REASK_MS}, so a quiet board heals without a Refresh.
 *
 * Nothing is asked while the page is hidden (each ask can start a model run); a poll or ask that
 * falls due meanwhile waits, and runs as soon as the page is shown again.
 */

import { useEffect, useState } from 'react';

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

const STATUSES = new Set<ThreadSummary['status']>(['ready', 'pending', 'error', 'empty']);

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
  const data = (await res.json()) as { summaries?: Record<string, unknown> } | null;
  const out: Record<string, ThreadSummary> = {};
  for (const key of sessionKeys) {
    const summary = readSummary(data?.summaries?.[key]);
    if (summary) out[key] = summary;
  }
  return out;
}

interface Options {
  /** The board is on screen; nothing is requested while it is not. */
  active: boolean;
  /** Sessions of the items shown as cards or Start here. */
  sessionKeys: string[];
  /** Any change asks again. */
  signal: string;
}

export function useAttentionSummaries({ active, sessionKeys, signal }: Options): Record<string, ThreadSummary> {
  const [summaries, setSummaries] = useState<Record<string, ThreadSummary>>({});
  const keysId = [...new Set(sessionKeys.filter(Boolean))].join('\n');

  useEffect(() => {
    if (!active || !keysId) return;
    const keys = keysId.split('\n');
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let polls = 0;
    // An ask that fell due while the page was hidden, to make once it shows.
    let held = false;

    // A key still pending reads as not read. A failed request leaves every key not read, and so
    // does an answer that leaves a key out: its text stays to show, but an earlier judgment no
    // longer counts, so a new question since cannot pass for an all-clear.
    const giveUp = (answered: Record<string, ThreadSummary>, failed = false) => setSummaries((prev) => {
      const next = { ...prev, ...answered };
      for (const key of keys) {
        const entry = next[key];
        if (failed || !(key in answered)) {
          next[key] = { status: 'error', ...(entry?.text ? { text: entry.text } : {}), ...(entry?.updatedAt !== undefined ? { updatedAt: entry.updatedAt } : {}) };
        } else if (!entry || entry.status === 'pending') {
          next[key] = { ...entry, status: 'error' };
        }
      }
      return next;
    });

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
      try {
        const next = await fetchSummaries(keys, controller.signal);
        if (controller.signal.aborted) return;
        const pending = keys.some((key) => next[key]?.status === 'pending');
        // Done polling: a key the answer left out (or still pending) ends as not read, so its
        // shimmer stops.
        if (!pending || polls >= SUMMARY_MAX_POLLS) {
          giveUp(next);
          // Left unread: out of the answer, still pending, failed, or read without its ask judged.
          if (keys.some((key) => !next[key] || next[key].status === 'pending' || next[key].status === 'error' || (next[key].status === 'ready' && !next[key].judged))) reask();
          return;
        }
        setSummaries((prev) => ({ ...prev, ...next }));
        const delay = SUMMARY_POLL_DELAYS_MS[Math.min(polls, SUMMARY_POLL_DELAYS_MS.length - 1)];
        polls += 1;
        timer = setTimeout(() => { void run(); }, delay);
      } catch {
        // The rows simply show no summary; the board says the chats could not be read.
        if (controller.signal.aborted) return;
        giveUp({}, true);
        reask();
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
  }, [active, keysId, signal]);

  return summaries;
}
