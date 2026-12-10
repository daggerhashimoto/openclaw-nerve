/**
 * Hermes jobs ⇄ OpenClaw cron jobs (CronJob, CronAddParams, CronUpdateParams in
 * @openclaw/gateway-protocol 2026.12.2). Pure functions; methods/cron.ts calls Hermes.
 *
 * What translates exactly, both ways:
 * - schedule: OpenClaw `cron {expr, tz}` ⇄ Hermes `cron {expr}` plus the job's `timezone`;
 *   `every {everyMs}` in whole minutes ⇄ `interval {minutes}`; `at {at}` ⇄ `once {run_at}`
 *   (cron/jobs.py:771-862). Hermes' phrases (`every monday 9am`, `weekdays at 9am`) are stored as
 *   cron expressions and read as those.
 * - payload `agentTurn {message}` ⇄ the job's `prompt`. Every Hermes job runs an agent turn in a
 *   new session of its own (gateway/session_cron.py:141, `source: "cron"`), which is OpenClaw's
 *   `sessionTarget: "isolated"`.
 * - delivery `none` ⇄ Hermes `deliver: "local"`, which sends nothing anywhere
 *   (cron/scheduler_delivery.py:981).
 * - enabled ⇄ pause and resume.
 *
 * What has no Hermes equivalent is refused on write with a message naming the field, never
 * dropped. A Hermes job Nerve cannot show exactly (skills, a script, a delivery target, a repeat
 * count) is still listed: its prompt and schedule as they are, and the rest said in words in
 * `description`. An update sends Hermes only the fields that changed, so what Nerve does not show
 * is never written back: Hermes merges a PATCH into the stored job (cron/jobs.py:2093).
 */
import { formatModelRef } from '../mapping/models.js';
import {
  HERMES_JOB_NAME_MAX,
  HERMES_JOB_PROMPT_MAX,
  type HermesJob,
  type HermesJobCreate,
  type HermesJobPatch,
} from '../hermes/jobs.js';
import { invalidRequest, type MethodError } from '../protocol/frames.js';

export type CronSchedule =
  | { kind: 'at'; at: string }
  | { kind: 'every'; everyMs: number }
  | { kind: 'cron'; expr: string; tz?: string };

export type CronRunStatus = 'ok' | 'error' | 'skipped';
export type CronDeliveryStatus = 'delivered' | 'not-delivered' | 'unknown' | 'not-requested';

export interface CronJobState {
  nextRunAtMs?: number;
  lastRunAtMs?: number;
  lastRunStatus?: CronRunStatus;
  /** The deprecated alias Nerve reads (src/features/workspace/hooks/useCrons.ts normalizeCronJob). */
  lastStatus?: CronRunStatus;
  lastError?: string;
  consecutiveErrors?: number;
  lastDeliveryStatus?: CronDeliveryStatus;
  lastDeliveryError?: string;
}

/** OpenClaw's CronJob, as far as a Hermes job fills it. */
export interface CronJobView {
  id: string;
  agentId: string;
  name: string;
  description?: string;
  enabled: boolean;
  createdAtMs: number;
  updatedAtMs: number;
  schedule: CronSchedule;
  sessionTarget: 'isolated';
  wakeMode: 'now';
  payload: { kind: 'agentTurn'; message: string; model?: string };
  delivery: { mode: 'none' } | { mode: 'announce' };
  state: CronJobState;
}

/** OpenClaw's own default agent id: Nerve's Crons dialog targets `agent:main:main` for a new job. */
const OPENCLAW_DEFAULT_AGENT = 'main';
const MAX_DESCRIPTION = 1_000;
const MAX_TIMESTAMP_MS = 8_640_000_000_000_000;
/** The longest interval taken: ten years, in minutes. Hermes sets none; the bound is ours. */
const MAX_INTERVAL_MINUTES = 10 * 366 * 24 * 60;
const MINUTE_MS = 60_000;
/** One field of a cron expression as Hermes reads it (cron/jobs.py:813-814). */
const CRON_FIELD = /^[A-Za-z\d*\-,/]+$/;
/** An absolute timestamp with an explicit offset: one meaning wherever it is read. */
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const TIMEZONE = /^[A-Za-z0-9_+\-/]{1,64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function cut(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/** A Hermes timestamp (Python isoformat, with an offset) as epoch milliseconds. */
export function isoMs(value: unknown): number | undefined {
  if (typeof value !== 'string' || value.length > 64) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms >= 0 && ms <= MAX_TIMESTAMP_MS ? Math.floor(ms) : undefined;
}

/** A refusal that names the field, as OpenClaw words invalid params (`invalid <method> params: ...`). */
export function refuse(method: string, field: string, why: string): MethodError {
  return invalidRequest(`invalid ${method} params: ${field} ${why}`);
}

// ─── Hermes → OpenClaw ─────────────────────────────────────────────────────────

/** The job's schedule as OpenClaw shapes it; `readable` is false for a record Hermes itself could not parse. */
export function scheduleFromHermes(job: HermesJob): { schedule: CronSchedule; readable: boolean } {
  const s = job.schedule;
  if (isRecord(s)) {
    const expr = text(s.expr);
    if (s.kind === 'cron' && expr) {
      const tz = text(job.timezone);
      return { schedule: { kind: 'cron', expr: expr.trim(), ...(tz ? { tz } : {}) }, readable: true };
    }
    if (s.kind === 'interval' && typeof s.minutes === 'number' && Number.isSafeInteger(s.minutes) && s.minutes > 0) {
      return { schedule: { kind: 'every', everyMs: s.minutes * MINUTE_MS }, readable: true };
    }
    const at = s.kind === 'once' ? isoMs(s.run_at) : undefined;
    if (at !== undefined) return { schedule: { kind: 'at', at: new Date(at).toISOString() }, readable: true };
  }
  // A legacy or hand-edited record (cron/jobs.py:493 `_schedule_display_for_job` reads those too):
  // listed with Hermes' own words for it, and refused only if an edit changes it
  const display = text(job.schedule_display) ?? (typeof s === 'string' ? s : undefined) ?? '?';
  return { schedule: { kind: 'cron', expr: cut(display.trim(), 200) }, readable: false };
}

/** OpenClaw's run status for Hermes' `last_status` (cron/jobs.py:2388 `_record_run_outcome`). */
export function runStatusOf(lastStatus: unknown): CronRunStatus | undefined {
  switch (lastStatus) {
    case 'ok':
    case 'delivery_failed': // the agent's turn finished; only the delivery failed
    case 'delivery_queued':
      return 'ok';
    case 'error':
    case 'blocked_config':
      return 'error';
    case 'cancelled': // an operator stop is not a failure (cron/jobs.py:2407)
    case 'suppressed': // a gate decided not to run the agent
      return 'skipped';
    default:
      return undefined;
  }
}

function deliveryStatusOf(job: HermesJob): CronDeliveryStatus | undefined {
  if (job.last_status === 'delivery_failed' || text(job.last_delivery_error)) return 'not-delivered';
  if (!job.last_run_at) return undefined;
  return isLocal(job) ? 'not-requested' : undefined;
}

function isLocal(job: HermesJob): boolean {
  return (job.deliver ?? 'local').trim().toLowerCase() === 'local';
}

function hasPrompt(job: HermesJob): boolean {
  return Boolean(text(job.prompt));
}

/** What Nerve sees as the prompt of a job that has none (one that runs skills or a script only). */
function promptlessMessage(job: HermesJob): string {
  const skills = Array.isArray(job.skills) ? job.skills.filter((s): s is string => typeof s === 'string') : [];
  if (skills.length > 0) return cut(`(no prompt: this Hermes job runs the skills ${skills.join(', ')})`, 500);
  if (job.no_agent) return '(no prompt: this Hermes job runs a script)';
  return '(no prompt)';
}

/** The parts of a Hermes job OpenClaw's shape has no field for, said in words. */
function describeExtras(job: HermesJob, readable: boolean): string | undefined {
  const parts: string[] = [];
  if (job.state === 'completed') parts.push('finished: Hermes will not run it again');
  if (job.state === 'error') parts.push('Hermes could not work out its next run');
  if (!readable) parts.push(`a schedule this sidecar cannot read (Hermes shows "${cut(text(job.schedule_display) ?? '?', 120)}")`);
  if (job.enabled === false && text(job.paused_reason)) parts.push(`paused: ${cut(job.paused_reason!.trim(), 200)}`);
  const skills = Array.isArray(job.skills) ? job.skills.filter((s): s is string => typeof s === 'string') : [];
  if (skills.length > 0 && hasPrompt(job)) parts.push(`also loads the skills ${cut(skills.join(', '), 200)}`);
  if (job.no_agent) parts.push('runs a script instead of an agent turn');
  else if (text(job.script)) parts.push("adds a script's output to the prompt");
  if (text(job.monitor_script) || text(job.monitor_url)) parts.push('runs only when its monitor reports a change');
  if (!isLocal(job)) parts.push(`delivers its result to ${cut((job.deliver ?? '').trim(), 200)}`);
  const times = job.repeat?.times;
  if (typeof times === 'number' && times > 0 && !(isRecord(job.schedule) && job.schedule.kind === 'once' && times === 1)) {
    parts.push(`runs ${times} times (${job.repeat?.completed ?? 0} done)`);
  }
  if (job.context_from !== null && job.context_from !== undefined) parts.push('reads the latest output of other jobs');
  if (Array.isArray(job.enabled_toolsets)) parts.push(`tools limited to ${cut(job.enabled_toolsets.join(', ') || 'none', 200)}`);
  if (text(job.workdir)) parts.push('runs in a working directory of its own');
  if (text(job.reasoning_effort)) parts.push(`reasoning effort ${cut(job.reasoning_effort!, 40)}`);
  if (parts.length === 0) return undefined;
  return cut(`Hermes job: ${parts.join('; ')}.`, MAX_DESCRIPTION);
}

/** The model a job is pinned to, as Nerve shows a model (`<provider>/<model>`), or undefined. */
function modelOf(job: HermesJob): string | undefined {
  const model = text(job.model);
  if (!model) return undefined;
  const provider = text(job.provider);
  return provider ? formatModelRef({ provider: provider.trim(), model: model.trim() }) : model.trim();
}

/** A Hermes job as OpenClaw's CronJob. */
export function toCronJob(job: HermesJob, agentId: string): CronJobView {
  const { schedule, readable } = scheduleFromHermes(job);
  const createdAtMs = isoMs(job.created_at) ?? 0;
  // Hermes keeps no update time: the latest write the record proves
  const updatedAtMs = Math.max(createdAtMs, isoMs(job.paused_at) ?? 0, isoMs(job.last_run_at) ?? 0, isoMs(job.manual_run_at) ?? 0);
  const status = runStatusOf(job.last_status);
  const delivery = deliveryStatusOf(job);
  const state: CronJobState = {
    ...(isoMs(job.next_run_at) !== undefined ? { nextRunAtMs: isoMs(job.next_run_at) } : {}),
    ...(isoMs(job.last_run_at) !== undefined ? { lastRunAtMs: isoMs(job.last_run_at) } : {}),
    ...(status ? { lastRunStatus: status, lastStatus: status } : {}),
    ...(text(job.last_error) ? { lastError: cut(job.last_error!, 2_000) } : {}),
    ...(typeof job.failure_streak === 'number' && Number.isSafeInteger(job.failure_streak) && job.failure_streak >= 0 ? { consecutiveErrors: job.failure_streak } : {}),
    ...(delivery ? { lastDeliveryStatus: delivery } : {}),
    ...(text(job.last_delivery_error) ? { lastDeliveryError: cut(job.last_delivery_error!, 2_000) } : {}),
  };
  const model = modelOf(job);
  const description = describeExtras(job, readable);
  return {
    id: job.id,
    agentId,
    name: cut(text(job.name)?.trim() ?? job.id, HERMES_JOB_NAME_MAX),
    ...(description ? { description } : {}),
    enabled: job.enabled !== false,
    createdAtMs,
    updatedAtMs,
    schedule,
    sessionTarget: 'isolated',
    wakeMode: 'now',
    payload: { kind: 'agentTurn', message: hasPrompt(job) ? job.prompt! : promptlessMessage(job), ...(model ? { model } : {}) },
    delivery: isLocal(job) ? { mode: 'none' } : { mode: 'announce' },
    state,
  };
}

// ─── OpenClaw → Hermes ─────────────────────────────────────────────────────────

/** A schedule as Hermes takes it: the string for its parser, and the zone for a cron expression. */
export interface HermesScheduleWrite {
  schedule: string;
  /** Set for a cron expression: its zone, or null to follow the profile's. */
  timezone?: string | null;
  oneShot: boolean;
}

function checkKeys(method: string, field: string, value: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw refuse(method, `${field}.${cut(key, 64)}`, 'has no Hermes equivalent');
  }
}

/** Translate an OpenClaw schedule, refusing what Hermes cannot run exactly. */
export function scheduleToHermes(method: string, value: unknown): HermesScheduleWrite {
  if (!isRecord(value)) throw refuse(method, 'schedule', 'must be an object');
  switch (value.kind) {
    case 'cron': {
      checkKeys(method, 'schedule', value, ['kind', 'expr', 'tz', 'staggerMs']);
      if (typeof value.expr !== 'string') throw refuse(method, 'schedule.expr', 'is required');
      const fields = value.expr.trim().split(/\s+/);
      // Five fields only: a sixth is seconds in OpenClaw (croner) but means something else to
      // Hermes' croniter, and Hermes checks the first five with this pattern (cron/jobs.py:813-814).
      // A minute field that starts with a word would reach Hermes' phrase parser first (:801).
      if (value.expr.length > 200 || fields.length !== 5 || !fields.every((f) => CRON_FIELD.test(f)) || !/^[\d*]/.test(fields[0])) {
        throw refuse(method, 'schedule.expr', 'must be a five-field cron expression (minute hour day month weekday)');
      }
      if (value.staggerMs !== undefined && value.staggerMs !== null && value.staggerMs !== 0) {
        throw refuse(method, 'schedule.staggerMs', 'has no Hermes equivalent: Hermes runs a cron job at its exact time');
      }
      let timezone: string | null = null;
      if (value.tz !== undefined && value.tz !== null && value.tz !== '') {
        if (typeof value.tz !== 'string' || !TIMEZONE.test(value.tz)) throw refuse(method, 'schedule.tz', 'must be an IANA time zone name');
        timezone = value.tz;
      }
      return { schedule: fields.join(' '), timezone, oneShot: false };
    }
    case 'every': {
      checkKeys(method, 'schedule', value, ['kind', 'everyMs', 'anchorMs']);
      const ms = value.everyMs;
      if (typeof ms !== 'number' || !Number.isSafeInteger(ms) || ms <= 0) throw refuse(method, 'schedule.everyMs', 'must be a positive integer');
      // Hermes keeps intervals in whole minutes (cron/jobs.py:784 `_interval_schedule`)
      if (ms % MINUTE_MS !== 0 || ms / MINUTE_MS > MAX_INTERVAL_MINUTES) {
        throw refuse(method, 'schedule.everyMs', 'must be a whole number of minutes (Hermes schedules intervals in minutes), at most ten years');
      }
      if (value.anchorMs !== undefined && value.anchorMs !== null) {
        throw refuse(method, 'schedule.anchorMs', 'has no Hermes equivalent: Hermes counts an interval from the job\'s last run');
      }
      // "every Nm" is a recurring interval (cron/jobs.py:808-809)
      return { schedule: `every ${ms / MINUTE_MS}m`, oneShot: false };
    }
    case 'at': {
      checkKeys(method, 'schedule', value, ['kind', 'at']);
      const ms = typeof value.at === 'string' && ISO_WITH_ZONE.test(value.at) ? isoMs(value.at) : undefined;
      if (ms === undefined) throw refuse(method, 'schedule.at', 'must be an ISO 8601 time with a zone offset or Z');
      // An ISO timestamp is a one-shot (cron/jobs.py:819-837); with its offset it means the same instant everywhere
      return { schedule: new Date(ms).toISOString().replace(/Z$/, '+00:00'), oneShot: true };
    }
    default:
      throw refuse(method, 'schedule.kind', `${typeof value.kind === 'string' ? `"${cut(value.kind, 40)}" ` : ''}has no Hermes equivalent: Hermes schedules at, every and cron only`);
  }
}

/** The same schedule, as compared for an update: an unchanged schedule is not sent again. */
export function sameSchedule(value: unknown, current: CronSchedule): boolean {
  if (!isRecord(value) || value.kind !== current.kind) return false;
  if (current.kind === 'cron') {
    const tz = value.tz === null || value.tz === undefined || value.tz === '' ? undefined : value.tz;
    const staggerOff = value.staggerMs === undefined || value.staggerMs === null || value.staggerMs === 0;
    return typeof value.expr === 'string' && value.expr.trim().split(/\s+/).join(' ') === current.expr.split(/\s+/).join(' ')
      && tz === current.tz && staggerOff;
  }
  if (current.kind === 'every') return value.everyMs === current.everyMs && (value.anchorMs === undefined || value.anchorMs === null);
  return typeof value.at === 'string' && isoMs(value.at) === isoMs(current.at);
}

/** Fields of OpenClaw's job and payload that Hermes has nothing for, refused unless empty. */
const UNSUPPORTED_JOB_FIELDS: Record<string, string> = {
  deleteAfterRun: 'has no Hermes equivalent: Hermes keeps a finished one-shot job until its own retention sweep',
  displayName: 'has no Hermes equivalent',
  declarationKey: 'has no Hermes equivalent',
  owner: 'has no Hermes equivalent',
  ownerProfileId: 'has no Hermes equivalent',
  pacing: 'has no Hermes equivalent',
  activeHours: 'has no Hermes equivalent',
  idleOnly: 'has no Hermes equivalent',
  cyberAccessProgram: 'has no Hermes equivalent',
  trigger: 'has no Hermes equivalent',
  failureAlert: 'has no Hermes equivalent',
  state: 'cannot be set: Hermes keeps a job\'s run state itself',
};

const UNSUPPORTED_PAYLOAD_FIELDS: Record<string, string> = {
  thinking: 'cannot be set through Hermes\' jobs API',
  timeoutSeconds: 'has no Hermes equivalent',
  fallbacks: 'has no Hermes equivalent',
  toolsAllow: 'cannot be set through Hermes\' jobs API',
  toolsAllowIsDefault: 'has no Hermes equivalent',
  allowUnsafeExternalContent: 'has no Hermes equivalent',
  lightContext: 'has no Hermes equivalent',
  skipIfScratchEmpty: 'has no Hermes equivalent',
  includeReasoning: 'has no Hermes equivalent',
};

/** Whether a value says nothing: absent, null, false or empty. */
function isEmpty(value: unknown): boolean {
  return value === undefined || value === null || value === false || value === '' || (Array.isArray(value) && value.length === 0);
}

function checkTarget(method: string, params: Record<string, unknown>, agentId: string): void {
  const mainKey = `agent:${agentId}:main`;
  if (!isEmpty(params.agentId) && params.agentId !== agentId && params.agentId !== OPENCLAW_DEFAULT_AGENT) {
    throw refuse(method, 'agentId', `names another agent: this gateway runs one agent, ${agentId}`);
  }
  if (!isEmpty(params.sessionKey) && params.sessionKey !== mainKey && params.sessionKey !== `agent:${OPENCLAW_DEFAULT_AGENT}:main`) {
    throw refuse(method, 'sessionKey', 'has no Hermes equivalent: a Hermes job is not bound to a conversation');
  }
  if (!isEmpty(params.sessionTarget) && params.sessionTarget !== 'isolated') {
    throw refuse(method, 'sessionTarget', 'must be "isolated": Hermes runs every job in a new session of its own');
  }
  if (!isEmpty(params.wakeMode) && params.wakeMode !== 'now') {
    throw refuse(method, 'wakeMode', 'must be "now": Hermes has no heartbeat to wait for');
  }
}

function checkUnsupported(method: string, params: Record<string, unknown>): void {
  for (const [field, why] of Object.entries(UNSUPPORTED_JOB_FIELDS)) {
    if (!isEmpty(params[field])) throw refuse(method, field, why);
  }
}

function checkPayloadExtras(method: string, payload: Record<string, unknown>): void {
  for (const [field, why] of Object.entries(UNSUPPORTED_PAYLOAD_FIELDS)) {
    if (!isEmpty(payload[field])) throw refuse(method, `payload.${field}`, why);
  }
  checkKeys(method, 'payload', payload, ['kind', 'message', 'model', ...Object.keys(UNSUPPORTED_PAYLOAD_FIELDS)]);
}

function checkPayloadKind(method: string, payload: Record<string, unknown>): void {
  if (payload.kind === 'systemEvent') {
    throw refuse(method, 'payload.kind', '"systemEvent" has no Hermes equivalent: a Hermes job runs an agent turn in a session of its own; use an agent turn');
  }
  if (payload.kind !== 'agentTurn') throw refuse(method, 'payload.kind', 'must be "agentTurn": Hermes jobs run agent turns only');
}

function checkName(method: string, value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) throw refuse(method, 'name', 'must be a non-empty string');
  const name = value.trim();
  if (name.length > HERMES_JOB_NAME_MAX) throw refuse(method, 'name', `is longer than ${HERMES_JOB_NAME_MAX} characters, the most Hermes takes`);
  return name;
}

function checkMessage(method: string, value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) throw refuse(method, 'payload.message', 'is required');
  const message = value.trim();
  if (message.length > HERMES_JOB_PROMPT_MAX) throw refuse(method, 'payload.message', `is longer than ${HERMES_JOB_PROMPT_MAX} characters, the most Hermes takes`);
  return message;
}

/** `delivery` to Hermes' `deliver` on create: only "keep it inside" has a value the sidecar can choose. */
function deliverOnCreate(method: string, value: unknown): string {
  if (value === undefined || value === null) return 'local';
  if (!isRecord(value)) throw refuse(method, 'delivery', 'must be an object');
  if (value.mode === 'none' || value.mode === undefined) {
    for (const key of Object.keys(value)) if (key !== 'mode' && !isEmpty(value[key])) throw refuse(method, `delivery.${key}`, 'has no Hermes equivalent');
    return 'local';
  }
  throw refuse(method, 'delivery.mode', `"${cut(String(value.mode), 40)}" cannot be set from here: where a Hermes job delivers its result is set in Hermes. Keep the result inside (mode "none")`);
}

const ADD_FIELDS = ['name', 'description', 'enabled', 'schedule', 'sessionTarget', 'wakeMode', 'payload', 'delivery', 'agentId', 'sessionKey', ...Object.keys(UNSUPPORTED_JOB_FIELDS)];

/** `cron.add` params as Hermes' create body. */
export function addToHermes(params: Readonly<Record<string, unknown>>, agentId: string): HermesJobCreate {
  const method = 'cron.add';
  checkKeys(method, 'job', params, ADD_FIELDS);
  checkUnsupported(method, params);
  if (!isRecord(params.payload)) throw refuse(method, 'payload', 'is required');
  // The payload first: a main-session event says why better than its session target does
  checkPayloadKind(method, params.payload);
  checkTarget(method, params, agentId);
  if (!isEmpty(params.description)) throw refuse(method, 'description', 'has no Hermes equivalent');
  if (params.enabled !== undefined && typeof params.enabled !== 'boolean') throw refuse(method, 'enabled', 'must be a boolean');
  checkPayloadExtras(method, params.payload);
  const prompt = checkMessage(method, params.payload.message);
  if (!isEmpty(params.payload.model)) {
    throw refuse(method, 'payload.model', 'cannot be set through Hermes\' jobs API: the job runs on the profile\'s model. Choose the default model');
  }
  const schedule = scheduleToHermes(method, params.schedule);
  // Hermes requires a name; without one it is made from the prompt as Hermes' own create does
  // (cron/jobs.py:1863)
  const name = params.name === undefined || params.name === null ? cut(prompt.slice(0, 50).trim(), HERMES_JOB_NAME_MAX) : checkName(method, params.name);
  return {
    name,
    schedule: schedule.schedule,
    prompt,
    deliver: deliverOnCreate(method, params.delivery),
    ...(params.enabled === false ? { paused: true } : {}),
    ...(schedule.timezone ? { timezone: schedule.timezone } : {}),
  };
}

/** What an update does to a Hermes job: the PATCH (only changed fields), then pause or resume. */
export interface UpdatePlan {
  patch: HermesJobPatch;
  enable?: boolean;
}

const UPDATE_FIELDS = ADD_FIELDS;

/** `cron.update`'s patch against the job as it is now. Unchanged fields are left out. */
export function planUpdate(job: HermesJob, patch: unknown, agentId: string): UpdatePlan {
  const method = 'cron.update';
  if (!isRecord(patch)) throw refuse(method, 'patch', 'is required');
  checkKeys(method, 'patch', patch, UPDATE_FIELDS);
  checkUnsupported(method, patch);
  if (isRecord(patch.payload) && patch.payload.kind !== undefined) checkPayloadKind(method, patch.payload);
  checkTarget(method, patch, agentId);
  const current = toCronJob(job, agentId);
  const out: HermesJobPatch = {};
  const plan: UpdatePlan = { patch: out };

  if (patch.description !== undefined && patch.description !== null && (patch.description || undefined) !== current.description) {
    throw refuse(method, 'description', 'has no Hermes equivalent');
  }
  if (patch.name !== undefined && patch.name !== null) {
    const name = checkName(method, patch.name);
    if (name !== current.name) out.name = name;
  }
  if (patch.schedule !== undefined && patch.schedule !== null && !sameSchedule(patch.schedule, current.schedule)) {
    if (job.state === 'completed') {
      throw refuse(method, 'schedule', 'cannot change: this Hermes job has finished and Hermes will not schedule it again; create a new job');
    }
    const next = scheduleToHermes(method, patch.schedule);
    out.schedule = next.schedule;
    // A cron expression's zone is the job's; set or clear it only when it changes
    if (next.timezone !== undefined && next.timezone !== (text(job.timezone) ?? null)) out.timezone = next.timezone;
  }
  if (patch.payload !== undefined && patch.payload !== null) {
    if (!isRecord(patch.payload)) throw refuse(method, 'payload', 'must be an object');
    const payload = patch.payload;
    if (payload.kind !== undefined) checkPayloadKind(method, payload);
    checkPayloadExtras(method, payload);
    if (payload.message !== undefined && payload.message !== null) {
      const message = checkMessage(method, payload.message);
      if (message !== current.payload.message.trim()) {
        if (!hasPrompt(job)) throw refuse(method, 'payload.message', 'cannot change: this Hermes job has no prompt (it runs skills or a script); edit it in Hermes');
        out.prompt = message;
      }
    }
    // Hermes' jobs API cannot set a model (api_server.py:3244): the one the job has is kept, any change refused
    if (payload.model !== undefined && (payload.model || undefined) !== current.payload.model) {
      throw refuse(method, 'payload.model', 'cannot be changed through Hermes\' jobs API; change the job\'s model in Hermes');
    }
  }
  if (patch.delivery !== undefined && patch.delivery !== null) {
    if (!isRecord(patch.delivery)) throw refuse(method, 'delivery', 'must be an object');
    const delivery = patch.delivery;
    for (const key of Object.keys(delivery)) if (key !== 'mode' && !isEmpty(delivery[key])) throw refuse(method, `delivery.${key}`, 'cannot be set from here: where a Hermes job delivers its result is set in Hermes');
    if (delivery.mode === 'none') {
      if (current.delivery.mode !== 'none') out.deliver = 'local';
    } else if (delivery.mode === 'announce') {
      // Announce with no target keeps the delivery the job has (how a delivering job reads back)
      if (current.delivery.mode !== 'announce') throw refuse(method, 'delivery.mode', '"announce" cannot be set from here: where a Hermes job delivers its result is set in Hermes');
    } else if (delivery.mode !== undefined) {
      throw refuse(method, 'delivery.mode', `"${cut(String(delivery.mode), 40)}" has no Hermes equivalent`);
    }
  }
  if (patch.enabled !== undefined && patch.enabled !== null) {
    if (typeof patch.enabled !== 'boolean') throw refuse(method, 'enabled', 'must be a boolean');
    if (patch.enabled !== current.enabled) {
      // Hermes refuses to resume a finished job (cron/jobs.py:1978 `_reject_terminal_activation`)
      if (patch.enabled && job.state === 'completed') {
        throw refuse(method, 'enabled', 'cannot be turned on: this Hermes job has finished and Hermes will not run it again; create a new job');
      }
      plan.enable = patch.enabled;
    }
  }
  return plan;
}

export function planIsEmpty(plan: UpdatePlan): boolean {
  return Object.keys(plan.patch).length === 0 && plan.enable === undefined;
}
