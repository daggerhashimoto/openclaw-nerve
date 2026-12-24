/**
 * useCrons: fetch, toggle, run, add, update, and delete cron jobs.
 */

import { parseReceiptPage, type CronRunEntry } from '../cronReceipts';
import { useState, useCallback, useEffect, useRef } from 'react';
import { fetchGatewayRoute, useGatewayLacks, useGatewayRouteEpoch, useGatewayRouteUnsupported } from '@/lib/gatewayMethods';
import { isGatewayUnsupported } from '@/lib/gatewayPolicy';

const CRONS_URL = '/api/crons';
/**
 * One job's run history. Each job keeps its own answer: without cron.runs the server still returns
 * a job's older manual runs on this host, so "not available" for one job says nothing about another.
 */
export function cronRunsUrl(id: string): string {
  return `/api/crons/${encodeURIComponent(id)}/runs`;
}

/** Said about a run history when it could not be read. The runs that are handed over then are none. */
export const RUNS_NOT_READ = 'Run history could not be read.';

export interface CronDelivery {
  mode: string;
  /** `owner`: OpenClaw finds the owner's own chat when it sends. */
  target?: string;
  channel?: string;
  to?: string;
  bestEffort?: boolean;
}

/**
 * How a save ended. `job` is the job as the gateway keeps it from now on. `latest` is the job as it is
 * now, when it was changed since it was opened.
 */
export type CronSave = { ok: true; job?: CronJob } | { ok: false; error: string; latest?: CronJob };

/** A run that was started with Run now in this window. */
export interface StartedRun {
  /** When it was pressed, by this browser's clock. */
  at: number;
  runId?: string;
}

export interface CronJob {
  id: string;
  name?: string;
  label?: string;
  /** The name for people that OpenClaw keeps beside the job's own. A job that has one is shown and renamed by it. */
  displayName?: string;
  enabled: boolean;
  /** Names this version of the job, so a save can tell whether somebody changed it meanwhile. */
  configRevision?: string;
  // Schedule (normalized). OpenClaw has more kinds than Nerve has fields for.
  scheduleKind: 'every' | 'cron' | 'at' | 'on-exit' | 'stream' | 'event';
  schedule?: string;
  scheduleTz?: string;
  everyMs?: number;
  anchorMs?: number;
  /** How far the starts of a cron schedule may spread; 0 for the exact minute. */
  staggerMs?: number;
  at?: string;
  // Payload
  payloadKind: 'agentTurn' | 'systemEvent' | 'command' | 'script';
  /** The job runs an agent, so it has a model. False for a chat event and for a command or a script. */
  runsAgent?: boolean;
  message?: string;
  /** What a job without an agent runs, to read. */
  command?: string;
  model?: string;
  thinking?: string;
  timeoutSeconds?: number;
  /** `main`, `isolated`, `current` (the chat it was made in) or `session:<name>`. */
  sessionTarget?: string;
  sessionKey?: string;
  /** The agent the gateway runs the job under, when the job names one. An edit keeps it. */
  agentId?: string;
  /** The agent the job actually runs as, when the gateway says (its own agent or the default). */
  effectiveAgentId?: string;
  // Delivery
  delivery?: CronDelivery;
  // State
  running?: boolean;
  /** When the run under way began. */
  runningAtMs?: number;
  nextRun?: string;
  lastRun?: string;
  lastManualAtMs?: number;
  listPartial?: boolean;
  lastStatus?: string;
  /** Failures in a row, by the gateway. A check that finds nothing to do ends the row and leaves `lastStatus`. */
  consecutiveErrors?: number;
  /** When the trigger of a job that has one was last checked, unless that check threw or ran out of time. */
  lastTriggerEvalAtMs?: number;
  /** When such a check last started a run. */
  lastTriggerFireAtMs?: number;
  lastError?: string;
  lastDeliveryStatus?: string;
}

export interface CronRun extends CronRunEntry {
  timestamp: string;
  duration?: number;
}

function toMs(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function toIsoDate(value: unknown): string | undefined {
  const ms = toMs(value);
  if (ms === undefined) return undefined;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export function normalizeCronJob(j: Record<string, unknown>): CronJob {
  const sched = (j.schedule || {}) as Record<string, unknown>;
  const payload = (j.payload || {}) as Record<string, unknown>;
  const state = (j.state || {}) as Record<string, unknown>;
  const lastRun = state.schedulerLastRunAtMs ?? state.lastRunAtMs ?? j.lastRunAtMs;
  const rawDelivery = isRecord(j.delivery) ? j.delivery : undefined;
  const delivery: CronDelivery | undefined =
    rawDelivery && typeof rawDelivery.mode === 'string' && rawDelivery.mode
      ? {
          mode: rawDelivery.mode,
          ...(typeof rawDelivery.target === 'string' ? { target: rawDelivery.target } : {}),
          ...(typeof rawDelivery.channel === 'string' ? { channel: rawDelivery.channel } : {}),
          ...(typeof rawDelivery.to === 'string' ? { to: rawDelivery.to } : {}),
          ...(typeof rawDelivery.bestEffort === 'boolean' ? { bestEffort: rawDelivery.bestEffort } : {}),
        }
      : undefined;

  const scheduleKind = (sched.kind as string) || (sched.everyMs ? 'every' : sched.expr ? 'cron' : sched.at ? 'at' : 'every');

  return {
    id: (j.id || j.jobId || '') as string,
    name: (j.name || j.label || '') as string,
    label: (j.label || j.name || '') as string,
    ...(typeof j.displayName === 'string' && j.displayName.trim() ? { displayName: j.displayName.trim() } : {}),
    enabled: (j.enabled as boolean) ?? true,
    ...(typeof j.configRevision === 'string' && j.configRevision ? { configRevision: j.configRevision } : {}),
    // Schedule
    scheduleKind: scheduleKind as CronJob['scheduleKind'],
    schedule: sched.expr as string | undefined,
    scheduleTz: sched.tz as string | undefined,
    everyMs: sched.everyMs as number | undefined,
    anchorMs: typeof sched.anchorMs === 'number' && Number.isFinite(sched.anchorMs) ? sched.anchorMs : undefined,
    staggerMs: typeof sched.staggerMs === 'number' && Number.isFinite(sched.staggerMs) ? sched.staggerMs : undefined,
    // Older gateways may keep it as a number
    at: typeof sched.at === 'number' ? String(sched.at) : sched.at as string | undefined,
    // Payload
    payloadKind: payload.kind === 'systemEvent' || payload.kind === 'command' || payload.kind === 'script' ? payload.kind : 'agentTurn',
    command: Array.isArray(payload.argv) ? payload.argv.join(' ') : typeof payload.script === 'string' ? payload.script : undefined,
    runsAgent: payload.kind === undefined || payload.kind === 'agentTurn',
    message: (payload.message || payload.text || '') as string,
    model: payload.model as string | undefined,
    thinking: typeof payload.thinking === 'string' && payload.thinking.trim().length > 0 ? payload.thinking : undefined,
    timeoutSeconds: typeof payload.timeoutSeconds === 'number' && Number.isFinite(payload.timeoutSeconds)
      ? payload.timeoutSeconds
      : undefined,
    sessionTarget: typeof j.sessionTarget === 'string' && j.sessionTarget ? j.sessionTarget : undefined,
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
    delivery,
    // State
    running: typeof state.runningAtMs === 'number' && state.runningAtMs > 0,
    runningAtMs: typeof state.runningAtMs === 'number' && state.runningAtMs > 0 ? state.runningAtMs : undefined,
    nextRun: toIsoDate(state.nextRunAtMs),
    lastManualAtMs: typeof state.lastManualAtMs === 'number' ? state.lastManualAtMs : undefined,
    lastRun: toIsoDate(lastRun),
    lastStatus: (state.lastRunStatus ?? state.lastStatus ?? j.lastRunStatus) as string | undefined,
    consecutiveErrors: typeof state.consecutiveErrors === 'number' ? state.consecutiveErrors : undefined,
    lastTriggerEvalAtMs: toMs(state.lastTriggerEvalAtMs),
    lastTriggerFireAtMs: toMs(state.lastTriggerFireAtMs),
    lastError: state.lastError as string | undefined,
    lastDeliveryStatus: state.lastDeliveryStatus as string | undefined,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function decodeCronJobs(result: unknown): CronJob[] {
  const rawJobs = Array.isArray(result)
    ? result
    : isRecord(result) && Array.isArray(result.jobs)
      ? result.jobs
      : isRecord(result) && isRecord(result.details) && Array.isArray(result.details.jobs)
        ? result.details.jobs
        : null;
  if (!rawJobs || !rawJobs.every(isRecord)) {
    throw new Error('Unexpected response');
  }
  const jobs = rawJobs.map(normalizeCronJob);
  const listPartial = isRecord(result) && (
    result.partial === true
    || result.hasMore === true
    || (!Array.isArray(result.jobs) && isRecord(result.details) && (result.details.partial === true || result.details.hasMore === true))
  );
  return listPartial ? jobs.map(job => ({ ...job, listPartial: true })) : jobs;
}

/** How often the jobs are loaded again while the Crons tab is in view. */
const CRONS_POLL_MS = 30_000;
/** How long after Run now the jobs are loaded again. The gateway answers when the run is queued, so the reload straight after still shows the run before. */
const CRONS_RUN_REFRESH_MS = 5_000;

/**
 * Every reader of crons in this window hears of a run that one of them started, so that a cron's page
 * and the message box of its chat say the same.
 */
const readers = new Set<(id: string, run: StartedRun, byAnother: boolean) => void>();

/** The job in the answer to a save, when the gateway sent it along. */
function jobOf(result: unknown): CronJob | undefined {
  const raw = isRecord(result) && isRecord(result.job) ? result.job : result;
  return isRecord(raw) && isRecord(raw.schedule) && (raw.id || raw.jobId) ? normalizeCronJob(raw) : undefined;
}

type JobsRead = { jobs: CronJob[] } | { failed: string } | { unsupported: true };

async function readJobs(): Promise<JobsRead> {
  try {
    const res = await fetchGatewayRoute(CRONS_URL);
    const data = await res.json().catch(() => null) as { ok?: boolean; result?: unknown; error?: string } | null;
    if (isGatewayUnsupported(data)) return { unsupported: true };
    if (!res.ok || !data?.ok) throw new Error(data?.error || 'Failed to fetch crons');
    return { jobs: decodeCronJobs(data.result) };
  } catch (err) {
    return { failed: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Hook to list, create, update, delete, and toggle cron jobs via the gateway API.
 * While `active` (the Crons tab is in view) the jobs are loaded again on a timer, so a run's result,
 * a failure and the next-run times do not go stale. Nothing is asked while the page is hidden.
 */
export function useCrons({ active = false }: { active?: boolean } = {}) {
  const [jobs, setJobs] = useState<CronJob[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The list was read at least once from this gateway, even if it was empty. */
  const [loaded, setLoaded] = useState(false);
  /** Why the last read of the list failed, apart from what a change to a cron ran into. */
  const [loadError, setLoadError] = useState<string | null>(null);
  const loadedRef = useRef(false);
  const inFlightRef = useRef(0);
  const [started, setStarted] = useState<Readonly<Record<string, StartedRun>>>({});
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
    return message;
  }, []);

  /** Every read of the list has a number. An answer counts while no newer one is in and no cron was changed since it was asked for. */
  const reads = useRef({ last: 0, landed: 0, changed: 0 });
  /** A cron was just changed here, so a list that was asked for before this moment may still have it as it was. */
  const noteChange = useCallback(() => { reads.current.changed = reads.current.last; }, []);

  // A quiet load is a background reload: no spinner, and the banner only moves for its own failure
  const loadJobs = useCallback(async (quiet: boolean) => {
    if (!quiet) {
      setIsLoading(true);
      setError(null);
      loadErrorRef.current = null;
    }
    inFlightRef.current += 1;
    try {
      for (;;) {
        reads.current.last += 1;
        const read = reads.current.last;
        const answer = await readJobs();
        const { last, landed, changed } = reads.current;
        // It may have had news of other crons, so it is asked again, unless a newer read does that
        if (read <= changed && read === last) continue;
        if (read <= changed || read < landed) return;
        reads.current.landed = read;
        if ('unsupported' in answer) {
          setJobs([]);
          return;
        }
        if ('failed' in answer) {
          loadErrorRef.current = answer.failed;
          setLoadError(answer.failed);
          setError(answer.failed);
          return;
        }
        setJobs(answer.jobs);
        loadedRef.current = true;
        setLoaded(true);
        setLoadError(null);
        const failed = loadErrorRef.current;
        if (failed !== null) {
          loadErrorRef.current = null;
          setError(current => (current === failed ? null : current));
        }
        return;
      }
    } finally {
      inFlightRef.current -= 1;
      if (!quiet) setIsLoading(false);
    }
  }, []);

  // Takes no argument, so it can sit straight on an onClick
  const fetchJobs = useCallback(() => loadJobs(false), [loadJobs]);

  // While the tab is in view: load now, then every 30 s, and again when the page or the connection
  // comes back. A hidden page asks for nothing, and a request still waiting is waited for rather than
  // queued behind.
  const connection = useGatewayRouteEpoch();
  useEffect(() => {
    if (!active || unavailable) return;
    const poll = () => {
      if (document.visibilityState === 'hidden' || inFlightRef.current > 0) return;
      void loadJobs(loadedRef.current);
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
  }, [active, unavailable, connection, loadJobs]);

  useEffect(() => () => clearTimeout(runRefreshRef.current), []);

  const hearStart = useCallback((id: string, run: StartedRun, byAnother: boolean) => {
    setStarted(prev => ({ ...prev, [id]: run }));
    if (!active) return;
    // Whoever started it reads the jobs again by itself
    if (byAnother) void loadJobs(true);
    // Acceptance only queues a run. Keep the previous outcome and its
    // timestamp together until the gateway reports the new run.
    clearTimeout(runRefreshRef.current);
    runRefreshRef.current = setTimeout(() => { void loadJobs(true); }, CRONS_RUN_REFRESH_MS);
  }, [active, loadJobs]);
  useEffect(() => {
    readers.add(hearStart);
    return () => { readers.delete(hearStart); };
  }, [hearStart]);

  const toggleJob = useCallback(async (id: string, enabled: boolean, onRefused?: (reason: string) => void) => {
    try {
      const res = await fetch(`/api/crons/${encodeURIComponent(id)}/toggle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
      const data = await res.json().catch(() => null) as { ok?: boolean; error?: string } | null;
      if (!res.ok || !data?.ok) throw new Error(data?.error || 'Failed to toggle');
      noteChange();
      // The answer has the time of the next run, which turning it on or off changes too
      const now = jobOf((data as { result?: unknown }).result);
      setJobs(prev => prev.map(j => j.id === id ? { ...j, enabled, ...(now?.id === id ? { nextRun: now.nextRun, configRevision: now.configRevision } : {}) } : j));
      return true;
    } catch (err) {
      const reason = setErrorState(err);
      onRefused?.(reason);
      return false;
    }
  }, [noteChange, setErrorState]);

  const runJob = useCallback(async (id: string, onRefused?: (reason: string) => void) => {
    const at = Date.now();
    try {
      const res = await fetch(`/api/crons/${encodeURIComponent(id)}/run`, { method: 'POST' });
      const data = await res.json().catch(() => null) as { ok?: boolean; ran?: boolean; reason?: string; error?: string; result?: unknown } | null;
      if (!res.ok || !data?.ok) throw new Error(data?.error || 'Failed to run');
      // The gateway can decline to start a run (ok with ran: false). No new run
      // began, so leave lastRun alone and tell the user why.
      if (data.ran === false) {
        throw new Error(data.reason === 'already-running'
          ? 'This job is already running.'
          : `The job was not started${data.reason ? ` (${data.reason})` : ''}.`);
      }
      noteChange();
      const runId = isRecord(data.result) && typeof data.result.runId === 'string' ? data.result.runId : undefined;
      for (const hear of [...readers]) hear(id, { at, ...(runId ? { runId } : {}) }, hear !== hearStart);
      return true;
    } catch (err) {
      const reason = setErrorState(err);
      onRefused?.(reason);
      return false;
    }
  }, [hearStart, noteChange, setErrorState]);

  const fetchRuns = useCallback(async (id: string, onCoverage?: (note: string) => void): Promise<CronRun[]> => {
    try {
      const since = new Date().setHours(0, 0, 0, 0);
      const res = await fetchGatewayRoute(cronRunsUrl(id), { headers: { 'X-Nerve-Run-Since': String(since) } });
      const data = await res.json();
      if (isGatewayUnsupported(data)) return [];
      if (!res.ok || !data?.ok) throw new Error('Failed to fetch runs');
      const page = parseReceiptPage(data.result, id);
      onCoverage?.(page.partial ? 'Partial run history.' : page.hasMore ? 'Recent runs only. Older history omitted.' : '');
      return page.entries.map(run => ({ ...run, timestamp: new Date(run.at).toISOString(), duration: run.durationMs }));
    } catch {
      onCoverage?.(RUNS_NOT_READ);
      return [];
    }
  }, []);

  const addJob = useCallback(async (job: Record<string, unknown>): Promise<CronSave> => {
    try {
      const res = await fetch('/api/crons', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ job }),
      });
      const data = await res.json().catch(() => null) as { ok?: boolean; error?: string; result?: unknown } | null;
      if (!res.ok || !data?.ok) throw new Error(data?.error || 'Failed to add cron');
      noteChange();
      await fetchJobs();
      const made = jobOf(data.result);
      return { ok: true, ...(made ? { job: made } : {}) };
    } catch (err) {
      setErrorState(err);
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }, [fetchJobs, noteChange, setErrorState]);

  /** Changes parts of a job. With the revision it had when it was opened, a change made meanwhile is not overwritten. */
  const updateJob = useCallback(async (id: string, patch: Record<string, unknown>, revision?: string): Promise<CronSave> => {
    try {
      const res = await fetch(`/api/crons/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ patch, ...(revision ? { expectedConfigRevision: revision } : {}) }),
      });
      const data = await res.json().catch(() => null) as { ok?: boolean; error?: string; job?: unknown } | null;
      if (res.status === 409 && isRecord(data?.job)) {
        void loadJobs(true);
        return { ok: false, error: data.error ?? '', latest: normalizeCronJob(data.job) };
      }
      if (!res.ok || !data?.ok) throw new Error(data?.error || 'Failed to update cron');
      noteChange();
      await fetchJobs();
      return { ok: true };
    } catch (err) {
      setErrorState(err);
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }, [fetchJobs, loadJobs, noteChange, setErrorState]);

  const deleteJob = useCallback(async (id: string, onRefused?: (reason: string) => void) => {
    try {
      const res = await fetch(`/api/crons/${encodeURIComponent(id)}`, { method: 'DELETE' });
      const data = await res.json().catch(() => null) as { ok?: boolean; error?: string } | null;
      if (!res.ok || !data?.ok) throw new Error(data?.error || 'Failed to delete');
      noteChange();
      setJobs(prev => prev.filter(j => j.id !== id));
      return true;
    } catch (err) {
      const reason = setErrorState(err);
      onRefused?.(reason);
      return false;
    }
  }, [noteChange, setErrorState]);

  const activeCount = jobs.filter(j => j.enabled).length;

  return {
    jobs, isLoading, error, loaded, loadError, activeCount, fetchJobs, toggleJob, runJob, fetchRuns, addJob, updateJob, deleteJob,
    /** The runs that were started in this window, by job: the last one of each. */
    started,
    /** The gateway does not offer crons: the tab says so instead of listing. */
    unavailable,
  };
}

/** What `useCrons` returns: the one instance the Workspace panel shares between its tab badge and the Crons tab. */
export type CronsState = ReturnType<typeof useCrons>;
