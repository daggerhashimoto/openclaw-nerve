/**
 * Run history for the cron jobs that ran today, for the Today digest. Every job whose last run
 * falls on or after `dayStart` is asked in bounded batches, each with `GET /api/crons/:id/runs`
 * and its own request timeout, and again when that last run changes. Read-only. A job that could
 * not be read, returned a malformed payload, or returned no runs for today makes the source an
 * error that names it; runs already read are kept. Fetching pauses while hidden or offline.
 */

import { startTransition, useEffect, useMemo, useRef, useState } from 'react';
import { cronRunsUrl, type CronJob } from '@/features/workspace/hooks/useCrons';
import { fetchGatewayRoute, gatewayRouteEpochNow, useGatewayRouteEpoch } from '@/lib/gatewayMethods';
import { isGatewayUnsupported } from '@/lib/gatewayPolicy';
import { readOnlineStatus, subscribeToOnlineStatus } from '@/pwa/online';
import type { SourceStatus } from '../types';
import type { CronRunEntry } from './buildDay';

/** Legacy export kept for compatibility; all jobs that ran today are now loaded in bounded batches. */
export const MAX_CRON_JOBS = 30;
const CRON_RUNS_BATCH_SIZE = 20;
export const CRON_RUNS_TIMEOUT_MS = 15_000;
const LOADING_STATUS: SourceStatus = { state: 'loading' };

function isPageVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden';
}

function canPoll(): boolean {
  return isPageVisible() && readOnlineStatus();
}

function toMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : undefined;
  }
  return undefined;
}

/** One run entry as the route passes it through from the gateway (or Nerve's manual runs). */
export function normalizeCronRun(raw: Record<string, unknown>): CronRunEntry | null {
  const at = toMs(raw.ts) ?? toMs(raw.runAtMs) ?? toMs(raw.timestamp);
  if (at === undefined) return null;
  const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
  const runAt = toMs(raw.runAtMs);
  return {
    at,
    ...(runAt !== undefined ? { runAt } : {}),
    status: text(raw.status) ?? 'unknown',
    error: text(raw.error),
    summary: text(raw.summary),
    durationMs: typeof raw.durationMs === 'number' ? raw.durationMs : undefined,
    sessionKey: text(raw.sessionKey),
  };
}

/** What `loadCronRuns` gives for a job whose run history the gateway does not offer: read, with nothing to show. */
export const CRON_RUNS_UNAVAILABLE = 'unavailable';

/**
 * Unlike `useCrons().fetchRuns`, a failure or malformed payload throws, so the digest can say the job
 * was not read. A gateway without run history answers `CRON_RUNS_UNAVAILABLE`, which is neither.
 */
export async function loadCronRuns(id: string, signal?: AbortSignal): Promise<CronRunEntry[] | typeof CRON_RUNS_UNAVAILABLE> {
  const res = await fetchGatewayRoute(cronRunsUrl(id), { signal });
  const data = await res.json().catch(() => null) as {
    ok?: boolean;
    result?: { entries?: unknown; runs?: unknown } | unknown[];
    error?: string;
  } | null;
  // No run history on this gateway: no runs to put in the day, which is not a failed read
  if (isGatewayUnsupported(data)) return CRON_RUNS_UNAVAILABLE;
  if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  const result = data.result;
  const raw = Array.isArray(result)
    ? result
    : result && typeof result === 'object' && Array.isArray(result.entries)
      ? result.entries
      : result && typeof result === 'object' && Array.isArray(result.runs)
        ? result.runs
        : null;
  if (!raw) throw new Error('Unexpected response');
  return (raw as unknown[])
    .map((entry) => (entry && typeof entry === 'object' && !Array.isArray(entry) ? normalizeCronRun(entry as Record<string, unknown>) : null))
    .filter((entry): entry is CronRunEntry => entry !== null);
}

/** Fetches one job's runs with an independent timeout linked to `parentSignal`. */
async function loadCronRunsWithTimeout(id: string, parentSignal: AbortSignal): Promise<CronRunEntry[] | typeof CRON_RUNS_UNAVAILABLE> {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (parentSignal.aborted) {
    controller.abort();
    throw new DOMException('The operation was aborted.', 'AbortError');
  }
  parentSignal.addEventListener('abort', onParentAbort, { once: true });

  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timeoutId = setTimeout(() => {
      controller.abort();
      reject(new Error('Timed out'));
    }, CRON_RUNS_TIMEOUT_MS);
  });

  try {
    return await Promise.race([loadCronRuns(id, controller.signal), timeoutPromise]);
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId);
    parentSignal.removeEventListener('abort', onParentAbort);
  }
}

const CRON_RUNS_RETRY_MS = [15_000, 30_000, 60_000] as const;

interface Options {
  active: boolean;
  crons: CronJob[];
  /** The crons list's own status; runs cannot be known before it answers. */
  cronsStatus: SourceStatus;
  dayStart: number;
  signal?: number;
}

export function useCronRuns({ active, crons, cronsStatus, dayStart, signal = 0 }: Options): {
  runs: Record<string, CronRunEntry[]>;
  status: SourceStatus;
} {
  const [runs, setRuns] = useState<Record<string, CronRunEntry[]>>({});
  const [fetchStatus, setFetchStatus] = useState<SourceStatus>({ state: 'loading' });
  const [answered, setAnswered] = useState<string | null>(null);
  const liveSignatureRef = useRef<string | null>(null);
  const completedJobSigRef = useRef<Map<string, string>>(new Map());
  // Jobs read as "no run history on this gateway", by the connection that said so. That answer holds
  // for one connection: on the next they are read again. Only a gateway that gave it reruns anything.
  const unavailableOnRef = useRef<Map<string, number>>(new Map());
  const [unavailableSeen, setUnavailableSeen] = useState(false);
  const connection = useGatewayRouteEpoch();
  const unavailableConnection = unavailableSeen ? connection : -1;
  const prevSignalRef = useRef(signal);

  const jobs = useMemo(
    () => crons.filter((job) => (toMs(job.lastRun) ?? 0) >= dayStart),
    [crons, dayStart],
  );
  const signature = jobs.length > 0 ? JSON.stringify(jobs.map((job) => [job.id, job.name || job.id, job.lastRun ?? ''])) : '';

  useEffect(() => {
    const forceAll = signal !== prevSignalRef.current;
    prevSignalRef.current = signal;
    if (forceAll) {
      completedJobSigRef.current.clear();
      liveSignatureRef.current = null;
    }
    for (const [id, on] of unavailableOnRef.current) {
      if (on === unavailableConnection) continue;
      unavailableOnRef.current.delete(id);
      completedJobSigRef.current.delete(id);
      liveSignatureRef.current = null;
    }
    if (!active || !signature) return;
    let cancelled = false;
    let controller: AbortController | null = null;
    let inFlight = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let retryAttempt = 0;
    const asked = (JSON.parse(signature) as [string, string, string][]).map(([id, name, lastRun]) => ({
      id,
      name,
      jobSig: `${dayStart}:${lastRun}`,
    }));

    const clearRetry = () => {
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    };

    const run = async () => {
      if (cancelled || !canPoll() || inFlight) return;
      clearRetry();
      const pending = asked.filter(({ id, jobSig }) => completedJobSigRef.current.get(id) !== jobSig);
      if (pending.length === 0) {
        liveSignatureRef.current = signature;
        setFetchStatus((prev) => (prev.state === 'live' ? prev : { state: 'live', checkedAt: Date.now() }));
        setAnswered((prev) => (prev === signature ? prev : signature));
        return;
      }
      controller?.abort();
      const nextController = new AbortController();
      controller = nextController;
      inFlight = true;
      try {
        const wasInitial = liveSignatureRef.current === null;
        const failures: string[] = [];
        const accepted: Record<string, CronRunEntry[]> = {};
        for (let i = 0; i < pending.length; i += CRON_RUNS_BATCH_SIZE) {
          const batch = pending.slice(i, i + CRON_RUNS_BATCH_SIZE);
          // The connection these reads are made on: an answer belongs to it, not to one that began since
          const batchConnection = gatewayRouteEpochNow();
          const results = await Promise.allSettled(
            batch.map(({ id }) => loadCronRunsWithTimeout(id, nextController.signal)),
          );
          if (cancelled || nextController.signal.aborted) return;
          const batchNext: Record<string, CronRunEntry[]> = {};
          results.forEach((result, offset) => {
            const { id, name, jobSig } = batch[offset];
            if (result.status === 'rejected') {
              failures.push(name);
              return;
            }
            // The gateway keeps no run history: the job is read, with no runs to add, not a failure
            if (result.value === CRON_RUNS_UNAVAILABLE) {
              completedJobSigRef.current.set(id, jobSig);
              // Recorded for the connection it was asked on; if that is no longer this one, the next
              // render drops it and the job is read again here
              unavailableOnRef.current.set(id, batchConnection);
              setUnavailableSeen(true);
              return;
            }
            if (!result.value.some((entry) => entry.at >= dayStart)) {
              failures.push(name);
              return;
            }
            batchNext[id] = result.value;
            accepted[id] = result.value;
            completedJobSigRef.current.set(id, jobSig);
          });
          // Publish intermediate batches while more remain; the final batch commits atomically with status below.
          if (i + CRON_RUNS_BATCH_SIZE < pending.length && Object.keys(batchNext).length > 0) {
            const applyRuns = () => setRuns((prev) => ({ ...prev, ...batchNext }));
            if (wasInitial) startTransition(applyRuns);
            else applyRuns();
          }
        }
        if (cancelled || nextController.signal.aborted) return;
        const hasAccepted = Object.keys(accepted).length > 0;
        if (failures.length > 0) {
          liveSignatureRef.current = null;
          const finishError = () => {
            if (hasAccepted) setRuns((prev) => ({ ...prev, ...accepted }));
            setFetchStatus({ state: 'error', error: failures.join(', ') });
            setAnswered(signature);
          };
          if (wasInitial) startTransition(finishError);
          else finishError();
          if (retryAttempt < CRON_RUNS_RETRY_MS.length && canPoll()) {
            const delay = CRON_RUNS_RETRY_MS[retryAttempt++];
            retryTimer = setTimeout(() => {
              retryTimer = null;
              if (!cancelled && canPoll()) void run();
            }, delay);
          }
        } else {
          retryAttempt = 0;
          liveSignatureRef.current = signature;
          const finishOk = () => {
            if (hasAccepted) setRuns((prev) => ({ ...prev, ...accepted }));
            setFetchStatus({ state: 'live', checkedAt: Date.now() });
            setAnswered(signature);
          };
          if (wasInitial) startTransition(finishOk);
          else finishOk();
        }
      } finally {
        if (controller === nextController) {
          controller = null;
          inFlight = false;
        }
      }
    };

    const abortActive = () => {
      clearRetry();
      controller?.abort();
      controller = null;
      inFlight = false;
    };

    if (canPoll()) void run();

    const maybeResume = () => {
      if (!canPoll()) {
        abortActive();
        return;
      }
      if (liveSignatureRef.current !== signature) {
        retryAttempt = 0;
        void run();
      }
    };

    const onVisibility = () => { maybeResume(); };
    const unsubscribeOnline = subscribeToOnlineStatus(() => { maybeResume(); });
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      abortActive();
      document.removeEventListener('visibilitychange', onVisibility);
      unsubscribeOnline();
    };
  }, [active, signature, dayStart, signal, unavailableConnection]);

  // Only the jobs still in today's list count.
  const todays = useMemo(() => {
    const out: Record<string, CronRunEntry[]> = {};
    for (const job of jobs) if (runs[job.id]) out[job.id] = runs[job.id];
    return out;
  }, [jobs, runs]);

  const status = useMemo<SourceStatus>(() => {
    // Without the cron list the runs cannot be asked; the Crons note speaks for both.
    if (cronsStatus.state !== 'live') return cronsStatus;
    if (!signature) return { state: 'live', checkedAt: cronsStatus.checkedAt };
    if (answered === null) return LOADING_STATUS;
    return fetchStatus;
  }, [cronsStatus, signature, answered, fetchStatus]);

  return { runs: todays, status };
}
