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
import { normalizeCronJob, type CronJob } from '@/features/workspace/hooks/useCrons';
import { readOnlineStatus, subscribeToOnlineStatus } from '@/pwa/online';
import { fetchGatewayRoute, useGatewayLacks, useGatewayRouteUnsupported } from '@/lib/gatewayMethods';
import { isGatewayUnsupported } from '@/lib/gatewayPolicy';
import type { AttentionSource, SourceStatus } from './types';

type PolledSource = Exclude<AttentionSource, 'sessions' | 'approvals' | 'asks'>;

const TASKS_URL = '/api/kanban/tasks?limit=200';
const PROPOSALS_URL = '/api/kanban/proposals?status=pending';
const CRONS_URL = '/api/crons';
const KANBAN_POLL_MS = 5_000;
const CRONS_POLL_MS = 60_000;
export const REQUEST_TIMEOUT_MS = 20_000;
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

interface TasksPage {
  items: KanbanTask[];
  hasMore: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidTask(value: unknown): value is KanbanTask {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    typeof value.title === 'string' &&
    typeof value.status === 'string'
  );
}

function isValidProposal(value: unknown): value is KanbanProposal {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    typeof value.status === 'string' &&
    isRecord(value.payload)
  );
}

function isPageVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden';
}

function canPoll(): boolean {
  return isPageVisible() && readOnlineStatus();
}

async function readTasksPage(res: Response): Promise<TasksPage> {
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as { items?: unknown; hasMore?: unknown } | null;
  if (!Array.isArray(data?.items)) throw new Error('Unexpected response');
  const rawItems = data.items as unknown[];
  if (!rawItems.every(isValidTask)) throw new Error('Unexpected response');
  return { items: rawItems, hasMore: data.hasMore === true };
}

/** Every task, following `offset` until the server reports no more pages, deduplicated by id. */
async function loadTasks(signal: AbortSignal): Promise<KanbanTask[]> {
  const byId = new Map<string, KanbanTask>();
  let offset = 0;
  for (;;) {
    const url = offset === 0 ? TASKS_URL : `${TASKS_URL}&offset=${offset}`;
    const page = await readTasksPage(await fetch(url, { signal }));
    for (const item of page.items) {
      byId.set(item.id, item);
    }
    if (!page.hasMore || page.items.length === 0) return [...byId.values()];
    offset += page.items.length;
  }
}

async function loadProposals(signal: AbortSignal): Promise<KanbanProposal[]> {
  const res = await fetch(PROPOSALS_URL, { signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as { proposals?: unknown } | null;
  if (!Array.isArray(data?.proposals)) throw new Error('Unexpected response');
  const rawProposals = data.proposals as unknown[];
  if (!rawProposals.every(isValidProposal)) throw new Error('Unexpected response');
  return rawProposals;
}

/** Parsed the way `useCrons.fetchJobs` parses the same endpoint, rejecting missing jobs arrays. */
async function loadCrons(signal: AbortSignal): Promise<CronJob[]> {
  const res = await fetchGatewayRoute(CRONS_URL, { signal });
  const data = await res.json().catch(() => null) as {
    ok?: boolean;
    result?: { jobs?: unknown; details?: { jobs?: unknown } } | unknown[];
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
  return rawJobs.map(normalizeCronJob);
}

export function useAttentionSources(
  { active, kanbanEnabled, kanbanPollMs = KANBAN_POLL_MS }: { active: boolean; kanbanEnabled: boolean; kanbanPollMs?: number },
): AttentionSources {
  const [tasks, setTasks] = useState<KanbanTask[]>([]);
  const [proposals, setProposals] = useState<KanbanProposal[]>([]);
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
      const value = await Promise.race([load(controller.signal), timeoutPromise]);
      if (controller.signal.aborted) return;
      const serialized = JSON.stringify(value);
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
    [poll],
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
      id = setInterval(() => {
        void fetchTasks(true, false);
        void fetchProposals(true, false);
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
      if (id !== null) clearInterval(id);
      abort('tasks');
      abort('proposals');
    };
  }, [active, kanbanEnabled, kanbanPollMs, fetchTasks, fetchProposals, abort]);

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
