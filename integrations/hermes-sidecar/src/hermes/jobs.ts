/**
 * Hermes jobs API: the scheduler of record for crons (gateway/platforms/api_server.py:1577-1584
 * routes, handlers from :3292). The sidecar mirrors nothing and fires nothing; every read and
 * write goes here.
 *
 * - list: GET /api/jobs (:3292). Without `include_disabled=true` Hermes leaves disabled jobs out
 *   (cron/jobs.py:1960 `list_jobs`), so the sidecar always asks for them. No paging.
 * - get: GET /api/jobs/{id} (:3345).
 * - create: POST /api/jobs (:3303). Reads only `name` (required, at most 200 characters),
 *   `schedule` (a string Hermes parses, cron/jobs.py:788 `parse_schedule`), `prompt` (at most
 *   5000 characters), `deliver` (default "local"), `skills`, `repeat`, `paused`, `paused_reason`
 *   and `timezone`; anything else in the body (a model, say) is ignored.
 * - update: PATCH /api/jobs/{id} (api_server_cron_jobs.py:43). Keeps only `name`, `schedule`,
 *   `prompt`, `deliver`, `skills`, `skill`, `repeat`, `enabled` and `timezone`
 *   (api_server.py:3244 `_UPDATE_ALLOWED_FIELDS`), and merges them into the stored job
 *   (cron/jobs.py:2093 `update_job`): every field it is not sent stays as it was.
 * - delete: DELETE /api/jobs/{id} (:3354), `{ok: true}`.
 * - Delete, pause, resume and run find their job by `resolve_job_ref` (cron/jobs.py:1942, used at
 *   :2159, :2184, :2224, :2304): the job with that exact id, else the one job whose name is that
 *   text in any case. Get and update use the exact id only (cron/jobs.py:1924, :1644). So a call
 *   for an id that is gone can reach another job named like it; `namedLike` counts the jobs Hermes
 *   would find by name, for the caller to refuse that.
 * - pause, resume: POST /api/jobs/{id}/pause|resume (:3367, :3371; cron/jobs.py:2148, :2175).
 * - run: POST /api/jobs/{id}/run (:3375; cron/jobs.py:2221 `trigger_job`). Only sets `next_run_at`
 *   to now for Hermes' in-process ticker, which runs every 60 s (cron/jobs.py:100
 *   TICKER_INTERVAL_SECONDS). It also sets `enabled: true` and clears the pause markers, so it
 *   resumes a paused job.
 *
 * Ids are 12 lowercase hex characters; any other id is 400 "Invalid job ID format" before a
 * lookup (api_server.py:3242 `_JOB_ID_RE`, :3267). Errors are `{"error": "<text>"}`, not the
 * sessions envelope (fixtures hs-03-jobs-get-error-unknown.json, hs-03-jobs-get-error-bad-id.json);
 * the transport reads both. A Hermes without the cron module answers 501 "Cron module not
 * available" on every jobs route (:3260).
 */
import { HermesError, type HermesTransport } from './http.js';

/** A Hermes job id (api_server.py:3242 `_JOB_ID_RE`). */
export const HERMES_JOB_ID = /^[a-f0-9]{12}$/;
/** The longest name and prompt Hermes takes (api_server.py:3245-3246). */
export const HERMES_JOB_NAME_MAX = 200;
export const HERMES_JOB_PROMPT_MAX = 5000;
/**
 * The most jobs the sidecar reads from one list; Hermes has no paging, the bound is ours. A list
 * cut at it says `truncated`, and what a cut list cannot prove (that a job does not exist, that a
 * run's title names only one job) is not taken from it.
 */
export const HERMES_JOBS_READ_MAX = 2000;
/**
 * Hermes answers the whole list in one body; the transport reads at most 32 MiB of an answer
 * (hermes/http.ts DEFAULT_MAX_RESPONSE_BYTES). A larger list cannot be read at all, apart from the
 * row limit above: a call that needs it fails with `too_large`.
 */
export const HERMES_JOBS_LIST_BYTES = 32 * 1024 * 1024;
/** The records of skipped entries kept for their names (cronRuns.ts); past it, names are unknown. */
export const HERMES_JOBS_SKIPPED_KEPT = 100;
/**
 * The ids a listed job may have. Hermes makes 12 hex characters (cron/jobs.py:1839), and its API
 * addresses nothing else (api_server.py:3242); a hand-edited jobs file can hold another id, which
 * `_normalize_job_record` passes on as text (cron/jobs.py:512). Such a job is listed, marked as one
 * the API cannot change; an id that is not printable text of a bounded length is not listed.
 */
const LISTABLE_ID = /^[\x21-\x7e]{1,128}$/;

/**
 * A stored schedule (cron/jobs.py:771-800): `once` with `run_at`, `interval` with `minutes`, or
 * `cron` with `expr`; `display` is what Hermes' own apps show.
 */
export interface HermesJobSchedule {
  kind: string;
  run_at?: string;
  minutes?: number;
  expr?: string;
  display?: string;
}

/**
 * A job as the API returns it (cron/jobs.py:1869-1906 `create_job`, read through
 * `_normalize_job_record` at :508; fixtures hs-03-jobs-*.json). Every field the sidecar does not
 * translate is kept as Hermes sent it and never written back.
 *
 * The types say what Hermes writes, not what a record holds: Hermes stores most fields as it was
 * given them (`deliver` and `enabled` are not checked on create or update, api_server.py:3328,
 * cron/jobs.py:1742), and a jobs file can be edited by hand. Readers check each value's type
 * (methods/cronJobs.ts); only `id` is checked here.
 */
export interface HermesJob {
  id: string;
  name?: string;
  prompt?: string;
  skills?: unknown;
  skill?: string | null;
  model?: string | null;
  provider?: string | null;
  base_url?: string | null;
  script?: string | null;
  no_agent?: unknown;
  monitor_script?: string | null;
  monitor_url?: string | null;
  context_from?: unknown;
  schedule?: HermesJobSchedule | string | null;
  schedule_display?: string;
  /** `{times, completed}` as Hermes writes it; a hand-edited file can hold anything. */
  repeat?: unknown;
  /** Not checked on create or update (cron/jobs.py:1742): any JSON value; absent means on. */
  enabled?: unknown;
  /** scheduled, paused, completed or error (cron/jobs.py:543 `effective_job_state`). */
  state?: string;
  paused_at?: string | null;
  paused_reason?: string | null;
  created_at?: string;
  next_run_at?: string | null;
  last_run_at?: string | null;
  last_status?: string | null;
  last_error?: string | null;
  last_delivery_error?: string | null;
  failure_streak?: number;
  /** A string, a list of targets, or anything else (api_server.py:3328 takes it unchecked). */
  deliver?: unknown;
  origin?: unknown;
  enabled_toolsets?: unknown;
  workdir?: string | null;
  timezone?: string | null;
  reasoning_effort?: string | null;
  /** Set by a run-now until the run is claimed (cron/jobs.py:2221 `trigger_job`). */
  manual_run_at?: string | null;
  /**
   * `{at, by}` while a run holds the job (cron/jobs.py:2783 `claim_job_for_fire`), refreshed by the
   * run's heartbeat and live for 300 s (cron/constants.py:9), set back to null when the run ends
   * (cron/jobs.py:2427).
   */
  fire_claim?: unknown;
  [field: string]: unknown;
}

/** What POST /api/jobs reads (api_server.py:3303-3335). */
export interface HermesJobCreate {
  name: string;
  schedule: string;
  prompt: string;
  deliver: string;
  paused?: boolean;
  timezone?: string;
}

/** What PATCH /api/jobs/{id} keeps (api_server.py:3245), as far as the sidecar writes it. */
export interface HermesJobPatch {
  name?: string;
  schedule?: string;
  prompt?: string;
  deliver?: string;
  /** null clears a job's pinned zone, so cron expressions follow the profile's zone again. */
  timezone?: string | null;
}

/**
 * A read of the whole job list. `skipped` counts entries that are not listed (no usable id, or an id
 * listed twice); `skippedJobs` keeps up to HERMES_JOBS_SKIPPED_KEPT of those that are records, for
 * their names: Hermes still runs such a job and titles its runs by its name.
 */
export interface JobList {
  jobs: HermesJob[];
  truncated: boolean;
  skipped: number;
  skippedJobs: Record<string, unknown>[];
}

/** Whether the jobs routes answer: `missing` for a Hermes without them (501, or no route at all). */
export type JobsProbe = 'available' | 'missing' | 'unknown';

export interface JobsApi {
  list(): Promise<JobList>;
  get(jobId: string): Promise<HermesJob>;
  create(body: HermesJobCreate): Promise<HermesJob>;
  update(jobId: string, patch: HermesJobPatch): Promise<HermesJob>;
  /** Resolves when Hermes confirms the removal (`{ok: true}`); any other answer is a protocol error. */
  remove(jobId: string): Promise<void>;
  pause(jobId: string): Promise<HermesJob>;
  resume(jobId: string): Promise<HermesJob>;
  /** Queue a run for Hermes' ticker. */
  run(jobId: string): Promise<HermesJob>;
  /**
   * How many jobs Hermes shows under this id as their name, other than the job with the id: what
   * its name fallback would reach (`resolve_job_ref`). Reads the whole list, with no row limit;
   * fails with `too_large` when the list is larger than the transport reads.
   */
  namedLike(jobId: string): Promise<number>;
  probe(timeoutMs: number): Promise<JobsProbe>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function isHermesJobId(value: unknown): value is string {
  return typeof value === 'string' && HERMES_JOB_ID.test(value);
}

/** A job from an untrusted body, or null when it is not one (no listable id). */
export function asJob(value: unknown): HermesJob | null {
  if (!isRecord(value) || typeof value.id !== 'string' || !LISTABLE_ID.test(value.id)) return null;
  return value as HermesJob;
}

/** `{job: {...}}` from get, create, update, pause, resume and run. */
export function asJobEnvelope(value: unknown): HermesJob {
  const job = isRecord(value) ? asJob(value.job) : null;
  if (!job) throw new HermesError('protocol', 'Hermes sent an unexpected job answer');
  return job;
}

/**
 * `{jobs: [...]}` from list; entries that are not jobs are skipped, and at most `max` are kept.
 * An id listed twice (a hand-edited file) is kept once: every API call by that id reaches the
 * first record (cron/jobs.py:1924 `get_job`, :1644 `_with_job`).
 */
export function asJobList(value: unknown, max = HERMES_JOBS_READ_MAX): JobList {
  if (!isRecord(value) || !Array.isArray(value.jobs)) throw new HermesError('protocol', 'Hermes sent an unexpected job list');
  const jobs: HermesJob[] = [];
  const seen = new Set<string>();
  const skippedJobs: Record<string, unknown>[] = [];
  let skipped = 0;
  for (const raw of value.jobs) {
    const job = asJob(raw);
    if (!job || seen.has(job.id)) {
      skipped += 1;
      if (isRecord(raw) && skippedJobs.length < HERMES_JOBS_SKIPPED_KEPT) skippedJobs.push(raw);
      continue;
    }
    if (jobs.length >= max) return { jobs, truncated: true, skipped, skippedJobs };
    seen.add(job.id);
    jobs.push(job);
  }
  return { jobs, truncated: false, skipped, skippedJobs };
}

/**
 * The job an answer about `jobId` holds. Delete, pause, resume and run reach a job by id or else by
 * name (cron/jobs.py:1942), so an answer for another job means Hermes acted on that one: say so,
 * rather than confirm a change to the job asked for.
 */
function sameJob(job: HermesJob, jobId: string, what: string): HermesJob {
  if (job.id !== jobId) {
    throw new HermesError('protocol', `Hermes answered ${what} for job ${job.id.slice(0, 64)}, not ${jobId}: it acted on another job`);
  }
  return job;
}

/**
 * From a whole list answer, the jobs `resolve_job_ref` could reach by name for an id: the name
 * compared in lower case (cron/jobs.py:1951-1952), the job with the id itself left out (its first
 * record: the id wins over a name, :1948-1950). The list shows names normalized (stripped, or made
 * from the prompt when a job has none, cron/jobs.py:508-525), so a name is counted when either form
 * matches: a job Hermes might reach is never missed, at the cost of an occasional needless refusal.
 */
export function namedLikeIn(value: unknown, jobId: string): number {
  if (!isRecord(value) || !Array.isArray(value.jobs)) throw new HermesError('protocol', 'Hermes sent an unexpected job list');
  const ref = jobId.toLowerCase();
  let own = false;
  let namedLike = 0;
  for (const raw of value.jobs) {
    if (!isRecord(raw)) continue;
    if (!own && raw.id === jobId) {
      own = true;
      continue;
    }
    const name = typeof raw.name === 'string' ? raw.name.toLowerCase() : '';
    if (name === ref || name.trim() === ref) namedLike += 1;
  }
  return namedLike;
}

export function createJobsApi(transport: HermesTransport): JobsApi {
  const jobPath = (jobId: string, ...rest: string[]) => ['api', 'jobs', jobId, ...rest];
  return {
    async list() {
      const res = await transport.request({ method: 'GET', path: ['api', 'jobs'], query: { include_disabled: 'true' } });
      return asJobList(res.body);
    },

    async get(jobId) {
      const res = await transport.request({ method: 'GET', path: jobPath(jobId) });
      return asJobEnvelope(res.body);
    },

    async create(body) {
      const res = await transport.request({ method: 'POST', path: ['api', 'jobs'], body });
      return asJobEnvelope(res.body);
    },

    async update(jobId, patch) {
      const res = await transport.request({ method: 'PATCH', path: jobPath(jobId), body: patch });
      return sameJob(asJobEnvelope(res.body), jobId, 'the change');
    },

    async remove(jobId) {
      const res = await transport.request({ method: 'DELETE', path: jobPath(jobId) });
      // `{ok: true}` (api_server.py:3363) confirms it; a missing job is a 404, which the transport
      // throws. Any other answer says nothing about whether the job is gone. The answer names no job
      // (`remove_job` returns only a boolean, cron/jobs.py:2302), so unlike pause, resume and run it
      // cannot show which job Hermes removed.
      if (!isRecord(res.body) || res.body.ok !== true) throw new HermesError('protocol', 'Hermes answered the removal without confirming it');
    },

    async pause(jobId) {
      const res = await transport.request({ method: 'POST', path: jobPath(jobId, 'pause') });
      return sameJob(asJobEnvelope(res.body), jobId, 'the pause');
    },

    async resume(jobId) {
      const res = await transport.request({ method: 'POST', path: jobPath(jobId, 'resume') });
      return sameJob(asJobEnvelope(res.body), jobId, 'the resume');
    },

    async run(jobId) {
      // No body: a `prompt` here would be a one-off extra prompt for this run (api_server.py:3386),
      // which OpenClaw's cron.run has no field for
      const res = await transport.request({ method: 'POST', path: jobPath(jobId, 'run') });
      return sameJob(asJobEnvelope(res.body), jobId, 'the run');
    },

    async namedLike(jobId) {
      const res = await transport.request({ method: 'GET', path: ['api', 'jobs'], query: { include_disabled: 'true' } });
      return namedLikeIn(res.body, jobId);
    },

    async probe(timeoutMs) {
      try {
        await transport.request({ method: 'GET', path: ['api', 'jobs'], timeoutMs });
        return 'available';
      } catch (err) {
        // 501: Hermes runs without its cron module (api_server.py:3260); 404: a Hermes with no jobs
        // routes at all. Anything else (down, slow, a bad key) says nothing about the routes.
        if (err instanceof HermesError && err.kind === 'http' && (err.status === 501 || err.status === 404)) return 'missing';
        return 'unknown';
      }
    },
  };
}
