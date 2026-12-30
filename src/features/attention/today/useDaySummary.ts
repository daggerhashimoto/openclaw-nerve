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

import { useEffect, useRef, useState } from 'react';
import { readOnlineStatus, subscribeToOnlineStatus } from '@/pwa/online';
import { fetchGatewayRoute } from '@/lib/gatewayMethods';
import { isGatewayUnsupported } from '@/lib/gatewayPolicy';
import type { ThreadSummary } from '../useAttentionSummaries';

export const DAY_SUMMARY_URL = '/api/attention/day-summary';
/** Waits between polls while the text is being written. */
export const DAY_SUMMARY_POLL_DELAYS_MS = [2_000, 4_000, 8_000, 15_000, 30_000];
export const DAY_SUMMARY_MAX_POLLS = DAY_SUMMARY_POLL_DELAYS_MS.length;
/** Changing facts or a refresh must not restart the wait for the first sentence. */
const MAX_WAIT_MS = 60_000;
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

interface Options {
  active: boolean;
  /** Null while the day is still loading: nothing is asked for a half-read day. */
  facts: { day: string; [key: string]: unknown } | null;
  signal: string;
}

export function useDaySummary({ active, facts, signal }: Options): DaySummaryState | undefined {
  const [state, setState] = useState<{ day?: string; summary?: DaySummaryState }>({});
  const factsId = active && facts ? JSON.stringify(facts) : '';
  const day = active ? facts?.day : undefined;
  // A zero deadline means the error stays visible during background recovery.
  const pending = useRef<{ day?: string; deadline: number } | null>(null);

  useEffect(() => {
    if (!active || !factsId) return;
    const body: unknown = JSON.parse(factsId);
    let request: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let polls = 0;
    let recoveryPolls = 0;
    let held = false;

    const isPaused = () => (
      (typeof document !== 'undefined' && document.visibilityState === 'hidden')
      || !readOnlineStatus()
    );

    const schedule = (delay: number) => {
      if (isPaused()) {
        held = true;
        return;
      }
      timer = setTimeout(() => void run(), delay);
    };

    const recover = () => {
      const index = Math.min(recoveryPolls++, DAY_SUMMARY_RECOVERY_DELAYS_MS.length - 1);
      schedule(DAY_SUMMARY_RECOVERY_DELAYS_MS[index]);
    };

    const fail = (error: string, next?: DaySummaryState) => {
      pending.current = { day, deadline: 0 };
      setState((prev) => {
        // A pending response may deliberately omit unsafe text after an urgent change.
        const kept = next ?? (prev.day === day ? prev.summary : undefined);
        return {
          day,
          summary: {
            status: 'error', error,
            ...(kept?.text ? { text: kept.text, updatedAt: kept.updatedAt, stale: true } : {}),
          },
        };
      });
      recover();
    };

    const run = async () => {
      if (isPaused()) {
        held = true;
        return;
      }
      if (!pending.current || pending.current.day !== day) pending.current = { day, deadline: Date.now() + MAX_WAIT_MS };
      const { deadline } = pending.current;
      const remaining = deadline ? deadline - Date.now() : DAY_SUMMARY_TIMEOUT_MS;
      if (remaining <= 0) {
        fail('Timed out');
        return;
      }

      request = new AbortController();
      const { signal: requestSignal } = request;
      // Settle here, not in catch: neither the transport nor response.json() has to honor abort.
      timer = setTimeout(() => {
        request?.abort();
        fail('Timed out');
      }, Math.min(remaining, DAY_SUMMARY_TIMEOUT_MS));

      let next: DaySummaryState;
      try {
        next = await fetchDaySummary(body, requestSignal);
      } catch (err) {
        if (requestSignal.aborted) return;
        clearTimeout(timer);
        if (!readOnlineStatus()) {
          held = true;
          return;
        }
        fail(err instanceof Error && err.message.trim() ? err.message.trim() : 'Request failed');
        return;
      }
      if (requestSignal.aborted) return;
      clearTimeout(timer);

      if (next.status === 'pending') {
        const left = deadline - Date.now();
        if (left <= 0 || polls >= DAY_SUMMARY_MAX_POLLS) {
          fail('Timed out', next);
          return;
        }
        setState({ day, summary: next });
        schedule(Math.min(left, DAY_SUMMARY_POLL_DELAYS_MS[polls++]));
        return;
      }

      polls = 0;
      pending.current = next.status === 'error' ? { day, deadline: 0 } : null;
      setState({ day, summary: next });
      if (next.stale || next.status === 'error') recover();
      else recoveryPolls = 0;
    };
    void run();

    const resumeIfHeld = () => {
      if (!held || isPaused()) return;
      held = false;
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
      request?.abort();
      clearTimeout(timer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
      unsubscribeOnline();
    };
  }, [active, day, factsId, signal]);

  // Yesterday's text never stands for today.
  return state.day === day ? state.summary : undefined;
}
