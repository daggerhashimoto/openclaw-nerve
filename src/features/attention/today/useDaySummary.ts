/**
 * The Today paragraph: the day's compact facts posted to the server, which answers cached text
 * for facts it has seen and writes new text in the background. While it is `pending` the hook
 * polls with a back-off. New facts, or a new `signal` (Refresh, a periodic re-ask), ask again.
 *
 * When a request fails (HTTP error, timeout, malformed JSON, unexpected `{}` shape), when the
 * server returns `stale: true` or `status: 'error'`, or when fast polling exceeds
 * `DAY_SUMMARY_MAX_POLLS`, the hook settles cleanly out of infinite shimmer, preserves any prior
 * text for today, surfaces an error message for the quiet SourceLine, and keeps polling on a
 * bounded recovery cadence until the server recovers.
 */

import { useEffect, useState } from 'react';
import { readOnlineStatus, subscribeToOnlineStatus } from '@/pwa/online';
import { fetchGatewayRoute } from '@/lib/gatewayMethods';
import { isGatewayUnsupported } from '@/lib/gatewayPolicy';
import type { ThreadSummary } from '../useAttentionSummaries';

export const DAY_SUMMARY_URL = '/api/attention/day-summary';
/** Waits between polls while the text is being written; the last one repeats. */
export const DAY_SUMMARY_POLL_DELAYS_MS = [2_000, 4_000, 8_000, 15_000, 30_000];
export const DAY_SUMMARY_MAX_POLLS = 12;
/** Per-request timeout so a hung /api/attention/day-summary never stalls forever. */
export const DAY_SUMMARY_TIMEOUT_MS = 15_000;
/** Bounded recovery waits when stale, errored, or slow past fast polls; the last one repeats. */
export const DAY_SUMMARY_RECOVERY_DELAYS_MS = [60_000, 60_000, 120_000, 180_000, 300_000];

/**
 * `stale`: text was written for older facts that matter and not yet written again (the server is
 * backing off or a refresh request failed); shown like a pending one, as the previous reading.
 */
export type DaySummaryState = Omit<ThreadSummary, 'status'> & {
  status: 'ready' | 'pending' | 'error';
  stale?: boolean;
  error?: string;
};

const STATUSES = new Set(['ready', 'pending', 'error']);

export async function fetchDaySummary(facts: unknown, signal?: AbortSignal): Promise<DaySummaryState> {
  const res = await fetchGatewayRoute(DAY_SUMMARY_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ facts }),
    signal,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as { summary?: Record<string, unknown> } | null;
  // No brief on this gateway: a complete answer with nothing to say, so no slot and no retry
  if (isGatewayUnsupported(data)) return { status: 'ready' };
  const summary = data?.summary;
  if (!summary || typeof summary.status !== 'string' || !STATUSES.has(summary.status)) {
    throw new Error('Unexpected response');
  }
  return {
    status: summary.status as DaySummaryState['status'],
    ...(typeof summary.text === 'string' && summary.text.trim() ? { text: summary.text.trim() } : {}),
    ...(typeof summary.updatedAt === 'number' ? { updatedAt: summary.updatedAt } : {}),
    ...(summary.stale === true ? { stale: true } : {}),
  };
}

type DayCounts = { sessions: number; done: number; merged: number; cronFailed: number };

/** A slow writer does not mean Desk lost its sources. Keep polling independently of this reading. */
export function dayReading(summary: DaySummaryState | undefined, facts: { counts: DayCounts; missing: string[] } | null): DaySummaryState | undefined {
  if (!facts || summary?.status !== 'error' || summary.error !== 'Timed out') return summary;
  const { sessions, done, merged, cronFailed } = facts.counts;
  const label = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;
  const progress = [label(sessions, 'session'), label(done, 'task') + ' completed', label(merged, 'PR') + ' merged'];
  if (cronFailed) progress.unshift(label(cronFailed, 'scheduled job') + ' failed');
  const prefix = facts.missing.length ? 'Partial count today' : 'Today';
  return { status: 'ready', text: `${prefix}: ${progress.join(', ')}.` };
}

interface Options {
  active: boolean;
  /** Null while the day is still loading: nothing is asked for a half-read day. */
  facts: unknown;
  signal: string;
}

export function useDaySummary({ active, facts, signal }: Options): DaySummaryState | undefined {
  const [state, setState] = useState<{ day?: string; summary?: DaySummaryState }>({});
  const factsId = active && facts ? JSON.stringify(facts) : '';
  const day = active && facts ? (facts as { day?: string }).day : undefined;

  useEffect(() => {
    if (!active || !factsId) return;
    const body = JSON.parse(factsId) as { day?: string };
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let polls = 0;
    let recoveryPolls = 0;
    let held = false;

    const clearTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    const isPaused = () => (
      (typeof document !== 'undefined' && document.visibilityState === 'hidden')
      || !readOnlineStatus()
    );

    const scheduleRecovery = () => {
      if (isPaused()) {
        held = true;
        return;
      }
      const delay = DAY_SUMMARY_RECOVERY_DELAYS_MS[Math.min(recoveryPolls, DAY_SUMMARY_RECOVERY_DELAYS_MS.length - 1)];
      recoveryPolls += 1;
      timer = setTimeout(() => {
        timer = undefined;
        void run();
      }, delay);
    };

    const run = async () => {
      if (isPaused()) {
        held = true;
        return;
      }
      const reqController = new AbortController();
      let timedOut = false;
      const onParentAbort = () => reqController.abort();
      controller.signal.addEventListener('abort', onParentAbort, { once: true });
      const timeoutId = setTimeout(() => {
        timedOut = true;
        reqController.abort();
      }, DAY_SUMMARY_TIMEOUT_MS);

      try {
        const next = await fetchDaySummary(body, reqController.signal);
        if (controller.signal.aborted) return;

        if (next.status === 'pending') {
          if (polls < DAY_SUMMARY_MAX_POLLS) {
            setState({ day: body.day, summary: next });
            if (isPaused()) {
              held = true;
              return;
            }
            const delay = DAY_SUMMARY_POLL_DELAYS_MS[Math.min(polls, DAY_SUMMARY_POLL_DELAYS_MS.length - 1)];
            polls += 1;
            timer = setTimeout(() => {
              timer = undefined;
              void run();
            }, delay);
          } else {
            // Fast polls exhausted: stop infinite shimmer while continuing bounded recovery polling.
            setState((prev) => {
              const keptText = next.text ?? (prev.day === body.day ? prev.summary?.text : undefined);
              const keptAt = next.updatedAt ?? (prev.day === body.day ? prev.summary?.updatedAt : undefined);
              return {
                day: body.day,
                summary: {
                  status: 'error',
                  error: 'Timed out',
                  ...(keptText ? { text: keptText, stale: true } : {}),
                  ...(keptAt !== undefined ? { updatedAt: keptAt } : {}),
                },
              };
            });
            scheduleRecovery();
          }
          return;
        }

        polls = 0;
        setState({ day: body.day, summary: next });
        if (next.stale || next.status === 'error') {
          scheduleRecovery();
        } else {
          recoveryPolls = 0;
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        if (!readOnlineStatus()) {
          held = true;
          return;
        }
        const reason = timedOut
          ? 'Timed out'
          : err instanceof Error && err.message.trim()
            ? err.message.trim()
            : 'Request failed';
        setState((prev) => (
          prev.day === body.day && prev.summary?.text
            ? { day: body.day, summary: { ...prev.summary, status: 'error', stale: true, error: reason } }
            : { day: body.day, summary: { status: 'error', error: reason } }
        ));
        scheduleRecovery();
      } finally {
        clearTimeout(timeoutId);
        controller.signal.removeEventListener('abort', onParentAbort);
      }
    };
    void run();

    const resumeIfHeld = () => {
      if (!held || isPaused()) return;
      held = false;
      clearTimer();
      polls = 0;
      void run();
    };

    const onVisibility = () => {
      if (document.visibilityState !== 'visible') return;
      resumeIfHeld();
    };

    const unsubscribeOnline = subscribeToOnlineStatus((online) => {
      if (!online) return;
      resumeIfHeld();
    });

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }

    return () => {
      controller.abort();
      clearTimer();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
      unsubscribeOnline();
    };
  }, [active, factsId, signal]);

  // Yesterday's text never stands for today.
  return state.day === day ? state.summary : undefined;
}
