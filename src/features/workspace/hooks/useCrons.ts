/**
 * useCrons: fetch, toggle, run, add, update, and delete cron jobs.
 */

import { useState, useCallback, useEffect, useRef } from 'react';
import { fetchGatewayRoute, useGatewayLacks, useGatewayRouteUnsupported } from '@/lib/gatewayMethods';
import { isGatewayUnsupported } from '@/lib/gatewayPolicy';

const CRONS_URL = '/api/crons';
/**
 * One job's run history. Each job keeps its own answer: without cron.runs the server still returns
 * a job's older manual runs on this host, so "not available" for one job says nothing about another.
 */
export function cronRunsUrl(id: string): string {
  return `/api/crons/${encodeURIComponent(id)}/runs`;
}

export interface CronDelivery {
  mode: string;
  channel?: string;
  to?: string;
}

export interface CronJob {
  id: string;
  name?: string;
  label?: string;
  enabled: boolean;
  // Schedule (normalized)
  scheduleKind: 'every' | 'cron' | 'at';
  schedule?: string;      // cron expr
  scheduleTz?: string;    // cron tz
  everyMs?: number;
  at?: string;            // ISO string
  // Payload
  payloadKind: 'agentTurn' | 'systemEvent';
  message?: string;       // agentTurn message or systemEvent text
  model?: string;
  sessionTarget?: 'main' | 'isolated';
  sessionKey?: string;
  /** The agent the gateway runs the job under, when the job names one. An edit keeps it. */
  agentId?: string;
  /** The agent the job actually runs as, when the gateway says (its own agent or the default). */
  effectiveAgentId?: string;
  // Delivery
  delivery?: CronDelivery;
  // State
  running?: boolean;
  nextRun?: string;
  lastRun?: string;
  lastStatus?: string;
  lastError?: string;
  lastDeliveryStatus?: string;
}

export interface CronRun {
  timestamp: string;
  status: string;
  duration?: number;
  error?: string;
  summary?: string;
}

export function normalizeCronJob(j: Record<string, unknown>): CronJob {
  const sched = (j.schedule || {}) as Record<string, unknown>;
  const payload = (j.payload || {}) as Record<string, unknown>;
  const state = (j.state || {}) as Record<string, unknown>;
  const delivery = (j.delivery || undefined) as CronDelivery | undefined;

  const scheduleKind = (sched.kind as string) || (sched.everyMs ? 'every' : sched.expr ? 'cron' : sched.at ? 'at' : 'every');

  return {
    id: (j.id || j.jobId || '') as string,
    name: (j.name || j.label || '') as string,
    label: (j.label || j.name || '') as string,
    enabled: (j.enabled as boolean) ?? true,
    // Schedule
    scheduleKind: scheduleKind as CronJob['scheduleKind'],
    schedule: sched.expr as string | undefined,
    scheduleTz: sched.tz as string | undefined,
    everyMs: sched.everyMs as number | undefined,
    at: sched.at as string | undefined,
    // Payload
    payloadKind: (payload.kind as string) === 'systemEvent' ? 'systemEvent' : 'agentTurn',
    message: (payload.message || payload.text || '') as string,
    model: payload.model as string | undefined,
    sessionTarget:
      (j.sessionTarget as string) === 'main' || (j.sessionTarget as string) === 'isolated'
        ? (j.sessionTarget as 'main' | 'isolated')
        : undefined,
    sessionKey:
      typeof j.sessionKey === 'string' && j.sessionKey.trim().length > 0
        ? j.sessionKey
        : undefined,
    agentId:
      typeof j.agentId === 'string' && j.agentId.trim().length > 0
        ? j.agentId
        : undefined,
    effectiveAgentId: [j.effectiveAgentId, j.agentId].find((id): id is string => typeof id === 'string' && id.trim().length > 0),
    // Delivery
    delivery: delivery?.mode ? delivery : undefined,
    // State
    running: typeof state.runningAtMs === 'number' && state.runningAtMs > 0,
    nextRun: state.nextRunAtMs
      ? new Date(state.nextRunAtMs as number).toISOString()
      : undefined,
    lastRun: state.lastRunAtMs
      ? new Date(state.lastRunAtMs as number).toISOString()
      : undefined,
    lastStatus: state.lastStatus as string | undefined,
    lastError: state.lastError as string | undefined,
    lastDeliveryStatus: state.lastDeliveryStatus as string | undefined,
  };
}

/** How often the jobs are loaded again while the Crons tab is in view. */
const CRONS_POLL_MS = 30_000;
/** How long after Run now the jobs are loaded again. The gateway answers when the run is queued, so the reload straight after still shows the run before. */
const CRONS_RUN_REFRESH_MS = 5_000;

/**
 * Hook to list, create, update, delete, and toggle cron jobs via the gateway API.
 * While `active` (the Crons tab is in view) the jobs are loaded again on a timer, so a run's result,
 * a failure and the next-run times do not go stale. Nothing is asked while the page is hidden.
 */
export function useCrons({ active = false, loadBadge = true }: { active?: boolean; loadBadge?: boolean } = {}) {
  const [jobs, setJobs] = useState<CronJob[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fetchedRef = useRef(false);
  const inFlightRef = useRef(0);
  /** The message of the last failed load, so a later good one takes down that banner and no other. */
  const loadErrorRef = useRef<string | null>(null);
  const runRefreshRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  // A gateway that listed its methods without cron.list has no crons to show: nothing is asked for.
  // The route answering "not available on this gateway" means the same until the next connection.
  const listAbsent = useGatewayLacks('cron.list');
  const routeUnsupported = useGatewayRouteUnsupported(CRONS_URL);
  const unavailable = listAbsent || routeUnsupported;

  const setErrorState = useCallback((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    setError(message);
  }, []);

  // A quiet load is a background reload: no spinner, and the banner only moves for its own failure
  const loadJobs = useCallback(async (quiet: boolean) => {
    if (!quiet) {
      setIsLoading(true);
      setError(null);
      loadErrorRef.current = null;
    }
    inFlightRef.current += 1;
    try {
      const res = await fetchGatewayRoute(CRONS_URL);
      const data = await res.json().catch(() => null) as { ok?: boolean; result?: { jobs?: unknown[]; details?: { jobs?: unknown[] } }; error?: string } | null;
      if (isGatewayUnsupported(data)) {
        setJobs([]);
        return;
      }
      if (!res.ok || !data?.ok) throw new Error(data?.error || 'Failed to fetch crons');
      const rawJobs = data.result?.jobs || data.result?.details?.jobs || (Array.isArray(data.result) ? data.result : []);
      setJobs((rawJobs as Record<string, unknown>[]).map(normalizeCronJob));
      const failed = loadErrorRef.current;
      if (failed !== null) {
        loadErrorRef.current = null;
        setError(current => (current === failed ? null : current));
      }
    } catch (err) {
      loadErrorRef.current = err instanceof Error ? err.message : String(err);
      setErrorState(err);
    } finally {
      inFlightRef.current -= 1;
      if (!quiet) setIsLoading(false);
    }
  }, [setErrorState]);

  // Takes no argument, so it can sit straight on an onClick
  const fetchJobs = useCallback(() => loadJobs(false), [loadJobs]);

  // An off-screen board reader may already be supplying the badge.
  useEffect(() => {
    if ((active || loadBadge) && !fetchedRef.current && !unavailable) {
      fetchedRef.current = true;
      fetchJobs();
    }
  }, [active, loadBadge, fetchJobs, unavailable]);

  // While the tab is in view: load now, then every 30 s, and again when the page comes back. A hidden
  // page asks for nothing, and a request still waiting is waited for rather than queued behind.
  useEffect(() => {
    if (!active || unavailable) return;
    const poll = () => {
      if (document.visibilityState === 'hidden' || inFlightRef.current > 0) return;
      void loadJobs(true);
    };
    poll();
    const timer = setInterval(poll, CRONS_POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') poll();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [active, unavailable, loadJobs]);

  useEffect(() => () => clearTimeout(runRefreshRef.current), []);

  const toggleJob = useCallback(async (id: string, enabled: boolean) => {
    try {
      const res = await fetch(`/api/crons/${encodeURIComponent(id)}/toggle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
      const data = await res.json().catch(() => null) as { ok?: boolean; error?: string } | null;
      if (!res.ok || !data?.ok) throw new Error(data?.error || 'Failed to toggle');
      setJobs(prev => prev.map(j => j.id === id ? { ...j, enabled } : j));
      return true;
    } catch (err) {
      setErrorState(err);
      return false;
    }
  }, [setErrorState]);

  const runJob = useCallback(async (id: string) => {
    try {
      const res = await fetch(`/api/crons/${encodeURIComponent(id)}/run`, { method: 'POST' });
      const data = await res.json().catch(() => null) as { ok?: boolean; ran?: boolean; reason?: string; error?: string } | null;
      if (!res.ok || !data?.ok) throw new Error(data?.error || 'Failed to run');
      // The gateway can decline to start a run (ok with ran: false). No new run
      // began, so leave lastRun alone and tell the user why.
      if (data.ran === false) {
        throw new Error(data.reason === 'already-running'
          ? 'This job is already running.'
          : `The job was not started${data.reason ? ` (${data.reason})` : ''}.`);
      }
      const nowIso = new Date().toISOString();
      setJobs(prev => prev.map(job => (
        job.id === id
          ? { ...job, lastRun: nowIso }
          : job
      )));
      // The run is only queued; look again once it has had time to start (the poll follows it from there)
      clearTimeout(runRefreshRef.current);
      runRefreshRef.current = setTimeout(() => { void loadJobs(true); }, CRONS_RUN_REFRESH_MS);
      return true;
    } catch (err) {
      setErrorState(err);
      return false;
    }
  }, [loadJobs, setErrorState]);

  const fetchRuns = useCallback(async (id: string): Promise<CronRun[]> => {
    try {
      const res = await fetchGatewayRoute(cronRunsUrl(id));
      const data = await res.json().catch(() => null) as {
        ok?: boolean;
        result?: { entries?: unknown[]; runs?: unknown[]; details?: { entries?: unknown[] } };
        error?: string;
      } | null;
      // No run history on this gateway: none to list, and the row says so (useGatewayRouteUnsupported)
      if (isGatewayUnsupported(data)) return [];
      if (!res.ok || !data?.ok) throw new Error(data?.error || 'Failed to fetch runs');
      const rawRuns = data.result?.entries || data.result?.runs || data.result?.details?.entries || (Array.isArray(data.result) ? data.result : []);
      return (rawRuns as Record<string, unknown>[]).map(r => ({
        timestamp: r.timestamp as string || (r.ts ? new Date(r.ts as number).toISOString() : ''),
        status: (r.status as string) || 'unknown',
        duration: (r.durationMs as number) ?? (r.duration as number),
        error: r.error as string | undefined,
        summary: r.summary as string | undefined,
      }));
    } catch {
      return [];
    }
  }, []);

  const addJob = useCallback(async (job: Record<string, unknown>) => {
    try {
      const res = await fetch('/api/crons', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ job }),
      });
      const data = await res.json().catch(() => null) as { ok?: boolean; error?: string } | null;
      if (!res.ok || !data?.ok) throw new Error(data?.error || 'Failed to add cron');
      await fetchJobs();
      return true;
    } catch (err) {
      setErrorState(err);
      return false;
    }
  }, [fetchJobs, setErrorState]);

  const updateJob = useCallback(async (id: string, patch: Record<string, unknown>) => {
    try {
      const res = await fetch(`/api/crons/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ patch }),
      });
      const data = await res.json().catch(() => null) as { ok?: boolean; error?: string } | null;
      if (!res.ok || !data?.ok) throw new Error(data?.error || 'Failed to update cron');
      await fetchJobs();
      return true;
    } catch (err) {
      setErrorState(err);
      return false;
    }
  }, [fetchJobs, setErrorState]);

  const deleteJob = useCallback(async (id: string) => {
    try {
      const res = await fetch(`/api/crons/${encodeURIComponent(id)}`, { method: 'DELETE' });
      const data = await res.json().catch(() => null) as { ok?: boolean; error?: string } | null;
      if (!res.ok || !data?.ok) throw new Error(data?.error || 'Failed to delete');
      setJobs(prev => prev.filter(j => j.id !== id));
      return true;
    } catch (err) {
      setErrorState(err);
      return false;
    }
  }, [setErrorState]);

  const activeCount = jobs.filter(j => j.enabled).length;

  return {
    jobs, isLoading, error, activeCount, fetchJobs, toggleJob, runJob, fetchRuns, addJob, updateJob, deleteJob,
    /** The gateway does not offer crons: the tab says so instead of listing. */
    unavailable,
  };
}

/** What `useCrons` returns: the one instance the Workspace panel shares between its tab badge and the Crons tab. */
export type CronsState = ReturnType<typeof useCrons>;
