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
 * A 1.0 run's session id does name its job, but only as a hash that also covers the path of
 * Hermes' home directory (persistence/authority/bindings.py:46-54, the profile id being that path,
 * gateway/session_authorities.py:207), which the sidecar does not know.
 *
 * A name is not an identity: jobs are renamed, a name can pass from one job to another, and a name
 * can look like another job's id. So a title links a run to a job only on evidence:
 * - the run's session id names the job (pre-1.0 ids), or its title is the one Hermes writes only
 *   when it cannot title the run by name: "cron <job id>" with no time (cron/scheduler.py:2060-2061,
 *   :2067-2069). A title with a time is always a name, even when it looks like an id;
 * - the sidecar saw that job hold that name both before and after the run started, and saw no other
 *   job hold it then (`NameHistory`, kept in the state from every jobs list it reads);
 * - or the run is the job's last one: the job is the only one named so now, and its `last_run_at`
 *   was stamped just after the session ended.
 * Any other run is left out. So a job's runs from before the sidecar first saw it are not listed,
 * except its last; nor are runs of a job listed past the read limit, nor runs between two reads
 * across which the job's name changed. Script-only jobs make no session
 * (hermes_cli/web_routers/cron.py:532); their last run still shows from the job's own fields.
 * `cron.runs` says it is partial for these reasons.
 */
import { createHash } from 'node:crypto';
import type { SessionKeyRule } from '../core/sessionDirectory.js';
import { isHermesJobId, type HermesJob } from '../hermes/jobs.js';
import type { HermesSession } from '../hermes/types.js';
import { slugOf, type SessionKeys } from '../mapping/sessionKeys.js';
import type { ExtensionTable } from '../state/store.js';
import {
  deliveryOf,
  isoMs,
  LAST_RUN_AFTER_DELIVERY_MS,
  LAST_RUN_AFTER_LOCAL_MS,
  runStatusOf,
  type CronDeliveryStatus,
  type CronRunStatus,
} from './cronJobs.js';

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
/** The names kept per job, newest last; an older one falls out and its runs are no longer linked. */
const MAX_NAME_SEGMENTS = 6;
/** Jobs whose names the state keeps: twice the read limit, so deleted jobs age out. */
export const NAME_HISTORY_JOBS = 4_000;
/** How stale the stored end of a name may get before it is written again (one state write per job). */
const NAME_PERSIST_MS = 5 * 60_000;
const NAME_HASH = /^[0-9a-f]{16}$/;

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
      const root = rootOf(session);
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

/** A session's lineage root: its id when Hermes sends no root, or one that is not text. */
function rootOf(session: HermesSession): string {
  const root = session._lineage_root_id;
  return typeof root === 'string' && root.length > 0 ? root : session.id;
}

/**
 * The names Hermes may have titled a job's runs by (cron/scheduler.py:2445 `name or prompt or id`,
 * then :2058). At most two: the name, and the prompt or the id.
 */
function basesOf(job: HermesJob): string[] {
  const name = typeof job.name === 'string' ? job.name : '';
  const bases = [titleBase(name)];
  // The API shows a nameless job under a label made from its prompt's first 50 characters
  // (cron/jobs.py:516-524), while a run is titled from the prompt itself
  const prompt = typeof job.prompt === 'string' ? job.prompt : '';
  if (prompt.trim() && name.trim() === Array.from(prompt).slice(0, 50).join('').trim()) bases.push(titleBase(prompt));
  // With neither name nor prompt a run is titled by the job's id, while the API shows a label made
  // from its skills or script (cron/jobs.py:516-524): the id is one of its names then, and a run
  // titled so is linked by the name history like any other name
  else if (!prompt.trim() && isHermesJobId(job.id)) bases.push(job.id);
  return [...new Set(bases.filter((b) => b.length > 0))].sort();
}

/** A name as the state keeps it: a short hash, so the state holds no job's name. */
export function nameHash(base: string): string {
  return createHash('sha256').update(base, 'utf8').digest('hex').slice(0, 16);
}

function namesOf(job: HermesJob): string[] {
  return basesOf(job).map(nameHash).sort();
}

/** One name a job was seen to hold: its hashes, and the first and last time the sidecar saw it. */
export interface NameSegment {
  h: string[];
  f: number;
  t: number;
}

/** The names the sidecar has seen a job hold, oldest first. */
export interface NameHistory {
  s: NameSegment[];
}

/** A stored history, or null for anything that is not one. */
export function parseNameHistory(value: unknown): NameHistory | null {
  if (!value || typeof value !== 'object' || !Array.isArray((value as NameHistory).s)) return null;
  const segments: NameSegment[] = [];
  for (const raw of (value as NameHistory).s.slice(-MAX_NAME_SEGMENTS)) {
    if (!raw || typeof raw !== 'object') return null;
    const { h, f, t } = raw as NameSegment;
    if (!Array.isArray(h) || h.length === 0 || h.length > 2 || !h.every((x) => typeof x === 'string' && NAME_HASH.test(x))) return null;
    if (typeof f !== 'number' || typeof t !== 'number' || !Number.isFinite(f) || !Number.isFinite(t) || f < 0 || t < f) return null;
    segments.push({ h: [...h], f, t });
  }
  return segments.length > 0 ? { s: segments } : null;
}

/**
 * Record the names these jobs hold now. A name seen again extends its segment (written at most
 * every few minutes, or now with `exact`); a new name starts one. `since` is when a job made by the
 * sidecar got its name (its creation), for a job the history does not hold yet.
 *
 * `now` is when the read was asked for: the names in its answer were held then or later. A read
 * asked for before the latest sighting recorded (one that overlapped a rename by this sidecar)
 * adds nothing, so an old name cannot be stamped after the new one was seen.
 */
export function observeNames(
  table: ExtensionTable<NameHistory>,
  jobs: readonly HermesJob[],
  now: number,
  options: { exact?: boolean; since?: number } = {},
): void {
  for (const job of jobs) {
    if (!isHermesJobId(job.id)) continue;
    const h = namesOf(job);
    if (h.length === 0) continue;
    const key = h.join('\n');
    const history = table.get(job.id);
    const last = history?.s[history.s.length - 1];
    if (last && now < last.t) continue;
    if (!history || !last) {
      const from = options.since !== undefined && options.since <= now ? options.since : now;
      table.set(job.id, { s: [{ h, f: from, t: now }] });
      continue;
    }
    if (last.h.join('\n') === key) {
      if (now > last.t && (options.exact || now - last.t >= NAME_PERSIST_MS)) {
        table.set(job.id, { s: [...history.s.slice(0, -1), { ...last, t: now }] });
      }
      continue;
    }
    table.set(job.id, { s: [...history.s, { h, f: now, t: now }].slice(-MAX_NAME_SEGMENTS) });
  }
}

/** Read a run's title: the base a name made, or the job id a fallback title names. */
export function readRunTitle(title: unknown): { base: string } | { jobId: string } | null {
  if (typeof title !== 'string' || title.length === 0 || title.length > 400) return null;
  const at = title.lastIndexOf(TITLE_SEPARATOR);
  if (at > 0 && TITLE_STAMP.test(title.slice(at + TITLE_SEPARATOR.length))) return { base: title.slice(0, at) };
  const fallback = FALLBACK_TITLE.exec(title);
  return fallback ? { jobId: fallback[1] } : null;
}

interface Holder {
  id: string;
  from: number;
  to: number;
}

/** How long after a run's session ends Hermes may stamp the job's last run (cronJobs.ts). */
export function lastRunWindow(job: HermesJob): number {
  return deliveryOf(job).local ? LAST_RUN_AFTER_LOCAL_MS : LAST_RUN_AFTER_DELIVERY_MS;
}

/** Which job a cron session is a run of, from one read of the jobs and the name history. */
export class JobIndex {
  readonly byId = new Map<string, HermesJob>();
  private readonly holders = new Map<string, Holder[]>();
  private readonly current = new Map<string, HermesJob[]>();
  /** Names of jobs the list left out (no usable id, an id listed twice): Hermes still runs them. */
  private readonly unlisted = new Set<string>();
  private readonly titles: boolean;

  /**
   * @param history the name history, observed with `jobs` at `now`; null when the read of the jobs
   *   was cut short, so no name can be proved to belong to one job only, and titles link nothing
   * @param unlisted records the list left out (hermes/jobs.ts `skippedJobs`): a title one of them
   *   could have made links nothing, since the sidecar keeps no history of their names
   */
  constructor(jobs: readonly HermesJob[], history: ExtensionTable<NameHistory> | null, now: number, unlisted: readonly Record<string, unknown>[] = []) {
    this.titles = history !== null;
    for (const raw of unlisted) for (const name of namesOf(raw as HermesJob)) this.unlisted.add(name);
    const currentKey = new Map<string, string>();
    for (const job of jobs) {
      this.byId.set(job.id, job);
      const names = namesOf(job);
      currentKey.set(job.id, names.join('\n'));
      for (const name of names) {
        const list = this.current.get(name);
        if (list) list.push(job);
        else this.current.set(name, [job]);
      }
    }
    for (const [id, entry] of history?.entries() ?? []) {
      entry.s.forEach((segment, i) => {
        // The name a listed job still holds runs on to now: it was seen in this very read
        const held = i === entry.s.length - 1 && currentKey.get(id) === segment.h.join('\n');
        for (const name of segment.h) {
          const list = this.holders.get(name) ?? [];
          list.push({ id, from: segment.f, to: held ? Math.max(now, segment.t) : segment.t });
          this.holders.set(name, list);
        }
      });
    }
  }

  /** The job id a cron session is a run of, or null when the evidence does not name one job. */
  jobOf(session: HermesSession): string | null {
    if (session.source !== 'cron') return null;
    const legacy = legacyJobIdOf(rootOf(session));
    if (legacy) return legacy;
    const read = readRunTitle(session.title);
    if (!read) return null;
    if ('jobId' in read) return read.jobId;
    if (!this.titles) return null;
    const name = nameHash(read.base);
    if (this.unlisted.has(name)) return null;
    const started = secondsMs(session.started_at) ?? secondsMs(session.ended_at);
    if (started !== undefined) {
      const owners = new Set((this.holders.get(name) ?? []).filter((h) => h.from <= started && started <= h.to).map((h) => h.id));
      if (owners.size === 1) return [...owners][0];
      if (owners.size > 1) return null;
    }
    // Not seen then: only the run a job's own record stamps just after the session ended
    const named = this.current.get(name) ?? [];
    const ended = secondsMs(session.ended_at);
    if (named.length !== 1 || ended === undefined) return null;
    const last = isoMs(named[0].last_run_at);
    return last !== undefined && last >= ended && last - ended <= lastRunWindow(named[0]) ? named[0].id : null;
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

/** Text from Hermes, cut to a bound; undefined when it is not text. */
function bounded(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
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
    ...(bounded(job?.name, 200) ? { jobName: bounded(job?.name, 200) } : {}),
    action: 'finished',
    ...(status ? { status } : {}),
    ...(startedMs !== undefined && startedMs <= endedMs ? { runAtMs: startedMs, durationMs: endedMs - startedMs } : {}),
    sessionId: session.id,
    ...(bounded(session.model, 200) ? { model: bounded(session.model, 200) } : {}),
    ...(Object.keys(usage).length > 0 ? { usage } : {}),
  };
}

/**
 * Lay the job's own record of its last run over the session of that run: Hermes' `last_status` and
 * `last_error` say more than the session's end. The session is the run's only when it is the job's
 * latest to end before the stamp and ended just before it (`lastRunWindow`): Hermes records some
 * runs with no session at all (a blocked configuration, a gated or script-only run, a forced
 * release; cron/scheduler.py:1017, :3324), and such a run is an entry of its own, never moved onto
 * the run before it. So is a last run whose session was not read.
 */
export function withLastRun(entries: CronRunEntry[], job: HermesJob): CronRunEntry[] {
  const lastMs = isoMs(job.last_run_at);
  if (lastMs === undefined) return entries;
  const status = runStatusOf(job.last_status);
  const error = bounded(job.last_error, 2_000);
  const deliveryError = bounded(job.last_delivery_error, 2_000);
  const delivery: Pick<CronRunEntry, 'deliveryStatus' | 'deliveryError'> = job.last_status === 'delivery_failed' || deliveryError
    ? { deliveryStatus: 'not-delivered', ...(deliveryError ? { deliveryError } : {}) }
    : {};
  let latest: CronRunEntry | null = null;
  for (const entry of entries) {
    if (entry.jobId === job.id && entry.sessionId && entry.ts <= lastMs && (!latest || entry.ts > latest.ts)) latest = entry;
  }
  const best = latest && lastMs - latest.ts <= lastRunWindow(job) ? latest : null;
  if (best) {
    const merged: CronRunEntry = { ...best, ...(status ? { status } : {}), ...(error ? { error } : {}), ...delivery };
    return entries.map((entry) => (entry === best ? merged : entry));
  }
  return [...entries, {
    ts: lastMs,
    jobId: job.id,
    ...(bounded(job.name, 200) ? { jobName: bounded(job.name, 200) } : {}),
    action: 'finished',
    ...(status ? { status } : {}),
    ...(error ? { error } : {}),
    ...delivery,
  }];
}
