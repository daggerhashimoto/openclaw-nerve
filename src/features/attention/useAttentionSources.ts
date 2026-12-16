/**
 * Read-only polling of the three HTTP sources behind the Attention brief.
 * While the view is active, visible and online: tasks and proposals every 5 s (or `kanbanPollMs`,
 * which the background count sets slower), crons every 60 s, all fetched at once on activation. A tick is skipped while that source's
 * previous request is still pending. Requests time out cleanly via AbortController.
 * While inactive, hidden or offline nothing is requested; returning to visible or online
 * performs one coalesced catch-up refresh per enabled source.
 * Only GET requests are made, and a failed poll keeps the last good data.
 */

import { startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KanbanTask } from '@/features/kanban/types';
import type { KanbanProposal } from '@/features/kanban/hooks/useProposals';
import {
  BOARD_TASKS, BOARD_TIMEOUT_MS, DESK_TASKS, PENDING_PROPOSALS, boardTag, proposalReads, taskReads,
} from '@/features/kanban/lib/boardReads';
import { normalizeCronJob, type CronJob } from '@/features/workspace/hooks/useCrons';
import { readOnlineStatus, subscribeToOnlineStatus } from '@/pwa/online';
import { fetchGatewayRoute, useGatewayLacks, useGatewayRouteUnsupported } from '@/lib/gatewayMethods';
import { isGatewayUnsupported } from '@/lib/gatewayPolicy';
import type { AttentionSource, SourceStatus } from './types';

type PolledSource = Exclude<AttentionSource, 'sessions' | 'approvals' | 'asks'>;

const CRONS_URL = '/api/crons';
const KANBAN_POLL_MS = 5_000;
const CRONS_POLL_MS = 60_000;
export const REQUEST_TIMEOUT_MS = BOARD_TIMEOUT_MS;
const RESUME_COALESCE_MS = 250;

const LOADING: SourceStatus = { state: 'loading' };
const OFF: SourceStatus = { state: 'off' };
const NO_CRONS: CronJob[] = [];

export interface AttentionSources {
  tasks: KanbanTask[];
  proposals: KanbanProposal[];
  crons: CronJob[];
  sources: Record<PolledSource, SourceStatus>;
  /** Fetch every enabled source now. Does nothing while inactive, hidden or offline. */
  refresh: () => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPageVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden';
}

function canPoll(): boolean {
  return isPageVisible() && readOnlineStatus();
}

async function loadProposals(signal: AbortSignal) {
  return proposalReads.read(PENDING_PROPOSALS, signal);
}

/** Parsed the way `useCrons.fetchJobs` parses the same endpoint, rejecting missing jobs arrays. */
async function loadCrons(signal: AbortSignal): Promise<CronJob[]> {
  const res = await fetchGatewayRoute(CRONS_URL, { signal });
  const data = await res.json().catch(() => null) as {
    ok?: boolean;
    result?: { jobs?: unknown; details?: { jobs?: unknown }; partial?: boolean; hasMore?: boolean } | unknown[];
    error?: string;
  } | null;
  // No crons on this gateway: the source turns off (below), and nothing is listed meanwhile.
  if (isGatewayUnsupported(data)) return [];
  if (!res.ok || !data?.ok) throw new Error(data?.error || 'Failed to fetch crons');
  const result = data.result;
  const rawJobs = Array.isArray(result)
    ? result
    : isRecord(result) && Array.isArray(result.jobs)
      ? result.jobs
      : isRecord(result) && isRecord(result.details) && Array.isArray(result.details.jobs)
        ? result.details.jobs
        : null;
  if (!rawJobs || !rawJobs.every(isRecord)) throw new Error('Unexpected response');
  const jobs = rawJobs.map(normalizeCronJob);
  if (isRecord(result) && (result.partial === true || result.hasMore === true)) {
    return jobs.map(job => ({ ...job, listPartial: true }));
  }
  return jobs;
}

export function useAttentionSources(
  { active, kanbanEnabled, kanbanPollMs = KANBAN_POLL_MS, countsOnly = false }:
    { active: boolean; kanbanEnabled: boolean; kanbanPollMs?: number; countsOnly?: boolean },
): AttentionSources {
  const [tasks, setTasks] = useState<KanbanTask[]>([]);
  const [proposals, setProposals] = useState<KanbanProposal[]>([]);
  const tasksUrl = countsOnly ? BOARD_TASKS : DESK_TASKS;
  const loadTasks = useCallback((signal: AbortSignal) => taskReads.read(tasksUrl, signal), [tasksUrl]);
  const [crons, setCrons] = useState<CronJob[]>([]);
  // A gateway that listed its methods without cron.list has no crons: the source is off, as an
  // unused board is, rather than a source that could not be read.
  const cronListAbsent = useGatewayLacks('cron.list');
  const cronsRouteUnsupported = useGatewayRouteUnsupported(CRONS_URL);
  const cronsOff = cronListAbsent || cronsRouteUnsupported;
  const [fetchStatus, setFetchStatus] = useState<Record<PolledSource, SourceStatus>>({
    tasks: LOADING,
    proposals: LOADING,
    crons: LOADING,
  });
  const fetchStatusRef = useRef(fetchStatus);
  useLayoutEffect(() => {
    fetchStatusRef.current = fetchStatus;
  });
  const controllers = useRef<Partial<Record<PolledSource, AbortController>>>({});
  const timers = useRef<Partial<Record<PolledSource, ReturnType<typeof setTimeout>>>>({});
  const inFlight = useRef<Partial<Record<PolledSource, boolean>>>({});
  const lastSerialized = useRef<Partial<Record<PolledSource, string>>>({});
  const lastVisibilityResumeAt = useRef<number | null>(null);

  const clearTimer = useCallback((source: PolledSource) => {
    const timer = timers.current[source];
    if (timer !== undefined) {
      clearTimeout(timer);
      delete timers.current[source];
    }
  }, []);

  const abort = useCallback((source: PolledSource) => {
    clearTimer(source);
    controllers.current[source]?.abort();
    delete controllers.current[source];
    inFlight.current[source] = false;
  }, [clearTimer]);

  /**
   * One load. An explicit request (activation, Refresh) replaces an older one in flight; an
   * automatic poll tick is skipped while the previous request is still pending, so a slow
   * source can finish instead of being aborted by every tick. Hung requests time out cleanly.
   */
  const poll = useCallback(async <T,>(
    source: PolledSource,
    load: (signal: AbortSignal) => Promise<T>,
    apply: (value: T) => void,
    automatic: boolean,
    alwaysStampStatus = !automatic,
  ) => {
    if (!canPoll()) return;
    if (automatic && inFlight.current[source]) return;
    abort(source);
    const controller = new AbortController();
    controllers.current[source] = controller;
    inFlight.current[source] = true;
    let timedOut = false;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timers.current[source] = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new Error('Timed out'));
      }, REQUEST_TIMEOUT_MS);
    });
    try {
      const read = () => Promise.race([load(controller.signal), timeoutPromise]);
      const value = await read().catch(err => {
        // A write can invalidate the shared board read while Desk still wants a result.
        if (source !== 'crons' && !controller.signal.aborted && err?.name === 'AbortError') return read();
        throw err;
      });
      if (controller.signal.aborted) return;
      const serialized = boardTag(value) ?? JSON.stringify(value);
      const isInitial = lastSerialized.current[source] === undefined;
      const dataChanged = lastSerialized.current[source] !== serialized;
      const shouldUpdateStatus = fetchStatusRef.current[source].state !== 'live' || dataChanged || alwaysStampStatus;
      if (dataChanged || shouldUpdateStatus) {
        if (dataChanged) lastSerialized.current[source] = serialized;
        const nextStatus: SourceStatus | null = shouldUpdateStatus ? { state: 'live', checkedAt: Date.now() } : null;
        if (nextStatus) fetchStatusRef.current = { ...fetchStatusRef.current, [source]: nextStatus };
        const commit = () => {
          if (dataChanged) apply(value);
          if (nextStatus) setFetchStatus((prev) => ({ ...prev, [source]: nextStatus }));
        };
        if (isInitial) {
          startTransition(commit);
        } else {
          commit();
        }
      }
    } catch (err) {
      if (controller.signal.aborted && !timedOut) return;
      const error = timedOut ? 'Timed out' : (err instanceof Error ? err.message : String(err));
      const cur = fetchStatusRef.current[source];
      if (cur.state !== 'error' || cur.error !== error || alwaysStampStatus) {
        const nextStatus: SourceStatus = { state: 'error', error };
        fetchStatusRef.current = { ...fetchStatusRef.current, [source]: nextStatus };
        setFetchStatus((prev) => ({ ...prev, [source]: nextStatus }));
      }
    } finally {
      if (controllers.current[source] === controller) {
        clearTimer(source);
        inFlight.current[source] = false;
      }
    }
  }, [abort, clearTimer]);

  const fetchTasks = useCallback(
    (automatic = false, alwaysStampStatus = !automatic) =>
      poll('tasks', loadTasks, setTasks, automatic, alwaysStampStatus),
    [poll, loadTasks],
  );
  const fetchProposals = useCallback(
    (automatic = false, alwaysStampStatus = !automatic) =>
      poll('proposals', loadProposals, setProposals, automatic, alwaysStampStatus),
    [poll],
  );
  const fetchCrons = useCallback(
    (automatic = false, alwaysStampStatus = !automatic) =>
      poll('crons', loadCrons, setCrons, automatic, alwaysStampStatus),
    [poll],
  );

  useEffect(() => {
    if (!active || !kanbanEnabled) return;
    // The board may refresh faster than the background clock. Share only unfiltered results.
    const shared = (source: 'tasks' | 'proposals', rows: unknown[]) => {
      if (!countsOnly || !canPoll() || inFlight.current[source]) return false;
      lastSerialized.current[source] = boardTag(rows) ?? JSON.stringify(rows);
      const status: SourceStatus = { state: 'live', checkedAt: Date.now() };
      fetchStatusRef.current = { ...fetchStatusRef.current, [source]: status };
      setFetchStatus(prev => ({ ...prev, [source]: status }));
      return true;
    };
    const releaseTasks = taskReads.observe(tasksUrl, rows => {
      if (shared('tasks', rows)) setTasks(rows);
    });
    const releaseProposals = proposalReads.observe(PENDING_PROPOSALS, rows => {
      if (shared('proposals', rows)) setProposals(rows);
    });
    let id: ReturnType<typeof setInterval> | null = null;
    let paused = false;

    const stop = () => {
      if (id !== null) {
        clearInterval(id);
        id = null;
      }
      abort('tasks');
      abort('proposals');
      paused = true;
    };

    const start = (fromVisibility: boolean) => {
      if (id !== null) return;
      paused = false;
      if (fromVisibility) lastVisibilityResumeAt.current = Date.now();
      void fetchTasks(true, true);
      void fetchProposals(true, true);
      // The slower count can tick anywhere between two visible board reads.
      // Reuse a full board interval only while the count is healthy.
      const sharedWindow = countsOnly ? KANBAN_POLL_MS : undefined;
      id = setInterval(() => {
        if (fetchStatusRef.current.tasks.state !== 'live' || !taskReads.recentlyChecked(tasksUrl, sharedWindow)) {
          void fetchTasks(true, false);
        }
        if (fetchStatusRef.current.proposals.state !== 'live' || !proposalReads.recentlyChecked(PENDING_PROPOSALS, sharedWindow)) {
          void fetchProposals(true, false);
        }
      }, kanbanPollMs);
    };

    if (canPoll()) start(false);
    else paused = true;

    const onVisibility = () => {
      if (!isPageVisible()) {
        stop();
      } else if (paused && canPoll()) {
        start(true);
      }
    };
    const unsubscribeOnline = subscribeToOnlineStatus((online) => {
      if (!online) {
        stop();
      } else if (paused && canPoll()) {
        start(false);
      }
    });
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      unsubscribeOnline();
      releaseTasks();
      releaseProposals();
      if (id !== null) clearInterval(id);
      abort('tasks');
      abort('proposals');
    };
  }, [active, kanbanEnabled, kanbanPollMs, fetchTasks, fetchProposals, abort, tasksUrl, countsOnly]);

  useEffect(() => {
    if (!active || cronsOff) return;
    let id: ReturnType<typeof setInterval> | null = null;
    let paused = false;

    const stop = () => {
      if (id !== null) {
        clearInterval(id);
        id = null;
      }
      abort('crons');
      paused = true;
    };

    const start = (fromVisibility: boolean) => {
      if (id !== null) return;
      paused = false;
      if (fromVisibility) lastVisibilityResumeAt.current = Date.now();
      void fetchCrons(true, true);
      id = setInterval(() => {
        void fetchCrons(true, false);
      }, CRONS_POLL_MS);
    };

    if (canPoll()) start(false);
    else paused = true;

    const onVisibility = () => {
      if (!isPageVisible()) {
        stop();
      } else if (paused && canPoll()) {
        start(true);
      }
    };
    const unsubscribeOnline = subscribeToOnlineStatus((online) => {
      if (!online) {
        stop();
      } else if (paused && canPoll()) {
        start(false);
      }
    });
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      unsubscribeOnline();
      if (id !== null) clearInterval(id);
      abort('crons');
    };
  }, [active, cronsOff, fetchCrons, abort]);

  const refresh = useCallback(() => {
    if (!active || !canPoll()) return;
    if (
      lastVisibilityResumeAt.current !== null &&
      Date.now() - lastVisibilityResumeAt.current < RESUME_COALESCE_MS
    ) {
      return;
    }
    if (kanbanEnabled) {
      void fetchTasks();
      void fetchProposals();
    }
    if (!cronsOff) void fetchCrons();
  }, [active, kanbanEnabled, cronsOff, fetchTasks, fetchProposals, fetchCrons]);

  const sources = useMemo<Record<PolledSource, SourceStatus>>(() => ({
    tasks: kanbanEnabled ? fetchStatus.tasks : OFF,
    proposals: kanbanEnabled ? fetchStatus.proposals : OFF,
    crons: cronsOff ? OFF : fetchStatus.crons,
  }), [kanbanEnabled, cronsOff, fetchStatus]);

  return { tasks, proposals, crons: cronsOff ? NO_CRONS : crons, sources, refresh };
}
