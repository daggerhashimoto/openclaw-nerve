/**
 * The run history of Hermes jobs, as far as Hermes' API can prove it, and the session keys of the
 * sessions cron runs make.
 *
 * Hermes keeps a job's full history where only a process on its own host can read it
 * (`cron/executions.db` and `cron/output/<job>/`, read by hermes_cli/web_routers/cron.py:525
 * `_list_cron_job_runs_sync`). The sidecar does not read those. Over the API there is:
 * - the job's last run: `last_run_at`, `last_status`, `last_error` (cron/jobs.py:2388
 *   `_record_run_outcome`);
 * - one session per agent run, with `source: "cron"` (gateway/session_cron.py:141), which
 *   GET /api/sessions?source=cron lists (fixture hs-03-jobs-sessions-source-cron.json). The row
 *   does not name its job (api_server.py:2438 `_session_response` leaves the job id out). Its
 *   title does, once the run ends: "<the job's name, whitespace collapsed, first 60 characters> ·
 *   <Mon DD HH:MM>" (cron/scheduler.py:2058-2059), with " #N" appended when that title is taken
 *   (:62 `_set_cron_session_title`), or "cron <job id>" when no title from the name can be written
 *   (:2061, :2067). A run from before Hermes 1.0 has an id that names its job,
 *   `cron_<job id>_<YYYYmmdd_HHMMSS>` (persistence/authority/bindings.py:43).
 *
 * So a session is a job's run when its id names the job, or its title names exactly one job that
 * existed when the run started. A renamed job's older runs carry the old name and are not found;
 * two jobs whose names share their first 60 characters cannot be told apart and neither gets
 * those runs. Script-only jobs make no session (hermes_cli/web_routers/cron.py:532); their last
 * run still shows from the job's own fields. `cron.runs` says it is partial for these reasons.
 */
import type { SessionKeyRule } from '../core/sessionDirectory.js';
import type { HermesJob } from '../hermes/jobs.js';
import type { HermesSession } from '../hermes/types.js';
import { slugOf, type SessionKeys } from '../mapping/sessionKeys.js';
import { isoMs, runStatusOf, type CronDeliveryStatus, type CronRunStatus } from './cronJobs.js';

/**
 * The cron room every Hermes cron run is filed under: `agent:<id>:cron:jobs:run:<session>`.
 * A run's session is often first listed while it runs, before Hermes titles it, so its job is not
 * known then; one room for all of them keeps a run's key the same from its first sighting on. A
 * pre-1.0 run, whose id names its job, goes under that job's id instead. Nerve files
 * `<cron room>:run:<session>` keys as cron runs (src/features/sessions/sessionKeys.ts CRON_RUN_RE).
 */
export const CRON_RUN_ROOM = 'jobs';

const LEGACY_RUN_ID = /^cron_([a-f0-9]{12})_\d{8}_\d{6}$/;
const PLAIN_ID = /^[A-Za-z0-9._-]{1,128}$/;
/** The time Hermes stamps on a run's title (`%b %d %H:%M`), and the " #N" it adds on a clash. */
const TITLE_STAMP = /^\S{1,12} \d{1,2} \d{2}:\d{2}(?: #\d{1,6})?$/;
const FALLBACK_TITLE = /^cron ([a-f0-9]{12})(?: #\d{1,6}| \S{1,6})?$/;
const TITLE_SEPARATOR = ' · ';
/** How long before a run a job may have been made and still own it: clocks of one host, so small. */
const CREATED_SLACK_MS = 60_000;
/** How long after a run's session ends Hermes may stamp the job's `last_run_at`. */
const LAST_RUN_SLACK_MS = 300_000;

/** The job id a pre-1.0 cron run's session id names, or null. */
export function legacyJobIdOf(sessionId: string): string | null {
  return LEGACY_RUN_ID.exec(sessionId)?.[1] ?? null;
}

/** The key rule for sessions cron runs make (`source: "cron"`). */
export function cronRunKeyRule(keys: SessionKeys): SessionKeyRule {
  const prefix = `agent:${keys.agentId}:cron:`;
  return {
    keyFor(session) {
      if (session.source !== 'cron') return null;
      const root = session._lineage_root_id ?? session.id;
      return `${prefix}${legacyJobIdOf(root) ?? CRON_RUN_ROOM}:run:${slugOf(root)}`;
    },
    sessionIdFor(key) {
      if (!key.startsWith(prefix)) return null;
      const match = /^(jobs|[a-f0-9]{12}):run:(.+)$/.exec(key.slice(prefix.length));
      if (!match) return null;
      const id = match[2];
      // A hashed slug names no id; the state's session map holds those
      return PLAIN_ID.test(id) && id !== '.' && id !== '..' && !id.startsWith('h~') ? id : null;
    },
  };
}

/** The title base Hermes makes from a name (cron/scheduler.py:2058). */
export function titleBase(name: string): string {
  return Array.from(name.split(/\s+/).filter(Boolean).join(' ')).slice(0, 60).join('').trim();
}

/** The names Hermes may have titled a job's runs by. */
function basesOf(job: HermesJob): string[] {
  const name = typeof job.name === 'string' ? job.name : '';
  const bases = [titleBase(name)];
  // The API shows a nameless job under a label made from its prompt (cron/jobs.py:508-525), while
  // a run is titled from the prompt itself (cron/scheduler.py:2445)
  const prompt = typeof job.prompt === 'string' ? job.prompt : '';
  if (prompt && name.trim() === prompt.slice(0, 50).trim()) bases.push(titleBase(prompt));
  return [...new Set(bases.filter((b) => b.length > 0))];
}

/** Read a run's title: the base a name made, or the job id a fallback title names. */
export function readRunTitle(title: unknown): { base: string } | { jobId: string } | null {
  if (typeof title !== 'string' || title.length === 0 || title.length > 400) return null;
  const at = title.lastIndexOf(TITLE_SEPARATOR);
  if (at > 0 && TITLE_STAMP.test(title.slice(at + TITLE_SEPARATOR.length))) return { base: title.slice(0, at) };
  const fallback = FALLBACK_TITLE.exec(title);
  return fallback ? { jobId: fallback[1] } : null;
}

/** Title bases to jobs, built once per read. */
export class JobIndex {
  private readonly byBase = new Map<string, HermesJob[]>();
  readonly byId = new Map<string, HermesJob>();

  constructor(jobs: readonly HermesJob[]) {
    for (const job of jobs) {
      this.byId.set(job.id, job);
      for (const base of basesOf(job)) {
        const list = this.byBase.get(base);
        if (list) list.push(job);
        else this.byBase.set(base, [job]);
      }
    }
  }

  /** The job id a cron session is a run of, or null when the API cannot tell. */
  jobOf(session: HermesSession): string | null {
    if (session.source !== 'cron') return null;
    const legacy = legacyJobIdOf(session._lineage_root_id ?? session.id);
    if (legacy) return legacy;
    const read = readRunTitle(session.title);
    if (!read) return null;
    if ('jobId' in read) return read.jobId;
    const startedMs = typeof session.started_at === 'number' ? session.started_at * 1000 : null;
    const owners = (this.byBase.get(read.base) ?? []).filter((job) => {
      const created = isoMs(job.created_at);
      return startedMs === null || created === undefined || created <= startedMs + CREATED_SLACK_MS;
    });
    return owners.length === 1 ? owners[0].id : null;
  }
}

/** OpenClaw's CronRunLogEntry, as far as Hermes fills it. */
export interface CronRunEntry {
  ts: number;
  jobId: string;
  jobName?: string;
  action: 'finished';
  status?: CronRunStatus;
  error?: string;
  runAtMs?: number;
  durationMs?: number;
  sessionId?: string;
  sessionKey?: string;
  model?: string;
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_tokens?: number; cache_write_tokens?: number };
  deliveryStatus?: CronDeliveryStatus;
  deliveryError?: string;
}

/**
 * A session's run status from how Hermes ended it (cron/scheduler_bookkeeping.py:250-255 books
 * `cron_complete` when the last row is a real reply and `cron_incomplete_no_output` otherwise;
 * cron/scheduler_session_cleanup.py:22 `cron_suppressed` for a gated run). Others are unknown.
 */
export function statusOfEndReason(reason: unknown): CronRunStatus | undefined {
  if (reason === 'cron_complete') return 'ok';
  if (reason === 'cron_incomplete_no_output') return 'error';
  if (reason === 'cron_suppressed') return 'skipped';
  return undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function secondsMs(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value < 8.64e12 ? Math.floor(value * 1000) : undefined;
}

/** The entry for one finished cron session; null while it runs. */
export function sessionEntry(session: HermesSession, job: HermesJob | undefined, jobId: string): CronRunEntry | null {
  const endedMs = secondsMs(session.ended_at);
  if (endedMs === undefined) return null;
  const startedMs = secondsMs(session.started_at);
  const status = statusOfEndReason(session.end_reason);
  const usage = {
    ...(count(session.input_tokens) !== undefined ? { input_tokens: count(session.input_tokens) } : {}),
    ...(count(session.output_tokens) !== undefined ? { output_tokens: count(session.output_tokens) } : {}),
    ...(count(session.cache_read_tokens) !== undefined ? { cache_read_tokens: count(session.cache_read_tokens) } : {}),
    ...(count(session.cache_write_tokens) !== undefined ? { cache_write_tokens: count(session.cache_write_tokens) } : {}),
  };
  return {
    ts: endedMs,
    jobId,
    ...(typeof job?.name === 'string' && job.name ? { jobName: job.name } : {}),
    action: 'finished',
    ...(status ? { status } : {}),
    ...(startedMs !== undefined ? { runAtMs: startedMs, durationMs: Math.max(0, endedMs - startedMs) } : {}),
    sessionId: session.id,
    ...(typeof session.model === 'string' && session.model ? { model: session.model } : {}),
    ...(Object.keys(usage).length > 0 ? { usage } : {}),
  };
}

/**
 * Lay the job's own record of its last run over the session of that run: Hermes' `last_status` and
 * `last_error` say more than the session's end. With no session for it (a script-only job, a
 * renamed job, a session beyond what was read), the last run is an entry of its own.
 */
export function withLastRun(entries: CronRunEntry[], job: HermesJob): CronRunEntry[] {
  const lastMs = isoMs(job.last_run_at);
  if (lastMs === undefined) return entries;
  const status = runStatusOf(job.last_status);
  const error = typeof job.last_error === 'string' && job.last_error ? job.last_error : undefined;
  const deliveryError = typeof job.last_delivery_error === 'string' && job.last_delivery_error ? job.last_delivery_error : undefined;
  const delivery: Pick<CronRunEntry, 'deliveryStatus' | 'deliveryError'> = job.last_status === 'delivery_failed' || deliveryError
    ? { deliveryStatus: 'not-delivered', ...(deliveryError ? { deliveryError } : {}) }
    : {};
  let best: CronRunEntry | null = null;
  for (const entry of entries) {
    if (entry.jobId !== job.id) continue;
    const from = entry.runAtMs ?? entry.ts;
    if (lastMs >= from && lastMs <= entry.ts + LAST_RUN_SLACK_MS && (!best || entry.ts > best.ts)) best = entry;
  }
  if (best) {
    const merged: CronRunEntry = { ...best, ...(status ? { status } : {}), ...(error ? { error } : {}), ...delivery };
    return entries.map((entry) => (entry === best ? merged : entry));
  }
  return [...entries, {
    ts: lastMs,
    jobId: job.id,
    ...(typeof job.name === 'string' && job.name ? { jobName: job.name } : {}),
    action: 'finished',
    ...(status ? { status } : {}),
    ...(error ? { error } : {}),
    ...delivery,
  }];
}
