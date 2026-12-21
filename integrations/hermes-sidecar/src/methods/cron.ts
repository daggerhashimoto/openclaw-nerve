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
import { HERMES_JOBS_LIST_BYTES, isHermesJobId, type HermesJob, type JobList } from '../hermes/jobs.js';
import type { HermesSession } from '../hermes/types.js';
import { ErrorCodes, invalidRequest, MethodError } from '../protocol/frames.js';
import { optionalBoolean, optionalInteger, optionalString } from '../protocol/params.js';
import { defineSettings } from '../settings.js';
import { defineGroup, type Handler, type SidecarContext } from './context.js';
import { JobQueue } from './cronQueue.js';
import { addToHermes, isoMs, isRunnable, planIsEmpty, planUpdate, refuse, toCronJob, type CronJobView } from './cronJobs.js';
import {
  cronRunKeyRule,
  JobIndex,
  NAME_HISTORY_JOBS,
  observeNames,
  parseNameHistory,
  sessionEntry,
  withLastRun,
  type CronRunEntry,
  type NameHistory,
} from './cronRuns.js';

export const settings = defineSettings('cron', (read) => ({
  /** The most cron-run sessions one `cron.runs` reads from Hermes, newest first. */
  runSessions: read.integer('HERMES_SIDECAR_CRON_RUN_SESSIONS', { default: 600, min: 50, max: 5_000 }),
  /**
   * How long a change to a job waits for the one before it before it is refused unstarted
   * (cronQueue.ts). Below Nerve's 10 s gateway timeout less the time a change takes.
   */
  queueWaitMs: read.integer('HERMES_SIDECAR_CRON_QUEUE_WAIT_MS', { default: 4_000, min: 100, max: 60_000 }),
}));

/** How long startup waits for Hermes to say whether it has jobs routes. */
const PROBE_TIMEOUT_MS = 3_000;
const PAGE_MAX = 200;
/** Hermes lists at most 200 sessions per call (api_server.py:2523). */
const SESSION_PAGE = 200;
const MAX_ID_LENGTH = 128;
/** A run that holds the job is live this long after its last heartbeat (cron/constants.py:9 FIRE_CLAIM_TTL_SECONDS). */
const FIRE_CLAIM_TTL_MS = 300_000;
/**
 * How long after its last activity a finished cron session may end. Hermes lists sessions by last
 * activity (api_server.py:2536 `SessionOrder.LAST_ACTIVE`; persistence/sqlite/conversation/_store/
 * sql_common.py:176), and a cron session ends right after its last message (captured: 0.05 s,
 * cron-jobs-sessions-source-cron.json), so a session further down the list ends no later than its
 * activity plus this margin.
 */
const END_AFTER_ACTIVITY_MS = 300_000;

/** Each sidecar's queue of read-decide-write sequences per job (cronQueue.ts). */
const queues = new WeakMap<SidecarContext, JobQueue>();

export function queueOf(ctx: SidecarContext): JobQueue {
  let queue = queues.get(ctx);
  if (!queue) {
    queue = new JobQueue({ maxWaitMs: ctx.settings.get(settings).queueWaitMs });
    queues.set(ctx, queue);
  }
  return queue;
}

/** The job with exactly this id (GET by id, cron/jobs.py:1924): not found when it is gone. */
function readJob(ctx: SidecarContext, jobId: string): Promise<HermesJob> {
  return hermes(ctx, jobId, () => ctx.hermes.jobs.get(jobId));
}

/**
 * Before a call Hermes resolves by id or else by name (delete, pause, resume, run): refuse it while
 * another job is shown under the id as its name, since Hermes would act on that job instead if this
 * one were removed before the call arrived. This needs every job's name: when Hermes' whole list
 * cannot be read (larger than the sidecar reads), the call is refused, not sent unchecked.
 */
async function refuseNameFallback(ctx: SidecarContext, method: string, jobId: string): Promise<void> {
  let namedLike: number;
  try {
    namedLike = await hermes(ctx, null, () => ctx.hermes.jobs.namedLike(jobId));
  } catch (err) {
    if (!(err instanceof HermesError && err.kind === 'too_large')) throw err;
    throw new MethodError(ErrorCodes.UNAVAILABLE, `Hermes' job list is larger than the sidecar reads (${HERMES_JOBS_LIST_BYTES / 1024 / 1024} MiB), so it cannot make sure Hermes acts on this job and not on another named like its id. Remove, pause, resume and run it in Hermes.`);
  }
  if (namedLike > 0) {
    throw invalidRequest(`invalid ${method} params: another Hermes job is named ${jobId}, and Hermes would act on that job if this one were removed first. Rename that job in Hermes, then try again.`);
  }
}

function listTooLarge(): MethodError {
  return new MethodError(ErrorCodes.UNAVAILABLE, `Hermes' job list is larger than the sidecar reads (${HERMES_JOBS_LIST_BYTES / 1024 / 1024} MiB); Hermes has no paging, so it cannot be listed here.`);
}

/** Every job, as `cron.list` reads it; a list too large to read says so. */
async function readJobs(ctx: SidecarContext): Promise<JobList> {
  try {
    return await hermes(ctx, null, () => ctx.hermes.jobs.list());
  } catch (err) {
    if (!(err instanceof HermesError && err.kind === 'too_large')) throw err;
    throw listTooLarge();
  }
}

/** The names the sidecar has seen each job hold (cronRuns.ts). */
export function nameHistory(ctx: SidecarContext) {
  return ctx.state.extension<NameHistory>('cron', { maxEntries: NAME_HISTORY_JOBS, parse: parseNameHistory });
}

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

/** The kind of a write, for what its failures can mean. */
type WriteKind = 'create' | 'patch' | 'delete' | 'switch' | 'run';

/**
 * Whether a failed write leaves its outcome unknown: Hermes may have done it.
 * - No answer, a gateway in front of Hermes failing (502 to 504), an answer the sidecar could not
 *   read or one about another job: unknown.
 * - A 500 from create, PATCH or DELETE is an exception, not a refusal: Hermes answers its refusals
 *   there with 400, 404 or 424 (api_server.py:3338-3343, api_server_cron_jobs.py:13 `job_response`), and
 *   an exception can come after the store was saved (`remove_job` removes the job's output folder
 *   after saving, cron/jobs.py:2316-2323). Unknown.
 * - Pause, resume and run answer their refusals with a 500 whose text starts "Cannot"
 *   (cron/jobs.py:2164, :2208, :2230, :1990): not done. Any other 500 there: unknown.
 * - Every other error answer (400, 404, 409, 424, 501): not done.
 */
function outcomeUnknown(err: unknown, kind: WriteKind): boolean {
  if (!(err instanceof HermesError)) return false;
  if (err.kind !== 'http') return true;
  if (err.status !== null && err.status >= 502) return true;
  if (err.status !== 500) return false;
  if (kind === 'create' || kind === 'patch' || kind === 'delete') return true;
  return !/ failed \(500\): Cannot /.test(err.message);
}

/** A write whose outcome is unknown says so, instead of the transport's error. */
async function write<T>(ctx: SidecarContext, jobId: string | null, what: string, kind: WriteKind, call: () => Promise<T>): Promise<T> {
  try {
    return await hermes(ctx, jobId, call);
  } catch (err) {
    if (!outcomeUnknown(err, kind)) throw err;
    throw new MethodError(ErrorCodes.UNAVAILABLE, `Hermes did not confirm that it ${what}; it may have. Refresh before trying again. (${ctx.scrub((err as Error).message)})`);
  }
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

  // A name seen in an answer was held when the request went out, or later: stamp it with that time
  const asked = Date.now();
  const { jobs, truncated, skipped } = await readJobs(ctx);
  observeNames(nameHistory(ctx), jobs, asked);
  if (skipped > 0) ctx.log.warn('Hermes listed jobs the sidecar cannot show (no usable id, or an id listed twice)', { skipped });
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
    const conditional = [job.monitor_script, job.monitor_url].some((v) => typeof v === 'string' && v.trim().length > 0);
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
      if (x === undefined) return 1;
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
    note: 'Hermes keeps full run history only on its own host; this lists the cron-run sessions the sidecar can link to their job, and each job\'s last run.',
  };
  const answer = (entries: CronRunEntry[], total: number) => {
    const hasMore = offset + entries.length < total;
    return { entries, total, offset, limit, hasMore, nextOffset: hasMore ? offset + entries.length : null, ...partial };
  };
  if (!agentMatches(ctx, agentId)) {
    if (jobId) throw jobNotFound(jobId);
    return answer([], 0);
  }

  // Every job, disabled ones too, and the names they hold now (cronRuns.ts)
  const now = Date.now();
  let read: JobList;
  try {
    read = await hermes(ctx, null, () => ctx.hermes.jobs.list());
  } catch (err) {
    if (!(err instanceof HermesError && err.kind === 'too_large')) throw err;
    if (!jobId) throw listTooLarge();
    // A list too large to read: one job's own record still is, by its id; no title links then
    read = { jobs: [], truncated: true, skipped: 0, skippedJobs: [] };
  }
  const jobs = [...read.jobs];
  const history = nameHistory(ctx);
  observeNames(history, jobs, now);
  if (jobId && !jobs.some((job) => job.id === jobId)) {
    // A list cut at the read limit proves nothing about a job past it: ask for that job
    if (!read.truncated) throw jobNotFound(jobId);
    jobs.push(await readJob(ctx, jobId));
  }
  // A list that is cut, or that left out jobs whose names it could not all keep, cannot show that a
  // name belongs to one job only: titles link nothing then. Names of the left-out jobs it kept make
  // a title that matches them link nothing either.
  const complete = !read.truncated && read.skipped === read.skippedJobs.length;
  const index = new JobIndex(jobs, complete ? history : null, now, read.skippedJobs);
  const filtered = Boolean(statuses || (status && status !== 'all') || deliveryStatuses || deliveryStatus || query || runId);
  // Without filters, newest first, the scan stops once no session further down can end later than
  // the newest `offset + limit + 1` runs it has (END_AFTER_ACTIVITY_MS): those are then the right
  // ones, and the one past the page says there is more. `total` counts the runs read so far. Else it
  // reads up to the setting's bound.
  const need = sortDir === 'desc' && !filtered ? offset + limit + 1 : Infinity;
  const scanMax = ctx.settings.get(settings).runSessions;

  let entries: CronRunEntry[] = [];
  const sessionOf = new Map<CronRunEntry, HermesSession>();
  const seen = new Set<string>();
  let quietest = Infinity;
  for (let scanned = 0; scanned < scanMax;) {
    const pageLimit = Math.min(SESSION_PAGE, scanMax - scanned);
    const page = await ctx.hermes.sessions.list({ source: 'cron', limit: pageLimit, offset: scanned });
    for (const session of page.sessions) {
      if (seen.has(session.id)) continue;
      seen.add(session.id);
      if (session.pinned !== true && typeof session.last_active === 'number' && Number.isFinite(session.last_active)) {
        quietest = Math.min(quietest, session.last_active * 1000);
      }
      const owner = index.jobOf(session);
      if (!owner || (jobId && owner !== jobId)) continue;
      const entry = sessionEntry(session, index.byId.get(owner), owner);
      if (!entry) continue;
      entries.push(entry);
      sessionOf.set(entry, session);
    }
    scanned += pageLimit;
    if ((!page.hasMore && page.sessions.length < pageLimit) || page.sessions.length === 0) break;
    if (entries.length >= need && Number.isFinite(quietest)) {
      const kept = entries.map((entry) => entry.ts).sort((a, b) => b - a)[need - 1];
      if (kept >= quietest + END_AFTER_ACTIVITY_MS) break;
    }
  }
  for (const job of jobId ? [index.byId.get(jobId)!] : jobs) {
    if (!isHermesJobId(job.id)) continue;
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
  const job = await write(ctx, null, 'created the job', 'create', () => ctx.hermes.jobs.create(body));
  // The sidecar named it: its runs are its own from its creation on
  const now = Date.now();
  observeNames(nameHistory(ctx), [job], now, { exact: true, since: isoMs(job.created_at) ?? now });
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
  // From the read to the last write, after any other change or run of this job from this sidecar
  return queueOf(ctx).run(jobId, () => updateJob(ctx, method, jobId, params.patch));
};

async function updateJob(ctx: SidecarContext, method: string, jobId: string, patch: unknown) {
  // Read and PATCH by the exact id only (cron/jobs.py:1924, :1644): an edit of fields needs no list
  const job = await readJob(ctx, jobId);
  const plan = planUpdate(job, patch, ctx.agentId);
  if (planIsEmpty(plan)) return toCronJob(job, ctx.agentId);
  // Pause and resume also reach a job by name (:2159, :2184)
  if (plan.enable !== undefined) await refuseNameFallback(ctx, method, jobId);
  const history = nameHistory(ctx);
  let result: HermesJob = job;
  const fields = Object.keys(plan.patch);
  if (fields.length > 0) {
    // The name held until now, exactly: a rename starts the new one from here
    observeNames(history, [job], Date.now(), { exact: true });
    result = await write(ctx, jobId, `saved the change to ${fields.join(', ')}`, 'patch', () => ctx.hermes.jobs.update(jobId, plan.patch));
    observeNames(history, [result], Date.now(), { exact: true });
  }
  if (plan.enable !== undefined) {
    const enable = plan.enable;
    const switched = enable ? 'resumed' : 'paused';
    try {
      result = await hermes(ctx, jobId, () => (enable ? ctx.hermes.jobs.resume(jobId) : ctx.hermes.jobs.pause(jobId)));
    } catch (err) {
      if (!(err instanceof MethodError || err instanceof HermesError)) throw err;
      const saved = fields.length > 0 ? `Hermes saved the change to ${fields.join(', ')}, but ` : 'Hermes ';
      if (outcomeUnknown(err, 'switch')) {
        // No answer is not a refusal: the switch may have happened
        throw new MethodError(ErrorCodes.UNAVAILABLE, `${saved}did not confirm that it ${switched} the job. Refresh to see its state. (${ctx.scrub(err.message)})`);
      }
      if (fields.length === 0) throw err;
      // The fields are saved; say so rather than let the caller think nothing changed
      throw new MethodError(err instanceof MethodError ? err.code : ErrorCodes.UNAVAILABLE,
        `${saved}did not ${enable ? 'resume' : 'pause'} the job: ${ctx.scrub(err.message)}`);
    }
  }
  ctx.log.info('Hermes job updated', { jobId, fields, ...(plan.enable !== undefined ? { enabled: plan.enable } : {}) });
  return toCronJob(result, ctx.agentId);
}

const remove: Handler = async (params, ctx) => {
  const method = 'cron.remove';
  checkParamKeys(method, params, ['id', 'jobId', 'expectedConfigRevision']);
  if (params.expectedConfigRevision !== undefined && params.expectedConfigRevision !== null) {
    throw refuse(method, 'expectedConfigRevision', 'has no Hermes equivalent: Hermes keeps no revision of a job');
  }
  const jobId = jobIdOf(method, params);
  return queueOf(ctx).run(jobId, async () => {
    // Hermes deletes by id, else by name (cron/jobs.py:2304): delete only a job that has this id,
    // and none while another is named like it. A change between this read and the delete made
    // outside the sidecar (this job removed and another named like its id, both in that moment) is
    // not covered: Hermes has no delete by id only.
    await readJob(ctx, jobId);
    await refuseNameFallback(ctx, method, jobId);
    await write(ctx, jobId, 'removed the job', 'delete', () => ctx.hermes.jobs.remove(jobId));
    ctx.log.info('Hermes job removed', { jobId });
    return { ok: true, removed: true };
  });
};

// ─── cron.run ──────────────────────────────────────────────────────────────────

/**
 * Whether a run holds the job now, as Hermes decides it (cron/jobs.py:2248 `_claim_is_live`): a
 * fire claim (cron/jobs.py:2783) whose `at` is a readable time no older than its lease and not in
 * the future. A malformed or future-dated claim holds nothing, there as here.
 */
export function runIsLive(job: HermesJob, now = Date.now()): boolean {
  const claim = job.fire_claim;
  if (!claim || typeof claim !== 'object' || Array.isArray(claim)) return false;
  const at = isoMs((claim as { at?: unknown }).at);
  return at !== undefined && now - at >= 0 && now - at < FIRE_CLAIM_TTL_MS;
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
  return queueOf(ctx).run(jobId, () => runJob(ctx, method, jobId, mode));
};

async function runJob(ctx: SidecarContext, method: string, jobId: string, mode: 'due' | 'force' | 'if-enabled') {
  const job = await readJob(ctx, jobId);
  const enabled = isRunnable(job);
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
    // resume the schedule the operator paused. Pauses from this sidecar wait for this read and the
    // run request (cronQueue.ts). One made elsewhere between them is undone by the run: Hermes' run
    // route takes no condition on the job's state (api_server.py:3375-3394). Pausing again restores it.
    throw invalidRequest('This job is paused, and Hermes cannot run a paused job without resuming its schedule. Resume the job, then run it.');
  }
  if (runIsLive(job)) return { ok: true, ran: false, reason: 'already-running' };
  const nextMs = isoMs(job.next_run_at);
  if (mode === 'due' && (nextMs === undefined || nextMs > Date.now())) return { ok: true, ran: false, reason: 'not-due' };
  // Hermes' run-now reaches a job by id, else by name (cron/jobs.py:2224)
  await refuseNameFallback(ctx, method, jobId);
  const queued = await write(ctx, jobId, 'queued the run', 'run', () => ctx.hermes.jobs.run(jobId));
  ctx.log.info('Hermes job run queued', { jobId });
  const at = isoMs(queued.next_run_at);
  // Queued, not started: Hermes' ticker takes it within a minute, and cron.runs shows it once it ends
  return { ok: true, enqueued: true, jobId, ...(at !== undefined ? { nextRunAtMs: at } : {}) };
}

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
