/**
 * Run history for the cron jobs that ran today, for the Today digest. Every job whose last run
 * falls on or after `dayStart` is asked in bounded batches, each with `GET /api/crons/:id/runs`
 * and its own request timeout, and again when that last run changes. Read-only. A job that could
 * not be read, returned a malformed payload, or returned no runs for today makes the source an
 * error that names it; runs already read are kept. Fetching pauses while hidden or offline.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import type { CronJob } from '@/features/workspace/hooks/useCrons';
import { readOnlineStatus, subscribeToOnlineStatus } from '@/pwa/online';
import type { SourceStatus } from '../types';
import type { CronRunEntry } from './buildDay';

/** Legacy export kept for compatibility; all jobs that ran today are now loaded in bounded batches. */
export const MAX_CRON_JOBS = 30;
const CRON_RUNS_BATCH_SIZE = 20;
export const CRON_RUNS_TIMEOUT_MS = 15_000;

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

/** Unlike `useCrons().fetchRuns`, a failure or malformed payload throws, so the digest can say the job was not read. */
export async function loadCronRuns(id: string, signal?: AbortSignal): Promise<CronRunEntry[]> {
  const res = await fetch(`/api/crons/${encodeURIComponent(id)}/runs`, { signal });
  const data = await res.json().catch(() => null) as {
    ok?: boolean;
    result?: { entries?: unknown; runs?: unknown } | unknown[];
    error?: string;
  } | null;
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
async function loadCronRunsWithTimeout(id: string, parentSignal: AbortSignal): Promise<CronRunEntry[]> {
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

interface Options {
  active: boolean;
  crons: CronJob[];
  /** The crons list's own status; runs cannot be known before it answers. */
  cronsStatus: SourceStatus;
  dayStart: number;
}

export function useCronRuns({ active, crons, cronsStatus, dayStart }: Options): {
  runs: Record<string, CronRunEntry[]>;
  status: SourceStatus;
} {
  const [runs, setRuns] = useState<Record<string, CronRunEntry[]>>({});
  const [fetchStatus, setFetchStatus] = useState<SourceStatus>({ state: 'loading' });
  const [answered, setAnswered] = useState<string | null>(null);
  const liveSignatureRef = useRef<string | null>(null);

  const jobs = useMemo(
    () => crons.filter((job) => (toMs(job.lastRun) ?? 0) >= dayStart),
    [crons, dayStart],
  );
  const signature = jobs.length > 0 ? JSON.stringify(jobs.map((job) => [job.id, job.name || job.id, job.lastRun ?? ''])) : '';

  useEffect(() => {
    if (!active || !signature) return;
    let cancelled = false;
    let controller: AbortController | null = null;
    let inFlight = false;
    const asked = (JSON.parse(signature) as [string, string, string][]).map(([id, name]) => ({ id, name }));

    const run = async () => {
      if (cancelled || !canPoll() || inFlight) return;
      controller?.abort();
      const nextController = new AbortController();
      controller = nextController;
      inFlight = true;
      try {
        const failures: string[] = [];
        const next: Record<string, CronRunEntry[]> = {};
        for (let i = 0; i < asked.length; i += CRON_RUNS_BATCH_SIZE) {
          const batch = asked.slice(i, i + CRON_RUNS_BATCH_SIZE);
          const results = await Promise.allSettled(
            batch.map(({ id }) => loadCronRunsWithTimeout(id, nextController.signal)),
          );
          if (cancelled || nextController.signal.aborted) return;
          results.forEach((result, offset) => {
            const { id, name } = batch[offset];
            if (result.status === 'rejected') {
              failures.push(name);
              return;
            }
            if (!result.value.some((entry) => entry.at >= dayStart)) {
              failures.push(name);
              return;
            }
            next[id] = result.value;
          });
        }
        if (cancelled || nextController.signal.aborted) return;
        if (Object.keys(next).length > 0) {
          setRuns((prev) => ({ ...prev, ...next }));
        }
        if (failures.length > 0) {
          liveSignatureRef.current = null;
          setFetchStatus({ state: 'error', error: failures.join(', ') });
        } else {
          liveSignatureRef.current = signature;
          setFetchStatus({ state: 'live', checkedAt: Date.now() });
        }
        setAnswered(signature);
      } finally {
        if (controller === nextController) {
          controller = null;
          inFlight = false;
        }
      }
    };

    const abortActive = () => {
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
  }, [active, signature, dayStart]);

  // Only the jobs still in today's list count.
  const todays = useMemo(() => {
    const out: Record<string, CronRunEntry[]> = {};
    for (const job of jobs) if (runs[job.id]) out[job.id] = runs[job.id];
    return out;
  }, [jobs, runs]);

  let status: SourceStatus;
  // Without the cron list the runs cannot be asked; the Crons note speaks for both.
  if (cronsStatus.state !== 'live') status = cronsStatus;
  else if (!signature) status = { state: 'live', checkedAt: cronsStatus.checkedAt };
  else if (answered === null) status = { state: 'loading' };
  else status = fetchStatus;

  return { runs: todays, status };
}
