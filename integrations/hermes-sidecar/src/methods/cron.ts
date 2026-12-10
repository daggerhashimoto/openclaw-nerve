/**
 * Crons on Hermes' own scheduler: `cron.list`, `cron.runs`, `cron.add`, `cron.update`,
 * `cron.remove` and `cron.run`, on Hermes `/api/jobs` (hermes/jobs.ts). Hermes is the one
 * scheduler of record: nothing is mirrored anywhere, and the sidecar runs no timer that fires a job.
 *
 * Nerve calls these from its server (server/routes/crons.ts), with the params its Crons tab builds
 * (src/features/workspace/tabs/CronDialog.tsx, hooks/useCrons.ts). How a job translates is in
 * cronJobs.ts, what run history the API can prove in cronRuns.ts.
 *
 * - `cron.update` reads the job first and sends Hermes only what changed: Hermes merges a PATCH
 *   into the stored job, so the fields Nerve does not show are never touched. `enabled` becomes
 *   Hermes' pause or resume, the way Hermes' own apps switch a job off and on.
 * - `cron.run` answers once Hermes has queued the run: Hermes' run-now only sets the job's next
 *   run to now, and its ticker starts it within a minute (cron/jobs.py:100, :2221).
 * - `cron.runs` reports what the API proves and says it is partial (cronRuns.ts).
 *
 * Errors keep OpenClaw's words where Nerve may read them: a job that is not there is
 * `Automation not found: <id>` with details `{code: "CRON_JOB_NOT_FOUND", jobId}`, and params
 * Hermes cannot take are `invalid <method> params: <field> ...`.
 */
import { HermesError } from '../hermes/http.js';
import { isHermesJobId, type HermesJob } from '../hermes/jobs.js';
import type { HermesSession } from '../hermes/types.js';
import { ErrorCodes, invalidRequest, MethodError } from '../protocol/frames.js';
import { optionalBoolean, optionalInteger, optionalString } from '../protocol/params.js';
import { defineSettings } from '../settings.js';
import { defineGroup, type Handler, type SidecarContext } from './context.js';
import { addToHermes, isoMs, planIsEmpty, planUpdate, refuse, toCronJob, type CronJobView } from './cronJobs.js';
import { cronRunKeyRule, JobIndex, sessionEntry, withLastRun, type CronRunEntry } from './cronRuns.js';

export const settings = defineSettings('cron', (read) => ({
  /** The most cron-run sessions one `cron.runs` reads from Hermes, newest first. */
  runSessions: read.integer('HERMES_SIDECAR_CRON_RUN_SESSIONS', { default: 600, min: 50, max: 5_000 }),
}));

/** How long startup waits for Hermes to say whether it has jobs routes. */
const PROBE_TIMEOUT_MS = 3_000;
const PAGE_MAX = 200;
/** Hermes lists at most 200 sessions per call (api_server.py:2523). */
const SESSION_PAGE = 200;
const MAX_ID_LENGTH = 128;
/** A run that holds the job is live this long after its last heartbeat (cron/constants.py:9 FIRE_CLAIM_TTL_SECONDS). */
const FIRE_CLAIM_TTL_MS = 300_000;

type Params = Readonly<Record<string, unknown>>;

function checkParamKeys(method: string, params: Params, allowed: readonly string[]): void {
  for (const key of Object.keys(params)) {
    if (!allowed.includes(key)) throw invalidRequest(`invalid ${method} params: unexpected property ${key.slice(0, 64)}`);
  }
}

function oneOf<T extends string>(method: string, params: Params, key: string, values: readonly T[]): T | undefined {
  const value = params[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !(values as readonly string[]).includes(value)) {
    throw invalidRequest(`invalid ${method} params: ${key} must be one of ${values.join(', ')}`);
  }
  return value as T;
}

/** OpenClaw's answer for a job that is not there (its respondCronJobNotFound). */
export function jobNotFound(jobId: string): MethodError {
  const id = jobId.slice(0, MAX_ID_LENGTH);
  return new MethodError(ErrorCodes.INVALID_REQUEST, `Automation not found: ${id}. List automations and retry with a current job id.`, {
    details: { code: 'CRON_JOB_NOT_FOUND', jobId: id },
  });
}

/** The job a request names (`id`, or OpenClaw's older `jobId`). An id Hermes cannot have is not found. */
function jobIdOf(method: string, params: Params): string {
  const raw = params.id ?? params.jobId;
  if (typeof raw !== 'string' || raw.length === 0) throw invalidRequest(`invalid ${method} params: missing id`);
  if (!isHermesJobId(raw)) throw jobNotFound(raw);
  return raw;
}

/** A Hermes failure in OpenClaw's words: a missing job, a refused value, or crons off in Hermes. */
async function hermes<T>(ctx: SidecarContext, jobId: string | null, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    if (!(err instanceof HermesError) || err.kind !== 'http') throw err;
    if (err.status === 404 && jobId) throw jobNotFound(jobId);
    if (err.status === 400) throw invalidRequest(ctx.scrub(err.message));
    if (err.status === 501) {
      throw new MethodError(ErrorCodes.UNAVAILABLE, 'Hermes runs without its cron module, so it has no crons (api 501)');
    }
    throw err;
  }
}

// ─── cron.list ─────────────────────────────────────────────────────────────────

const LIST_KEYS = [
  'includeDisabled', 'limit', 'offset', 'query', 'enabled', 'scheduleKind', 'lastRunStatus', 'trigger', 'sortBy', 'sortDir',
  'agentId', 'sessionKey', 'sessionAgentId', 'compact', 'includeDeliveryPreviews',
];

/** Whether an agent filter names this gateway's agent (or OpenClaw's default, as Nerve's dialog does). */
function agentMatches(ctx: SidecarContext, value: string | undefined): boolean {
  return value === undefined || value === ctx.agentId || value === 'main';
}

const list: Handler = async (params, ctx) => {
  const method = 'cron.list';
  checkParamKeys(method, params, LIST_KEYS);
  const includeDisabled = optionalBoolean(params, 'includeDisabled') ?? false;
  const limit = optionalInteger(params, 'limit', { min: 1, max: PAGE_MAX }) ?? PAGE_MAX;
  const offset = optionalInteger(params, 'offset', { min: 0, max: 1_000_000 }) ?? 0;
  const query = optionalString(params, 'query', { maxLength: 200 })?.toLowerCase();
  const enabled = oneOf(method, params, 'enabled', ['all', 'enabled', 'disabled'] as const);
  const scheduleKind = oneOf(method, params, 'scheduleKind', ['all', 'at', 'every', 'cron', 'on-exit', 'stream', 'event'] as const);
  const lastRunStatus = oneOf(method, params, 'lastRunStatus', ['all', 'ok', 'error', 'skipped', 'unknown'] as const);
  const trigger = oneOf(method, params, 'trigger', ['all', 'conditional', 'unconditional'] as const);
  const sortBy = oneOf(method, params, 'sortBy', ['nextRunAtMs', 'updatedAtMs', 'name'] as const);
  const sortDir = oneOf(method, params, 'sortDir', ['asc', 'desc'] as const) ?? 'asc';
  const agentId = optionalString(params, 'agentId', { maxLength: 200 });
  const sessionAgentId = optionalString(params, 'sessionAgentId', { maxLength: 200 });
  const sessionKey = optionalString(params, 'sessionKey', { maxLength: 512 });
  optionalBoolean(params, 'compact');
  optionalBoolean(params, 'includeDeliveryPreviews');

  const empty = { jobs: [], total: 0, offset, limit, hasMore: false, nextOffset: null };
  // A Hermes job belongs to the one agent and to no conversation
  if (!agentMatches(ctx, agentId) || !agentMatches(ctx, sessionAgentId) || sessionKey !== undefined) return empty;

  const { jobs, truncated } = await hermes(ctx, null, () => ctx.hermes.jobs.list());
  const showDisabled = enabled === 'all' || enabled === 'disabled' || (enabled === undefined && includeDisabled);
  let views = jobs.map((job) => ({ job, view: toCronJob(job, ctx.agentId) })).filter(({ job, view }) => {
    if (!view.enabled && !showDisabled) return false;
    if (enabled === 'enabled' && !view.enabled) return false;
    if (enabled === 'disabled' && view.enabled) return false;
    if (scheduleKind && scheduleKind !== 'all' && view.schedule.kind !== scheduleKind) return false;
    if (lastRunStatus && lastRunStatus !== 'all') {
      if (lastRunStatus === 'unknown' ? view.state.lastRunStatus !== undefined : view.state.lastRunStatus !== lastRunStatus) return false;
    }
    // A Hermes monitor (a script or URL checked before each run) is the closest thing to a condition
    const conditional = Boolean(job.monitor_script || job.monitor_url);
    if (trigger === 'conditional' && !conditional) return false;
    if (trigger === 'unconditional' && conditional) return false;
    if (query) {
      const haystack = [view.id, view.name, view.description ?? '', view.payload.message].join('\n').toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    return true;
  });
  if (sortBy) {
    const sign = sortDir === 'desc' ? -1 : 1;
    const key = (view: CronJobView): number | string | undefined =>
      sortBy === 'name' ? view.name.toLowerCase() : sortBy === 'updatedAtMs' ? view.updatedAtMs : view.state.nextRunAtMs;
    views = [...views].sort((a, b) => {
      const x = key(a.view);
      const y = key(b.view);
      if (x === y) return 0;
      if (x === undefined) return 1; // no next run: last either way
      if (y === undefined) return -1;
      return (x < y ? -1 : 1) * sign;
    });
  }
  const page = views.slice(offset, offset + limit).map(({ view }) => view);
  const hasMore = offset + page.length < views.length;
  return {
    jobs: page,
    total: views.length,
    offset,
    limit,
    hasMore,
    nextOffset: hasMore ? offset + page.length : null,
    // More jobs than one read takes (hermes/jobs.ts HERMES_JOBS_READ_MAX): the list is cut short
    ...(truncated ? { truncated: true } : {}),
  };
};

// ─── cron.runs ─────────────────────────────────────────────────────────────────

const RUNS_KEYS = [
  'id', 'jobId', 'agentId', 'view', 'scope', 'runId', 'limit', 'offset', 'statuses', 'status',
  'deliveryStatuses', 'deliveryStatus', 'query', 'sortDir',
];
const RUN_STATUSES = ['ok', 'error', 'skipped'] as const;
const DELIVERY_STATUSES = ['delivered', 'not-delivered', 'unknown', 'not-requested'] as const;

function stringSet<T extends string>(method: string, params: Params, key: string, values: readonly T[], max: number): Set<T> | undefined {
  const value = params[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.length > max || !value.every((v) => typeof v === 'string' && (values as readonly string[]).includes(v))) {
    throw invalidRequest(`invalid ${method} params: ${key} must be a list of ${values.join(', ')}`);
  }
  return new Set(value as T[]);
}

const runs: Handler = async (params, ctx) => {
  const method = 'cron.runs';
  checkParamKeys(method, params, RUNS_KEYS);
  const named = params.id !== undefined || params.jobId !== undefined;
  const scope = oneOf(method, params, 'scope', ['job', 'all'] as const) ?? (named ? 'job' : 'all');
  const jobId = scope === 'job' ? jobIdOf(method, params) : null;
  const limit = optionalInteger(params, 'limit', { min: 1, max: PAGE_MAX }) ?? 50;
  const offset = optionalInteger(params, 'offset', { min: 0, max: 1_000_000 }) ?? 0;
  const statuses = stringSet(method, params, 'statuses', RUN_STATUSES, 3);
  const status = oneOf(method, params, 'status', ['all', ...RUN_STATUSES] as const);
  const deliveryStatuses = stringSet(method, params, 'deliveryStatuses', DELIVERY_STATUSES, 4);
  const deliveryStatus = oneOf(method, params, 'deliveryStatus', DELIVERY_STATUSES);
  const query = optionalString(params, 'query', { maxLength: 200 })?.toLowerCase();
  const runId = optionalString(params, 'runId', { maxLength: 256 });
  const sortDir = oneOf(method, params, 'sortDir', ['asc', 'desc'] as const) ?? 'desc';
  oneOf(method, params, 'view', ['full', 'summary'] as const);
  const agentId = optionalString(params, 'agentId', { maxLength: 200 });

  const partial = {
    partial: true,
    note: 'Hermes keeps full run history only on its own host; this lists cron-run sessions whose title names the job, and each job\'s last run.',
  };
  const answer = (entries: CronRunEntry[], total: number) => {
    const hasMore = offset + entries.length < total;
    return { entries, total, offset, limit, hasMore, nextOffset: hasMore ? offset + entries.length : null, ...partial };
  };
  if (!agentMatches(ctx, agentId)) {
    if (jobId) throw jobNotFound(jobId);
    return answer([], 0);
  }

  // Every job, disabled ones too: a run is only attributed when exactly one job's name fits it
  const { jobs } = await hermes(ctx, null, () => ctx.hermes.jobs.list());
  const index = new JobIndex(jobs);
  if (jobId && !index.byId.has(jobId)) throw jobNotFound(jobId);
  const filtered = Boolean(statuses || (status && status !== 'all') || deliveryStatuses || deliveryStatus || query || runId);
  // Hermes lists sessions newest activity first: without filters, newest-first pages can stop early
  const enough = sortDir === 'desc' && !filtered ? offset + limit + 1 : Infinity;
  const scanMax = ctx.settings.get(settings).runSessions;

  let entries: CronRunEntry[] = [];
  const sessionOf = new Map<CronRunEntry, HermesSession>();
  for (let scanned = 0; scanned < scanMax && entries.length < enough;) {
    const page = await ctx.hermes.sessions.list({ source: 'cron', limit: Math.min(SESSION_PAGE, scanMax - scanned), offset: scanned });
    for (const session of page.sessions) {
      const owner = index.jobOf(session);
      if (!owner || (jobId && owner !== jobId)) continue;
      const entry = sessionEntry(session, index.byId.get(owner), owner);
      if (!entry) continue;
      entries.push(entry);
      sessionOf.set(entry, session);
    }
    scanned += page.sessions.length;
    if (!page.hasMore || page.sessions.length === 0) break;
  }
  for (const job of jobId ? [index.byId.get(jobId)!] : jobs) {
    const before = entries;
    entries = withLastRun(entries, job);
    // The merged entry replaces its session's entry: keep the session it came from
    for (let i = 0; i < before.length; i++) {
      if (entries[i] !== before[i]) {
        const session = sessionOf.get(before[i]);
        if (session) sessionOf.set(entries[i], session);
      }
    }
  }

  const matches = entries.filter((entry) => {
    if (statuses && !(entry.status && statuses.has(entry.status))) return false;
    if (status && status !== 'all' && entry.status !== status) return false;
    if (deliveryStatuses && !(entry.deliveryStatus && deliveryStatuses.has(entry.deliveryStatus))) return false;
    if (deliveryStatus && entry.deliveryStatus !== deliveryStatus) return false;
    if (runId && entry.sessionId !== runId) return false;
    if (query && ![entry.jobName ?? '', entry.error ?? '', entry.sessionId ?? '', entry.jobId].join('\n').toLowerCase().includes(query)) return false;
    return true;
  }).sort((a, b) => (sortDir === 'desc' ? b.ts - a.ts : a.ts - b.ts));
  const page = matches.slice(offset, offset + limit).map((entry) => {
    // Only the runs answered get a session key (one mapping each in the state)
    const session = sessionOf.get(entry);
    return session ? { ...entry, sessionKey: ctx.directory.keyFor(session) } : entry;
  });
  return answer(page, matches.length);
};

// ─── cron.add, cron.update, cron.remove ────────────────────────────────────────

const add: Handler = async (params, ctx) => {
  const body = addToHermes(params, ctx.agentId);
  const job = await hermes(ctx, null, () => ctx.hermes.jobs.create(body));
  ctx.log.info('Hermes job created', { jobId: job.id });
  return toCronJob(job, ctx.agentId);
};

const update: Handler = async (params, ctx) => {
  const method = 'cron.update';
  checkParamKeys(method, params, ['id', 'jobId', 'patch', 'expectedConfigRevision']);
  if (params.expectedConfigRevision !== undefined && params.expectedConfigRevision !== null) {
    throw refuse(method, 'expectedConfigRevision', 'has no Hermes equivalent: Hermes keeps no revision of a job');
  }
  const jobId = jobIdOf(method, params);
  const job = await hermes(ctx, jobId, () => ctx.hermes.jobs.get(jobId));
  const plan = planUpdate(job, params.patch, ctx.agentId);
  if (planIsEmpty(plan)) return toCronJob(job, ctx.agentId);
  let result: HermesJob = job;
  const fields = Object.keys(plan.patch);
  if (fields.length > 0) result = await hermes(ctx, jobId, () => ctx.hermes.jobs.update(jobId, plan.patch));
  if (plan.enable !== undefined) {
    const enable = plan.enable;
    try {
      result = await hermes(ctx, jobId, () => (enable ? ctx.hermes.jobs.resume(jobId) : ctx.hermes.jobs.pause(jobId)));
    } catch (err) {
      if (fields.length === 0 || !(err instanceof MethodError || err instanceof HermesError)) throw err;
      // The fields are saved; say so rather than let the caller think nothing changed
      throw new MethodError(err instanceof MethodError ? err.code : ErrorCodes.UNAVAILABLE,
        `Hermes saved the change to ${fields.join(', ')} but did not ${enable ? 'resume' : 'pause'} the job: ${ctx.scrub(err.message)}`);
    }
  }
  ctx.log.info('Hermes job updated', { jobId, fields, ...(plan.enable !== undefined ? { enabled: plan.enable } : {}) });
  return toCronJob(result, ctx.agentId);
};

const remove: Handler = async (params, ctx) => {
  const method = 'cron.remove';
  checkParamKeys(method, params, ['id', 'jobId', 'expectedConfigRevision']);
  if (params.expectedConfigRevision !== undefined && params.expectedConfigRevision !== null) {
    throw refuse(method, 'expectedConfigRevision', 'has no Hermes equivalent: Hermes keeps no revision of a job');
  }
  const jobId = jobIdOf(method, params);
  const removed = await hermes(ctx, jobId, () => ctx.hermes.jobs.remove(jobId));
  if (!removed) throw jobNotFound(jobId);
  ctx.log.info('Hermes job removed', { jobId });
  return { ok: true, removed: true };
};

// ─── cron.run ──────────────────────────────────────────────────────────────────

/** Whether a run holds the job now: a fire claim stamped within its lease (cron/jobs.py:2783). */
export function runIsLive(job: HermesJob, now = Date.now()): boolean {
  const claim = job.fire_claim;
  if (!claim || typeof claim !== 'object') return false;
  const at = isoMs((claim as { at?: unknown }).at);
  // A claim with no readable time is taken as live: Hermes itself holds it until its lease ends
  return at === undefined || now - at < FIRE_CLAIM_TTL_MS;
}

const run: Handler = async (params, ctx) => {
  const method = 'cron.run';
  checkParamKeys(method, params, ['id', 'jobId', 'mode', 'expectedProcessInstanceId', 'waitTimeoutMs']);
  const mode = oneOf(method, params, 'mode', ['due', 'force', 'if-enabled'] as const) ?? 'force';
  const wait = optionalInteger(params, 'waitTimeoutMs', { min: 0, max: 2_147_483_647 });
  if (wait !== undefined && wait > 0) {
    throw refuse(method, 'waitTimeoutMs', 'cannot be honoured: Hermes queues the run for its scheduler and gives no way to wait for it');
  }
  if (params.expectedProcessInstanceId !== undefined && params.expectedProcessInstanceId !== null) {
    throw refuse(method, 'expectedProcessInstanceId', 'has no Hermes equivalent');
  }
  const jobId = jobIdOf(method, params);
  const job = await hermes(ctx, jobId, () => ctx.hermes.jobs.get(jobId));
  const enabled = job.enabled !== false;
  // Hermes refuses to run a job in a terminal state (cron/jobs.py:2227-2232), and answers that
  // with a 500 (api_server_cron_jobs.py:13): say it plainly instead
  if (job.state === 'completed') {
    throw invalidRequest('This Hermes job has finished and Hermes will not run it again; create a new job.');
  }
  if (job.state === 'error') {
    throw invalidRequest('Hermes cannot run this job now: it is in its error state (Hermes could not work out its next run). Fix its schedule in Hermes first.');
  }
  if (!enabled) {
    if (mode !== 'force') return { ok: true, ran: false, reason: 'disabled' };
    // Hermes' run-now also switches a paused job back on (cron/jobs.py:2234-2239): sending it would
    // resume the schedule the operator paused
    throw invalidRequest('This job is paused, and Hermes cannot run a paused job without resuming its schedule. Resume the job, then run it.');
  }
  if (runIsLive(job)) return { ok: true, ran: false, reason: 'already-running' };
  const nextMs = isoMs(job.next_run_at);
  if (mode === 'due' && (nextMs === undefined || nextMs > Date.now())) return { ok: true, ran: false, reason: 'not-due' };
  const queued = await hermes(ctx, jobId, () => ctx.hermes.jobs.run(jobId));
  ctx.log.info('Hermes job run queued', { jobId });
  const at = isoMs(queued.next_run_at);
  // Queued, not started: Hermes' ticker takes it within a minute, and cron.runs shows it once it ends
  return { ok: true, enqueued: true, jobId, ...(at !== undefined ? { nextRunAtMs: at } : {}) };
};

// ─── The group ─────────────────────────────────────────────────────────────────

export const group = defineGroup({
  name: 'cron',
  settings,
  handlers: {
    'cron.list': list,
    'cron.runs': runs,
    'cron.add': add,
    'cron.update': update,
    'cron.remove': remove,
    'cron.run': run,
  },
  // Off only when Hermes says it has no jobs routes; when it cannot be asked (down, slow), the
  // methods stay and each call reports what Hermes answers then
  enabled: async (ctx) => {
    const probe = await ctx.hermes.jobs.probe(PROBE_TIMEOUT_MS);
    if (probe === 'missing') ctx.log.warn('Hermes has no jobs API (cron module missing); crons are off');
    return probe !== 'missing';
  },
  attach: (ctx) => ctx.directory.addKeyRule(cronRunKeyRule(ctx.keys)),
});
