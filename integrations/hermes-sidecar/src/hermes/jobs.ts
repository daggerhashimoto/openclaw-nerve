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
/** The most jobs the sidecar reads from one list; Hermes has no paging, the bound is ours. */
export const HERMES_JOBS_READ_MAX = 2000;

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
 */
export interface HermesJob {
  id: string;
  name?: string;
  prompt?: string;
  skills?: string[];
  skill?: string | null;
  model?: string | null;
  provider?: string | null;
  base_url?: string | null;
  script?: string | null;
  no_agent?: boolean;
  monitor_script?: string | null;
  monitor_url?: string | null;
  context_from?: unknown;
  schedule?: HermesJobSchedule | string | null;
  schedule_display?: string;
  repeat?: { times?: number | null; completed?: number } | null;
  enabled?: boolean;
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
  deliver?: string | null;
  origin?: unknown;
  enabled_toolsets?: string[] | null;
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

/** Whether the jobs routes answer: `missing` for a Hermes without them (501, or no route at all). */
export type JobsProbe = 'available' | 'missing' | 'unknown';

export interface JobsApi {
  list(): Promise<{ jobs: HermesJob[]; truncated: boolean }>;
  get(jobId: string): Promise<HermesJob>;
  create(body: HermesJobCreate): Promise<HermesJob>;
  update(jobId: string, patch: HermesJobPatch): Promise<HermesJob>;
  /** True when Hermes removed it. */
  remove(jobId: string): Promise<boolean>;
  pause(jobId: string): Promise<HermesJob>;
  resume(jobId: string): Promise<HermesJob>;
  /** Queue a run for Hermes' ticker. */
  run(jobId: string): Promise<HermesJob>;
  probe(timeoutMs: number): Promise<JobsProbe>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function isHermesJobId(value: unknown): value is string {
  return typeof value === 'string' && HERMES_JOB_ID.test(value);
}

/** A job from an untrusted body, or null when it is not one (no usable id). */
export function asJob(value: unknown): HermesJob | null {
  if (!isRecord(value) || !isHermesJobId(value.id)) return null;
  return value as HermesJob;
}

/** `{job: {...}}` from get, create, update, pause, resume and run. */
export function asJobEnvelope(value: unknown): HermesJob {
  const job = isRecord(value) ? asJob(value.job) : null;
  if (!job) throw new HermesError('protocol', 'Hermes sent an unexpected job answer');
  return job;
}

/** `{jobs: [...]}` from list; entries that are not jobs are skipped, and at most `max` are kept. */
export function asJobList(value: unknown, max = HERMES_JOBS_READ_MAX): { jobs: HermesJob[]; truncated: boolean } {
  if (!isRecord(value) || !Array.isArray(value.jobs)) throw new HermesError('protocol', 'Hermes sent an unexpected job list');
  const jobs: HermesJob[] = [];
  for (const raw of value.jobs) {
    const job = asJob(raw);
    if (!job) continue;
    if (jobs.length >= max) return { jobs, truncated: true };
    jobs.push(job);
  }
  return { jobs, truncated: false };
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
      return asJobEnvelope(res.body);
    },

    async remove(jobId) {
      const res = await transport.request({ method: 'DELETE', path: jobPath(jobId) });
      return isRecord(res.body) && res.body.ok === true;
    },

    async pause(jobId) {
      const res = await transport.request({ method: 'POST', path: jobPath(jobId, 'pause') });
      return asJobEnvelope(res.body);
    },

    async resume(jobId) {
      const res = await transport.request({ method: 'POST', path: jobPath(jobId, 'resume') });
      return asJobEnvelope(res.body);
    },

    async run(jobId) {
      // No body: a `prompt` here would be a one-off extra prompt for this run (api_server.py:3386),
      // which OpenClaw's cron.run has no field for
      const res = await transport.request({ method: 'POST', path: jobPath(jobId, 'run') });
      return asJobEnvelope(res.body);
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
