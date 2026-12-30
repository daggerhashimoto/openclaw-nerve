/**
 * Read the runs of all listed jobs, 20 at a time, for the lanes of the Crons panel and for the Desk's
 * Today and Now. Each GET has its own timeout.
 * Re-read when the job or local day changes. Malformed/missing history keeps prior
 * receipts and names the failed job; so does a read the gateway broke off, whose receipts
 * still count. Fetching pauses while hidden or offline.
 */

import { startTransition, useEffect, useMemo, useRef, useState } from 'react';
import { cronRunsUrl, type CronJob } from './useCrons';
import { fetchGatewayRoute, gatewayRouteEpochNow, useGatewayRouteEpoch } from '@/lib/gatewayMethods';
import { isGatewayUnsupported } from '@/lib/gatewayPolicy';
import { readOnlineStatus, subscribeToOnlineStatus } from '@/pwa/online';
import type { SourceStatus } from '@/features/attention/types';
import { parseReceiptPage, toMs, type CronRunEntry, type ReceiptPage } from '../cronReceipts';

const CRON_RUNS_BATCH_SIZE = 20;
export const CRON_RUNS_TIMEOUT_MS = 15_000;
const LOADING_STATUS: SourceStatus = { state: 'loading' };

function isPageVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden';
}

function canPoll(): boolean {
  return isPageVisible() && readOnlineStatus();
}

/** What `loadCronRuns` gives for a job whose run history the gateway does not offer: read, with nothing to show. */
export const CRON_RUNS_UNAVAILABLE = 'unavailable';

/**
 * Unlike `useCrons().fetchRuns`, a failure or malformed payload throws, so the digest can say the job
 * was not read. A gateway without run history answers `CRON_RUNS_UNAVAILABLE`, which is neither.
 */
export async function loadCronRuns(id: string, signal?: AbortSignal, since?: number): Promise<ReceiptPage | typeof CRON_RUNS_UNAVAILABLE> {
  const res = await fetchGatewayRoute(cronRunsUrl(id), { signal, headers: since === undefined ? undefined : { 'X-Nerve-Run-Since': String(since) } });
  const data = await res.json().catch(() => null) as {
    ok?: boolean;
    result?: { entries?: unknown; runs?: unknown } | unknown[];
    error?: string;
  } | null;
  // No run history on this gateway: no runs to put in the day, which is not a failed read
  if (isGatewayUnsupported(data)) return CRON_RUNS_UNAVAILABLE;
  if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  return parseReceiptPage(data.result, id);
}

/** Fetches one job's runs with an independent timeout linked to `parentSignal`. */
async function loadCronRunsWithTimeout(id: string, parentSignal: AbortSignal, since: number): Promise<ReceiptPage | typeof CRON_RUNS_UNAVAILABLE> {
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
    return await Promise.race([loadCronRuns(id, controller.signal, since), timeoutPromise]);
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId);
    parentSignal.removeEventListener('abort', onParentAbort);
  }
}

/** A read that broke off replaces what it reached. Older receipts of the window, already known, stay. */
function withPages(prev: Record<string, ReceiptPage>, read: Record<string, ReceiptPage>, since: number): Record<string, ReceiptPage> {
  const next = { ...prev, ...read };
  for (const [id, page] of Object.entries(read)) {
    if (!page.interrupted || !prev[id]) continue;
    // Manual records come from Nerve's own ledger, whole, so they do not say how far the read got.
    const reached = Math.min(...page.entries.filter((entry) => !entry.manual).map((entry) => entry.at));
    const last = new Set(page.entries.filter((entry) => entry.at === reached).map((entry) => entry.runId));
    const known = prev[id].entries.filter((entry) => !entry.manual && entry.at >= since
      && (entry.at < reached || (entry.at === reached && !last.has(entry.runId))));
    next[id] = { ...page, entries: [...page.entries, ...known] };
  }
  return next;
}

/** Now can look back further than today. A read that broke off before today began still holds today whole. */
function coversDay(page: ReceiptPage, dayStart: number): boolean {
  return page.completeAfter !== undefined && page.completeAfter < dayStart;
}

/** How a read ended: an error naming the jobs it could not read, or live. */
function settled(failures: string[]): SourceStatus {
  return failures.length ? { state: 'error', error: failures.join(', ') } : { state: 'live', checkedAt: Date.now() };
}

const NONE: readonly string[] = [];

const CRON_RUNS_RETRY_MS = [15_000, 30_000, 60_000] as const;

interface Options {
  active: boolean;
  crons: CronJob[];
  /** The crons list's own status; runs cannot be known before it answers. */
  cronsStatus: SourceStatus;
  dayStart: number;
  /** The Now board can need a longer lookback than today's receipts, and the lanes can show an earlier day. */
  since?: number;
  signal?: number;
}

export function useCronRuns({ active, crons, cronsStatus, dayStart, since = dayStart, signal = 0 }: Options): {
  runs: Record<string, CronRunEntry[]>;
  /** The whole window Now reads. */
  status: SourceStatus;
  /** Today's part of that window. */
  dayStatus: SourceStatus;
  /** Jobs whose receipts of today can be incomplete. */
  partialJobs: ReadonlySet<string>;
  /** Jobs whose history was asked for and not read, by id. Nothing may be said about their runs. */
  unreadJobs: ReadonlySet<string>;
  missingJobs: boolean;
} {
  const [pages, setPages] = useState<Record<string, ReceiptPage>>({});
  const [missingDay, setMissingDay] = useState<number>();
  const seenJobs = useRef<{ dayStart: number; ids: Set<string> }>({ dayStart, ids: new Set() });
  const [fetchStatus, setFetchStatus] = useState<SourceStatus>({ state: 'loading' });
  const [dayFetchStatus, setDayFetchStatus] = useState<SourceStatus>({ state: 'loading' });
  const [answered, setAnswered] = useState<string | null>(null);
  const [unread, setUnread] = useState<readonly string[]>(NONE);
  const liveSignatureRef = useRef<string | null>(null);
  const completedJobSigRef = useRef<Map<string, string>>(new Map());
  // Jobs read as "no run history on this gateway", by the connection that said so. That answer holds
  // for one connection: on the next they are read again. Only a gateway that gave it reruns anything.
  const unavailableOnRef = useRef<Map<string, number>>(new Map());
  const [unavailableSeen, setUnavailableSeen] = useState(false);
  const connection = useGatewayRouteEpoch();
  const unavailableConnection = unavailableSeen ? connection : -1;
  const prevSignalRef = useRef(signal);

  // A run can start yesterday and finish today. lastRunAtMs is a start time,
  // not a safe filter for receipt timestamps. Ask each listed job once per window.
  const signature = crons.length ? JSON.stringify(crons.map(job =>
    [job.id, job.name || job.id, job.lastRun ?? '', job.lastManualAtMs ?? 0, job.running, job.lastStatus])) : '';
  // What an answer is for: the same jobs on a new day, or over a longer window, are not answered yet.
  const question = signature && JSON.stringify([dayStart, since, signature]);

  useEffect(() => {
    if (!active || cronsStatus.state !== 'live') return;
    const ids = new Set(crons.map(job => job.id));
    const previous = seenJobs.current;
    if (previous.dayStart === dayStart) {
      for (const id of previous.ids) {
        if (ids.has(id)) continue;
        completedJobSigRef.current.delete(id);
        unavailableOnRef.current.delete(id);
        setMissingDay(dayStart);
      }
    }
    seenJobs.current = { dayStart, ids };
  }, [active, crons, cronsStatus.state, dayStart]);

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
    const asked = (JSON.parse(signature) as [string, string, string, number, boolean, string][]).map(
      ([id, name, lastRun, manual, running, status]) => ({
        id, name,
        // A skipped scheduler tick advances lastRun without necessarily writing a receipt.
        // Still read the history: older runs and manual receipts can belong to this window.
        expected: (manual >= since && manual > 0) || (status !== 'skipped' && (toMs(lastRun) ?? -1) >= since),
        jobSig: JSON.stringify([dayStart, since, lastRun, manual, running, status]),
      }),
    );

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
        liveSignatureRef.current = question;
        setFetchStatus((prev) => (prev.state === 'live' ? prev : settled([])));
        setDayFetchStatus((prev) => (prev.state === 'live' ? prev : settled([])));
        setAnswered((prev) => (prev === question ? prev : question));
        return;
      }
      controller?.abort();
      const nextController = new AbortController();
      controller = nextController;
      inFlight = true;
      try {
        const wasInitial = liveSignatureRef.current === null;
        const failures: string[] = [];
        const dayFailures: string[] = [];
        const notRead: string[] = [];
        const accepted: Record<string, ReceiptPage> = {};
        for (let i = 0; i < pending.length; i += CRON_RUNS_BATCH_SIZE) {
          const batch = pending.slice(i, i + CRON_RUNS_BATCH_SIZE);
          // The connection these reads are made on: an answer belongs to it, not to one that began since
          const batchConnection = gatewayRouteEpochNow();
          const results = await Promise.allSettled(
            batch.map(({ id }) => loadCronRunsWithTimeout(id, nextController.signal, since)),
          );
          if (cancelled || nextController.signal.aborted) return;
          const batchNext: Record<string, ReceiptPage> = {};
          results.forEach((result, offset) => {
            const { id, name, jobSig, expected } = batch[offset];
            if (result.status === 'rejected') {
              notRead.push(id);
              failures.push(name);
              dayFailures.push(name);
              return;
            }
            // The gateway keeps no run history: the job is read, with no runs to add, not a failure
            if (result.value === CRON_RUNS_UNAVAILABLE) {
              completedJobSigRef.current.set(id, jobSig);
              // Recorded for the connection it was asked on; if that is no longer this one, the next
              // render drops it and the job is read again here
              batchNext[id] = accepted[id] = { entries: [], partial: true, hasMore: false };
              unavailableOnRef.current.set(id, batchConnection);
              setUnavailableSeen(true);
              return;
            }
            const { entries, interrupted } = result.value;
            if ((expected && !entries.some((entry) => entry.at >= since)) || (interrupted && !entries.length)) {
              notRead.push(id);
              failures.push(name);
              dayFailures.push(name);
              return;
            }
            batchNext[id] = result.value;
            accepted[id] = result.value;
            // The rows below the break can hold the failure these recovered from: say so, and ask again
            if (interrupted) {
              failures.push(name);
              if (!coversDay(result.value, dayStart)) dayFailures.push(name);
            } else completedJobSigRef.current.set(id, jobSig);
          });
          // Publish intermediate batches while more remain; the final batch commits atomically with status below.
          if (i + CRON_RUNS_BATCH_SIZE < pending.length && Object.keys(batchNext).length > 0) {
            const applyRuns = () => setPages((prev) => withPages(prev, batchNext, since));
            if (wasInitial) startTransition(applyRuns);
            else applyRuns();
          }
        }
        if (cancelled || nextController.signal.aborted) return;
        const hasAccepted = Object.keys(accepted).length > 0;
        if (failures.length > 0) {
          liveSignatureRef.current = null;
          const finishError = () => {
            if (hasAccepted) setPages((prev) => withPages(prev, accepted, since));
            setFetchStatus(settled(failures));
            setDayFetchStatus(settled(dayFailures));
            setUnread(notRead);
            setAnswered(question);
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
          liveSignatureRef.current = question;
          const finishOk = () => {
            if (hasAccepted) setPages((prev) => withPages(prev, accepted, since));
            setFetchStatus(settled([]));
            setDayFetchStatus(settled([]));
            setUnread(NONE);
            setAnswered(question);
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
      if (liveSignatureRef.current !== question) {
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
  }, [active, signature, question, dayStart, since, signal, unavailableConnection]);

  // Only the jobs still in today's list count.
  const { runs, partialJobs } = useMemo(() => {
    const runs: Record<string, CronRunEntry[]> = {};
    const partialJobs = new Set<string>();
    for (const job of crons) {
      const page = pages[job.id];
      if (page?.entries?.length) runs[job.id] = page.entries;
      if (page?.partial && !coversDay(page, dayStart)) partialJobs.add(job.id);
    }
    return { runs, partialJobs };
  }, [crons, pages, dayStart]);

  const { status, dayStatus } = useMemo<{ status: SourceStatus; dayStatus: SourceStatus }>(() => {
    const both = (status: SourceStatus) => ({ status, dayStatus: status });
    // Without the cron list the runs cannot be asked; the Crons note speaks for both.
    if (cronsStatus.state !== 'live') return both(cronsStatus);
    if (!signature) return both({ state: 'live', checkedAt: cronsStatus.checkedAt });
    if (answered !== question) return both(LOADING_STATUS);
    return { status: fetchStatus, dayStatus: dayFetchStatus };
  }, [cronsStatus, signature, question, answered, fetchStatus, dayFetchStatus]);

  const unreadJobs = useMemo(() => new Set(unread), [unread]);
  return { runs, status, dayStatus, partialJobs, unreadJobs, missingJobs: missingDay === dayStart };
}
