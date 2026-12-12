/**
 * Fake Hermes jobs routes (gateway/platforms/api_server.py:1577-1584, handlers :3292-3394, and
 * api_server_cron_jobs.py for PATCH), with the job model in this file.
 *
 * Records and answers have the shapes of the captures in test/fixtures/hs-03-jobs-*.json: the
 * record fields and their order (cron/jobs.py:1869-1906 `create_job`), errors as
 * `{"error": "<text>"}` with Hermes' own words, 400 "Invalid job ID format" for an id that is not
 * 12 hex characters (api_server.py:3267), the list leaving disabled jobs out unless
 * `include_disabled=true` and adding `latest_execution`/`live_execution` (cron/jobs.py:1960).
 * Schedules go through a port of `parse_schedule` (cron/jobs.py:788): the same forms, displays
 * and errors. A value Hermes' store rejects inside pause, resume or run is a 500, as there
 * (api_server_cron_jobs.py:13 `job_response` maps only PATCH's ValueError to 400).
 *
 * What the fake does not do: it is no scheduler. Nothing fires by itself; a test runs a job with
 * `fakeJobs(fake).finishRun(...)`, which stamps the job's last run and leaves a `source: "cron"`
 * session titled the way Hermes titles one (cron/scheduler.py:2058-2059). Next run times of cron
 * expressions are worked out in UTC.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type http from 'node:http';
import type { FakeHermes } from './server.js';
import { sendJson } from './server.js';
import type { FakeSession } from './store.js';

export type FakeJob = Record<string, unknown> & { id: string };

export interface FakeJobsArea {
  jobs: Map<string, FakeJob>;
  /** False: every route answers 501, as a Hermes without its cron module (api_server.py:3260). */
  available: boolean;
  /** The fake's clock (tests move it). */
  now: () => Date;
  /** Put a job in as it is (a captured record, say). */
  seed(job: FakeJob): FakeJob;
  /**
   * What Hermes' ticker does when a run ends: stamp the job's last run, put back the slot a
   * run-now borrowed, and leave the run's session (`source: "cron"`, titled from the job's name).
   */
  finishRun(jobId: string, outcome?: RunOutcome): FakeSession | null;
  /** Mark the job as held by a run (its fire claim), as Hermes does while one runs (cron/jobs.py:2783). */
  claim(jobId: string, at?: Date): void;
}

export interface RunOutcome {
  status?: string;
  error?: string | null;
  deliveryError?: string | null;
  /** Epoch seconds. */
  startedAt?: number;
  endedAt?: number;
  endReason?: string;
  sessionId?: string;
  /** The session's title; default the one Hermes gives a finished run. */
  title?: string | null;
  /** Leave no session (a script-only job). */
  noSession?: boolean;
  model?: string;
}

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures');

function fixture(name: string): { request: { body: unknown }; response: { body: unknown } } {
  return JSON.parse(readFileSync(path.join(FIXTURES, name), 'utf8')) as { request: { body: unknown }; response: { body: unknown } };
}

/** The response body of a captured fixture (test/fixtures/<name>). */
export function captured<T = unknown>(name: string): T {
  return fixture(name).response.body as T;
}

/** The request body of a captured fixture. */
export function capturedRequest<T = Record<string, unknown>>(name: string): T {
  return fixture(name).request.body as T;
}

/** The job of a captured get, create, update, pause, resume or run answer. */
export function capturedJob(name: string): FakeJob {
  return captured<{ job: FakeJob }>(name).job;
}

/** The jobs of a captured list answer. */
export function capturedJobs(name: string): FakeJob[] {
  return captured<{ jobs: FakeJob[] }>(name).jobs;
}

class StoreError extends Error {}

const ONESHOT_GRACE_MS = 120_000;
const EMPTY_PAYLOAD_ERROR = 'Cron job has nothing to run: the prompt is blank and no script or skill(s) are set. Provide a prompt, a script, or at least one skill.';
const INVALID_SCHEDULE = (original: string) => `Invalid schedule '${original}'. Use:\n`
  + "  - Interval: '30m', 'every 30m', 'every 2h' (recurring)\n"
  + "  - One-shot delay: 'in 30m', 'in 2h' (fires once)\n"
  + "  - Weekly/daily: 'every monday 9am', 'weekdays at 9am' (recurring)\n"
  + "  - Cron: '0 9 * * *' (cron expression)\n"
  + "  - Timestamp: '2026-02-03T14:00:00' (one-shot at time)";
const UPDATE_ALLOWED = new Set(['name', 'schedule', 'prompt', 'deliver', 'skills', 'skill', 'repeat', 'enabled', 'timezone']);
const ID = /^[a-f0-9]{12}$/;

/** Python's `datetime.isoformat()` of an aware UTC time: microseconds when not zero. */
export function pyIso(date: Date): string {
  const iso = date.toISOString();
  return date.getUTCMilliseconds() === 0 ? iso.replace(/\.000Z$/, '+00:00') : iso.replace(/Z$/, '000+00:00');
}

// ─── parse_schedule (cron/jobs.py:675-862) ─────────────────────────────────────

const DURATION = /^(\d*)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/;
const MULTIPLIERS: Record<string, number> = { m: 1, h: 60, d: 1440 };
const WEEKDAYS: Record<string, string> = {
  sunday: '0', sun: '0', monday: '1', mon: '1', tuesday: '2', tue: '2', tues: '2', wednesday: '3', wed: '3', weds: '3',
  thursday: '4', thu: '4', thur: '4', thurs: '4', friday: '5', fri: '5', saturday: '6', sat: '6',
};
const DAYSPECS: Record<string, string> = { day: '*', daily: '*', everyday: '*', weekday: '1-5', weekdays: '1-5', weekend: '0,6', weekends: '0,6' };

function parseDuration(text: string): number {
  const s = text.trim().toLowerCase();
  const match = DURATION.exec(s);
  if (!match) throw new StoreError(`Invalid duration: '${s}'. Use format like '30m', '2h', '1d', or a bare unit like 'hour' (defaults to 1).`);
  return (match[1] ? Number(match[1]) : 1) * MULTIPLIERS[match[2][0]];
}

function parseClockTime(text: string): [number, number] | null {
  const t = text.trim().toLowerCase().replace(/ /g, '');
  if (t === 'noon' || t === 'midday') return [12, 0];
  if (t === 'midnight') return [0, 0];
  const match = /^(\d{1,2})(?::(\d{2}))?(am|pm)?$/.exec(t);
  if (!match) return null;
  let hour = Number(match[1]);
  const minute = Number(match[2] ?? 0);
  if (match[3]) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (match[3] === 'pm' ? 12 : 0);
  }
  return hour > 23 || minute > 59 ? null : [hour, minute];
}

function naturalEveryToCron(rest: string): string | null {
  const tokens = rest.toLowerCase().replace(/,/g, ' ').split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  let dow = DAYSPECS[tokens[0]];
  let idx = 1;
  if (dow === undefined) {
    const days: string[] = [];
    idx = tokens.length;
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i] === 'and') continue;
      const mapped = WEEKDAYS[tokens[i]];
      if (mapped === undefined) {
        idx = i;
        break;
      }
      if (!days.includes(mapped)) days.push(mapped);
    }
    if (days.length === 0) return null;
    dow = days.join(',');
  }
  let time = tokens.slice(idx);
  if (time[0] === 'at') time = time.slice(1);
  if (time.length === 0) return null;
  const parsed = parseClockTime(time.join(' '));
  return parsed ? `${parsed[1]} ${parsed[0]} * * ${dow}` : null;
}

interface CronSpec {
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
  domAny: boolean;
  dowAny: boolean;
}

const MONTH_NAMES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DOW_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function cronField(field: string, min: number, max: number, names: string[] = [], offset = 0): Set<number> {
  const out = new Set<number>();
  const value = (part: string): number => {
    const named = names.indexOf(part.toLowerCase());
    if (named >= 0) return named + offset;
    if (!/^\d+$/.test(part)) throw new Error(`bad value ${part}`);
    return Number(part);
  };
  for (const item of field.split(',')) {
    // One step and one range at most: `*/2/3` and `1-2-3` are refused, not read as `*/2` and `1-2`
    const slashed = item.split('/');
    if (slashed.length > 2) throw new Error(`bad step ${item}`);
    const [range, stepText] = slashed;
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!/^\d+$/.test(stepText ?? '1') || !Number.isInteger(step) || step < 1) throw new Error(`bad step ${item}`);
    let lo = min;
    let hi = max;
    if (range !== '*') {
      const parts = range.split('-');
      if (parts.length > 2 || parts.some((part) => part === '')) throw new Error(`bad range ${item}`);
      const [a, b] = parts;
      lo = value(a);
      hi = b === undefined ? (stepText === undefined ? lo : max) : value(b);
    }
    if (lo < min || hi > max || lo > hi) throw new Error(`${item} is out of range`);
    for (let n = lo; n <= hi; n += step) out.add(n);
  }
  return out;
}

function parseCron(expr: string): CronSpec {
  const [minute, hour, dom, month, dow] = expr.trim().split(/\s+/);
  const dowSet = cronField(dow, 0, 7, DOW_NAMES);
  if (dowSet.has(7)) dowSet.add(0);
  return {
    minute: cronField(minute, 0, 59),
    hour: cronField(hour, 0, 23),
    dom: cronField(dom, 1, 31),
    month: cronField(month, 1, 12, MONTH_NAMES, 1),
    dow: dowSet,
    domAny: dom === '*',
    dowAny: dow === '*',
  };
}

const DAY_MS = 86_400_000;
/** How far croniter looks for a next match before it gives up: 50 years (its `max_years_between_matches`). */
const CRON_SEARCH_DAYS = 50 * 366;

/**
 * The next minute an expression matches after `from`, in UTC; day of month OR day of week, as
 * croniter. Day by day, so a sparse expression (February 29) is found years ahead.
 */
function nextCron(expr: string, from: Date): Date | null {
  const spec = parseCron(expr);
  const start = Math.floor(from.getTime() / 60_000) * 60_000 + 60_000;
  const first = new Date(start);
  const day0 = Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), first.getUTCDate());
  const hours = [...spec.hour].sort((a, b) => a - b);
  const minutes = [...spec.minute].sort((a, b) => a - b);
  for (let d = 0; d < CRON_SEARCH_DAYS; d++) {
    const day = new Date(day0 + d * DAY_MS);
    if (!spec.month.has(day.getUTCMonth() + 1)) continue;
    const domOk = spec.dom.has(day.getUTCDate());
    const dowOk = spec.dow.has(day.getUTCDay());
    const dayOk = spec.domAny && spec.dowAny ? true : spec.domAny ? dowOk : spec.dowAny ? domOk : domOk || dowOk;
    if (!dayOk) continue;
    for (const hour of hours) {
      for (const minute of minutes) {
        const at = day.getTime() + hour * 3_600_000 + minute * 60_000;
        if (at >= start) return new Date(at);
      }
    }
  }
  return null;
}

/** A zone's offset from UTC at an instant, in minutes. */
function zoneOffsetMinutes(ms: number, zone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(ms));
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const wall = Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute'), part('second'));
  return Math.round((wall - Math.floor(ms / 1000) * 1000) / 60_000);
}

/**
 * The offset Python gives a wall time in a zone (`dt.replace(tzinfo=ZoneInfo(zone))`, fold 0): the
 * offset in force before a change when the time is repeated (the first of the two) or skipped.
 * `wall` is the wall time's fields read as UTC.
 */
function wallOffsetMinutes(wall: number, zone: string): number {
  const before = zoneOffsetMinutes(wall - DAY_MS, zone);
  const after = zoneOffsetMinutes(wall + DAY_MS, zone);
  const fits = (offset: number) => zoneOffsetMinutes(wall - offset * 60_000, zone) === offset;
  if (fits(before)) return before;
  if (fits(after)) return after;
  return before;
}

/**
 * Python's isoformat of an aware datetime: its own fields as given, six fraction digits when it has
 * any, and its offset (`2027-01-01T09:00:00.000001+09:00`).
 */
function pyIsoFields(f: { year: number; month: number; day: number; hour: number; minute: number; second: number; micros: number }, offsetMinutes: number): string {
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  const abs = Math.abs(offsetMinutes);
  return `${pad(f.year, 4)}-${pad(f.month)}-${pad(f.day)}T${pad(f.hour)}:${pad(f.minute)}:${pad(f.second)}`
    + (f.micros ? `.${pad(f.micros, 6)}` : '')
    + `${offsetMinutes < 0 ? '-' : '+'}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function daysIn(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function cronSchedule(expr: string, display: string, label: string): Record<string, unknown> {
  try {
    parseCron(expr);
  } catch (err) {
    throw new StoreError(`Invalid ${label} '${display}': ${(err as Error).message}`);
  }
  return { kind: 'cron', expr, display };
}

/**
 * `parse_schedule` (cron/jobs.py:788). `timezone` is the job's own zone: a time with no offset is
 * that zone's wall clock (:829-830), else the profile's, which is UTC in the fake.
 */
export function parseSchedule(schedule: string, now: Date, timezone?: string | null): Record<string, unknown> {
  const original = schedule.trim();
  const lower = original.toLowerCase();
  const isEvery = lower.startsWith('every ');
  const rest = isEvery ? original.slice(6).trim() : lower;
  const natural = naturalEveryToCron(rest);
  if (natural !== null) return cronSchedule(natural, original, 'schedule');
  if (isEvery) {
    const minutes = parseDuration(rest);
    return { kind: 'interval', minutes, display: `every ${minutes}m` };
  }
  const parts = original.split(/\s+/);
  if (parts.length >= 5 && parts.slice(0, 5).every((p) => /^[A-Za-z\d*\-,/]+$/.test(p))) return cronSchedule(original, original, 'cron expression');
  if (original.includes('T') || /^\d{4}-\d{2}-\d{2}/.test(original)) {
    const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?)?(Z|([+-])(\d{2}):(\d{2}))?$/.exec(original);
    if (!m) throw new StoreError(`Invalid timestamp '${original}': Invalid isoformat string: '${original}'`);
    const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const [hour, minute, second] = [Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0)];
    const micros = m[7] ? Number(m[7].padEnd(6, '0')) : 0;
    // Python's own checks, before anything is converted: Date.parse would move Feb 29 to Mar 1
    const bad = month < 1 || month > 12 ? 'month must be in 1..12'
      : day < 1 || day > daysIn(year, month) ? `day ${day} must be in range 1..${daysIn(year, month)} for month ${month} in year ${year}`
        : hour > 23 ? 'hour must be in 0..23' : minute > 59 ? 'minute must be in 0..59' : second > 59 ? 'second must be in 0..59' : null;
    if (bad) throw new StoreError(`Invalid timestamp '${original}': ${bad}`);
    const wall = Date.UTC(year, month - 1, day, hour, minute, second, Math.floor(micros / 1000));
    let offset: number;
    if (m[8] === 'Z') offset = 0;
    else if (m[8]) {
      // Python takes any two-digit minutes (`+09:60` is +10:00) but only an offset under a day
      offset = (m[9] === '-' ? -1 : 1) * (Number(m[10]) * 60 + Number(m[11]));
      if (Math.abs(offset) >= 1440) {
        const total = offset * 60;
        const days = Math.floor(total / 86_400);
        const seconds = total - days * 86_400;
        throw new StoreError(`Invalid timestamp '${original}': offset must be a timedelta strictly between -timedelta(hours=24) and timedelta(hours=24), not datetime.timedelta(days=${days}${seconds ? `, seconds=${seconds}` : ''})`);
      }
    } else if (timezone) {
      // A naive time is the wall clock of the job's zone, read with fold 0 (cron/jobs.py:829-830)
      offset = wallOffsetMinutes(wall, timezone);
    } else offset = 0;
    const run = pyIsoFields({ year, month, day, hour, minute, second, micros }, offset);
    return { kind: 'once', run_at: run, display: `once at ${new Date(wall).toISOString().slice(0, 16).replace('T', ' ')}` };
  }
  if (lower.startsWith('in ')) {
    const text = original.slice(3).trim();
    let minutes: number;
    try {
      minutes = parseDuration(text);
    } catch {
      throw new StoreError(`Invalid duration '${text}' after 'in '. Use e.g. 'in 30m', 'in 2h'.`);
    }
    return { kind: 'once', run_at: pyIso(new Date(now.getTime() + minutes * 60_000)), display: `once in ${text}` };
  }
  try {
    const minutes = parseDuration(original);
    return { kind: 'interval', minutes, display: `every ${minutes}m` };
  } catch {
    throw new StoreError(INVALID_SCHEDULE(original));
  }
}

/** compute_next_run (cron/jobs.py:1198): once at its time (within grace), intervals from the last run, cron by expression. */
function nextRun(schedule: Record<string, unknown>, now: Date, lastRunAt?: unknown): string | null {
  if (schedule.kind === 'once') {
    const at = Date.parse(String(schedule.run_at));
    return at >= now.getTime() - ONESHOT_GRACE_MS ? String(schedule.run_at) : null;
  }
  if (schedule.kind === 'interval') {
    const base = typeof lastRunAt === 'string' && Number.isFinite(Date.parse(lastRunAt)) ? Date.parse(lastRunAt) : now.getTime();
    return pyIso(new Date(base + Number(schedule.minutes) * 60_000));
  }
  if (schedule.kind === 'cron') {
    const next = nextCron(String(schedule.expr), now);
    return next ? pyIso(next) : null;
  }
  return null;
}

// ─── The routes ────────────────────────────────────────────────────────────────

function jobsError(res: http.ServerResponse, status: number, message: string): void {
  sendJson(res, status, { error: message });
}

/**
 * Zone keys the tz database has that Intl does not list (it lists CLDR's names, 418 of them on this
 * Node): the UTC and GMT links, and the current IANA names CLDR keeps under older ones.
 */
const ZONE_ALIASES = [
  'UTC', 'UCT', 'GMT', 'GMT0', 'GMT+0', 'GMT-0', 'Greenwich', 'Universal', 'Zulu',
  'Etc/UTC', 'Etc/UCT', 'Etc/GMT', 'Etc/GMT0', 'Etc/GMT+0', 'Etc/GMT-0', 'Etc/Greenwich', 'Etc/Universal', 'Etc/Zulu',
  ...Array.from({ length: 12 }, (_, i) => `Etc/GMT+${i + 1}`), ...Array.from({ length: 14 }, (_, i) => `Etc/GMT-${i + 1}`),
  'Asia/Kolkata', 'Europe/Kyiv', 'Asia/Kathmandu', 'Asia/Ho_Chi_Minh', 'Asia/Yangon', 'Atlantic/Faroe', 'America/Nuuk', 'Pacific/Kanton',
];

/**
 * Hermes takes a key its zone database has and keeps it as given (cron/jobs_time.py:56,
 * `ZoneInfo(name).key`): `Etc/UTC` stays `Etc/UTC`. Zone keys are file names, so on Hermes' host
 * their spelling is exact: `Etc/utc` is refused. Intl resolves names in any case, so the fake checks
 * the exact spelling against Intl's list and the aliases above.
 */
const ZONE_KEYS = new Set([...Intl.supportedValuesOf('timeZone'), ...ZONE_ALIASES]);

function zoneResolves(name: string): boolean {
  return ZONE_KEYS.has(name);
}

function checkTimezone(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw new StoreError(`timezone must be an IANA name such as 'Asia/Hong_Kong', not ${typeof value}.`);
  const name = value.trim();
  if (!name) return null;
  if (!zoneResolves(name)) {
    throw new StoreError(`Unknown timezone '${name}'. Use an IANA key from \`zoneinfo.available_timezones()\`, e.g. 'Asia/Hong_Kong'.`);
  }
  return name;
}

/** Python's truth of a JSON value. */
function pyTruthy(value: unknown): boolean {
  if (value === undefined || value === null || value === false || value === 0 || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
}

function isTerminal(job: FakeJob): boolean {
  return job.state === 'completed' || job.state === 'error';
}

/** The fake's jobs area (one per fake). */
export function fakeJobs(fake: FakeHermes): FakeJobsArea {
  return fake.area<FakeJobsArea>('hs-03-jobs', () => {
    const area: FakeJobsArea = {
      jobs: new Map(),
      available: true,
      now: () => new Date(),
      seed(job) {
        area.jobs.set(job.id, job);
        return job;
      },
      finishRun(jobId, outcome = {}) {
        const job = area.jobs.get(jobId);
        if (!job) return null;
        const now = area.now();
        const endedAt = outcome.endedAt ?? now.getTime() / 1000;
        const startedAt = outcome.startedAt ?? endedAt - 3;
        const status = outcome.status ?? 'ok';
        const restore = job.manual_run_restore_at;
        const manual = job.manual_run_at !== undefined && job.manual_run_at === job.next_run_at;
        // _record_run_outcome (cron/jobs.py:2388): stamped about a second after the session ends
        job.last_run_at = pyIso(new Date(endedAt * 1000 + 1_000));
        job.last_run_silent = false;
        delete job.manual_run_at;
        delete job.manual_run_restore_at;
        delete job.manual_run_prompt;
        job.last_status = status;
        const ok = status === 'ok' || status === 'delivery_failed';
        job.last_error = ok || status === 'cancelled' ? null : (outcome.error ?? 'run failed');
        job.last_delivery_error = outcome.deliveryError ?? null;
        // An operator stop is not a failure: the streak stays (cron/jobs.py:2407-2418)
        if (status !== 'cancelled') job.failure_streak = ok ? 0 : Number(job.failure_streak ?? 0) + 1;
        job.fire_claim = null;
        const schedule = job.schedule as Record<string, unknown>;
        const repeat = { completed: 0, ...(job.repeat && typeof job.repeat === 'object' ? job.repeat as Record<string, unknown> : {}) } as { times?: unknown; completed: number };
        if (manual) {
          // An extra fire (cron/extra_fire.py:81-95): the repeat budget is untouched, a slot still
          // ahead is kept, a passed one-shot slot fires at once, a passed recurring one is dropped
          const slot = typeof restore === 'string' ? Date.parse(restore) : NaN;
          if (Number.isFinite(slot) && slot > now.getTime()) job.next_run_at = restore;
          else if (schedule.kind === 'once') job.next_run_at = pyIso(now);
          else job.next_run_at = nextRun(schedule, now, job.last_run_at) ?? restore ?? null;
        } else {
          // _advance_after_run (cron/jobs.py:2433): count the run, retire the job at its limit
          repeat.completed = Number(repeat.completed ?? 0) + 1;
          job.repeat = repeat;
          const times = typeof repeat.times === 'number' && repeat.times > 0 ? repeat.times : null;
          if ((times !== null && repeat.completed >= times) || schedule.kind === 'once') {
            Object.assign(job, { enabled: false, state: 'completed', next_run_at: null });
          } else job.next_run_at = nextRun(schedule, now, job.last_run_at);
        }
        if (outcome.noSession) return null;
        const name = String(job.name ?? '') || String(job.prompt ?? '') || job.id;
        const base = Array.from(name.split(/\s+/).filter(Boolean).join(' ')).slice(0, 60).join('').trim() || `cron ${job.id}`;
        const stamp = new Date(endedAt * 1000).toUTCString().replace(/^\w+, (\d{2}) (\w{3}) \d{4} (\d{2}:\d{2}):\d{2} GMT$/, '$2 $1 $3');
        const session = fake.store.createSession({
          id: outcome.sessionId ?? `local-${randomBytes(32).toString('hex')}`,
          source: 'cron',
          title: outcome.title === undefined ? `${base} · ${stamp}` : outcome.title,
          model: outcome.model ?? 'deepseek-v4.1-flash',
          lastActive: endedAt,
        });
        session.startedAt = startedAt;
        // The row fields of a finished cron run (fixture hs-03-jobs-sessions-source-cron.json)
        Object.assign(session.extra, {
          user_id: 'cron-owner',
          ended_at: endedAt,
          end_reason: outcome.endReason ?? (ok ? 'cron_complete' : 'cron_incomplete_no_output'),
          input_tokens: 10_440,
          output_tokens: 38,
          cache_read_tokens: 768,
          cache_write_tokens: 0,
          message_count: 2,
          has_system_prompt: true,
          has_model_config: true,
        });
        return session;
      },
      claim(jobId, at) {
        const job = area.jobs.get(jobId);
        if (job) job.fire_claim = { at: pyIso(at ?? area.now()), by: 'fake-host:0123456789abcdef' };
      },
    };
    return area;
  });
}

export function register(fake: FakeHermes): void {
  const area = () => fakeJobs(fake);

  /** api_server.py:3249 `_cron_request_guard`: cron available, then the id's form. */
  const guard = (res: http.ServerResponse, id?: string): boolean => {
    if (!area().available) {
      jobsError(res, 501, 'Cron module not available');
      return false;
    }
    if (id !== undefined && !ID.test(id)) {
      jobsError(res, 400, 'Invalid job ID format');
      return false;
    }
    return true;
  };

  /** Look the job up by its exact id (get, update), or answer 404 as `job_response` does (api_server_cron_jobs.py:13). */
  const found = (res: http.ServerResponse, id: string): FakeJob | null => {
    const job = area().jobs.get(id);
    if (!job) jobsError(res, 404, 'Job not found');
    return job ?? null;
  };

  /**
   * Delete, pause, resume and run find their job as `resolve_job_ref` does (cron/jobs.py:1942): the
   * exact id, else the one job whose name is the text in any case; two such names raise
   * `AmbiguousJobReference`, which these routes answer with a 500.
   */
  const resolved = (res: http.ServerResponse, ref: string): FakeJob | null => {
    const exact = area().jobs.get(ref);
    if (exact) return exact;
    const named = [...area().jobs.values()].filter((job) => String(job.name ?? '').toLowerCase() === ref.toLowerCase());
    if (named.length > 1) {
      jobsError(res, 500, `Job name '${ref}' is ambiguous — matches ${named.length} jobs: ${named.map((j) => j.id).join(', ')}. Use the job ID instead.`);
      return null;
    }
    if (named.length === 0) jobsError(res, 404, 'Job not found');
    return named[0] ?? null;
  };

  fake.route('GET', '/api/jobs', (req, res) => {
    if (!guard(res)) return;
    const all = ['true', '1'].includes((req.query.get('include_disabled') ?? '').toLowerCase());
    // list_jobs keeps a job by Python's truth of `enabled`, absent meaning on (cron/jobs.py:1963-1964)
    const jobs = [...area().jobs.values()].filter((job) => all || !('enabled' in job) || pyTruthy(job.enabled));
    sendJson(res, 200, { jobs: jobs.map((job) => ({ ...job, latest_execution: null, live_execution: null })) });
  });

  fake.route('POST', '/api/jobs', (req, res) => {
    if (!guard(res)) return;
    if (typeof req.body === 'string') {
      jobsError(res, 400, 'Expecting property name enclosed in double quotes: line 1 column 2 (char 1)');
      return;
    }
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const schedule = typeof body.schedule === 'string' ? body.schedule.trim() : '';
    const prompt = body.prompt ?? '';
    if (!name) return jobsError(res, 400, 'Name is required');
    if (name.length > 200) return jobsError(res, 400, 'Name must be ≤ 200 characters');
    if (!schedule) return jobsError(res, 400, 'Schedule is required');
    if (typeof prompt === 'string' && prompt.length > 5000) return jobsError(res, 400, 'Prompt must be ≤ 5000 characters');
    const repeat = body.repeat;
    if (repeat !== undefined && repeat !== null && (typeof repeat !== 'number' || !Number.isInteger(repeat) || repeat < 1)) {
      return jobsError(res, 400, 'Repeat must be a positive integer');
    }
    try {
      const now = area().now();
      const paused = body.paused === true;
      const timezone = checkTimezone(body.timezone);
      const parsed = parseSchedule(schedule, now, timezone);
      const promptText = String(prompt ?? '').trim();
      const skills = Array.isArray(body.skills) ? body.skills.filter((s): s is string => typeof s === 'string') : [];
      if (!promptText && skills.length === 0) throw new StoreError(EMPTY_PAYLOAD_ERROR);
      const times = typeof repeat === 'number' ? repeat : parsed.kind === 'once' ? 1 : null;
      const next = nextRun(parsed, now);
      if (parsed.kind === 'once' && next === null) {
        throw new StoreError(`Requested one-shot time ${String(parsed.run_at)} is more than 120s in the past and cannot be scheduled.`);
      }
      const at = pyIso(now);
      const job: FakeJob = {
        id: randomBytes(6).toString('hex'),
        name,
        prompt: promptText,
        skills,
        skill: skills[0] ?? null,
        model: null,
        provider: null,
        base_url: null,
        script: null,
        no_agent: false,
        monitor_script: null,
        monitor_url: null,
        monitor_state: null,
        context_from: null,
        schedule: parsed,
        schedule_display: parsed.display,
        repeat: { times, completed: 0 },
        enabled: !paused,
        state: paused ? 'paused' : 'scheduled',
        paused_at: paused ? at : null,
        paused_reason: paused ? ((typeof body.paused_reason === 'string' && body.paused_reason.trim()) || 'Created paused; awaiting operator approval.') : null,
        created_at: at,
        next_run_at: paused ? null : next,
        last_run_at: null,
        last_status: null,
        last_error: null,
        last_delivery_error: null,
        last_delivery_unverified: null,
        last_failure: null,
        failure_streak: 0,
        // `body.get("deliver", "local")`, unchecked (api_server.py:3328): absent is local, null is
        // "origin" (create_job's default with an origin, cron/jobs.py:1837-1838), anything else kept
        deliver: !('deliver' in body) ? 'local' : body.deliver === null ? 'origin' : body.deliver,
        origin: { platform: 'api_server', chat_id: 'api', source_ip: '127.0.0.1', peer_ip: '127.0.0.1' },
        enabled_toolsets: null,
        workdir: null,
        ...(timezone ? { timezone } : {}),
      };
      area().jobs.set(job.id, job);
      sendJson(res, 200, { job });
    } catch (err) {
      if (!(err instanceof StoreError)) throw err;
      jobsError(res, 400, err.message);
    }
  });

  fake.route('GET', '/api/jobs/:id', (req, res) => {
    if (!guard(res, req.params.id)) return;
    const job = found(res, req.params.id);
    if (job) sendJson(res, 200, { job });
  });

  fake.route('PATCH', '/api/jobs/:id', (req, res) => {
    if (!guard(res, req.params.id)) return;
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return jobsError(res, 400, 'Request body must be a JSON object');
    }
    const updates = Object.fromEntries(Object.entries(req.body as Record<string, unknown>).filter(([key]) => UPDATE_ALLOWED.has(key)));
    if (Object.keys(updates).length === 0) return jobsError(res, 400, 'No valid fields to update');
    for (const key of ['name', 'prompt', 'schedule']) {
      if (key in updates && typeof updates[key] !== 'string') return jobsError(res, 400, `${key[0].toUpperCase()}${key.slice(1)} must be a string`);
    }
    if (typeof updates.name === 'string' && updates.name.length > 200) return jobsError(res, 400, 'Name must be ≤ 200 characters');
    if (typeof updates.prompt === 'string' && updates.prompt.length > 5000) return jobsError(res, 400, 'Prompt must be ≤ 5000 characters');
    const job = found(res, req.params.id);
    if (!job) return;
    try {
      // update_job (cron/jobs.py:2093): validate, then merge into the record
      const now = area().now();
      const next: FakeJob = { ...job };
      if ('timezone' in updates) {
        const zone = checkTimezone(updates.timezone);
        if (zone) next.timezone = zone;
        else delete next.timezone;
        // A zone alone moves the next run without parsing the schedule again (cron/jobs.py:2127-2133);
        // the fake's cron times are UTC, so it only recomputes
        if (typeof updates.schedule !== 'string' && next.state !== 'paused') next.next_run_at = nextRun(next.schedule as Record<string, unknown>, now);
      }
      for (const key of ['name', 'prompt', 'deliver', 'skills', 'skill', 'repeat', 'enabled'] as const) {
        if (key in updates) next[key] = updates[key];
      }
      if (typeof updates.schedule === 'string') {
        const parsed = parseSchedule(updates.schedule, now, typeof next.timezone === 'string' ? next.timezone : null);
        const oldKind = (job.schedule as Record<string, unknown>).kind;
        // _rederive_repeat_for_schedule_change (cron/jobs.py:2028)
        if (!('repeat' in updates) && oldKind !== parsed.kind) {
          const repeat = { ...(job.repeat as Record<string, unknown>) };
          if (parsed.kind === 'once' && repeat.times === null) repeat.times = 1;
          else if (parsed.kind !== 'once' && oldKind === 'once' && repeat.times === 1) repeat.times = null;
          next.repeat = repeat;
        }
        next.schedule = parsed;
        next.schedule_display = parsed.display;
        if (next.state !== 'paused') {
          next.next_run_at = nextRun(parsed, now);
          if (parsed.kind === 'once' && next.next_run_at === null) {
            throw new StoreError(`Requested one-shot time ${String(parsed.run_at)} is more than 120s in the past and cannot be scheduled.`);
          }
        }
      }
      // _reject_terminal_activation (cron/jobs.py:1978)
      if (job.state === 'completed' && (next.enabled === true || next.next_run_at !== null)) {
        throw new StoreError(`Cannot activate terminal cron job '${String(job.name)}' through update_job; use cron resume --run-now or --at.`);
      }
      area().jobs.set(job.id, next);
      sendJson(res, 200, { job: next });
    } catch (err) {
      if (!(err instanceof StoreError)) throw err;
      jobsError(res, 400, err.message);
    }
  });

  fake.route('DELETE', '/api/jobs/:id', (req, res) => {
    if (!guard(res, req.params.id)) return;
    const job = resolved(res, req.params.id);
    if (!job) return;
    area().jobs.delete(job.id);
    sendJson(res, 200, { ok: true });
  });

  fake.route('POST', '/api/jobs/:id/pause', (req, res) => {
    if (!guard(res, req.params.id)) return;
    const job = resolved(res, req.params.id);
    if (!job) return;
    // pause_job (cron/jobs.py:2148); its ValueError is a 500 on this route
    if (job.state === 'completed') {
      return jobsError(res, 500, `Cannot pause '${String(job.name)}': it has finished and has no scheduled runs left.`);
    }
    Object.assign(job, { enabled: false, state: 'paused', paused_at: pyIso(area().now()), paused_reason: null });
    sendJson(res, 200, { job });
  });

  fake.route('POST', '/api/jobs/:id/resume', (req, res) => {
    if (!guard(res, req.params.id)) return;
    const job = resolved(res, req.params.id);
    if (!job) return;
    // resume_job (cron/jobs.py:2175): a recurring job keeps a slot that passed while it was paused
    const now = area().now();
    const schedule = job.schedule as Record<string, unknown>;
    const stored = typeof job.next_run_at === 'string' ? Date.parse(job.next_run_at) : NaN;
    const next = schedule.kind !== 'once' && Number.isFinite(stored) && stored <= now.getTime() ? job.next_run_at as string : nextRun(schedule, now);
    if (schedule.kind === 'once' && next === null) {
      return jobsError(res, 500, `Cannot resume: one-shot time ${String(schedule.run_at)} is in the past (grace window: 120s) and will never fire.`);
    }
    if (job.state === 'completed') {
      return jobsError(res, 500, `Cannot activate terminal cron job '${String(job.name)}' through update_job; use cron resume --run-now or --at.`);
    }
    Object.assign(job, { enabled: true, state: 'scheduled', paused_at: null, paused_reason: null, next_run_at: next });
    sendJson(res, 200, { job });
  });

  fake.route('POST', '/api/jobs/:id/run', (req, res) => {
    if (!guard(res, req.params.id)) return;
    const job = resolved(res, req.params.id);
    if (!job) return;
    // trigger_job (cron/jobs.py:2221): a run-now is the next tick's; it also switches the job on
    if (isTerminal(job)) {
      return jobsError(res, 500, `Cannot run: job '${String(job.name)}' is ${String(job.state)} (terminal). Create a new occurrence with 'hermes cron resume ${String(job.name)} --run-now' or '--at <ISO-8601>'.`);
    }
    const body = req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {};
    const at = pyIso(area().now());
    // extra_fire.restore_target (cron/extra_fire.py:25): a second run-now keeps the first one's slot
    const queued = job.manual_run_at !== undefined && job.manual_run_at === job.next_run_at && 'manual_run_restore_at' in job;
    const restore = queued ? job.manual_run_restore_at : job.next_run_at;
    Object.assign(job, {
      enabled: true,
      state: 'scheduled',
      paused_at: null,
      paused_reason: null,
      next_run_at: at,
      manual_run_at: at,
      manual_run_restore_at: restore,
      manual_run_prompt: typeof body.prompt === 'string' && body.prompt ? body.prompt : null,
    });
    sendJson(res, 200, { job });
  });
}
