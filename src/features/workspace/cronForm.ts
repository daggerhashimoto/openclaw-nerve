/**
 * What the cron form knows of a job, and what a save sends.
 *
 * A save sends only the parts the operator changed, and the gateway merges them into the job. What the
 * form has no field for (a command, a named session, a webhook address) it tells in words and never
 * sends. How the form looks while it is filled in (days, a typed time) is up to `crons/cronDraft.ts`.
 */

import { carryModelPin, splitModelPin } from '@/lib/modelRef';
import type { CronJob } from './hooks/useCrons';
import { instantOfAt } from './schedule';

export type ScheduleKind = 'cron' | 'every' | 'at';
export type PayloadKind = 'agentTurn' | 'systemEvent';
export type DeliveryMode = 'none' | 'announce' | 'webhook';

export interface CronForm {
  name: string;
  /** The id of the agent it runs as. Empty while that is left to the gateway. */
  agent: string;
  /** Null for a schedule the form has no fields for. */
  scheduleKind: ScheduleKind | null;
  expr: string;
  tz: string;
  everyMs: string;
  /** Local time to the minute, as the date field shows it. Empty for a date that cannot be read here. */
  at: string;
  /** Null for a job that runs no agent, such as a command. */
  payloadKind: PayloadKind | null;
  message: string;
  /** Without the account it may be pinned to, which the model list does not show either. */
  model: string;
  /** Empty for the agent's usual effort. */
  thinking: string;
  /** Seconds. Empty for what the gateway allows on its own, 0 for no limit. */
  timeout: string;
  deliveryMode: DeliveryMode;
  channel: string;
  to: string;
}

const NEW_FORM: CronForm = {
  name: '', agent: '', scheduleKind: 'every', expr: '0 9 * * *', tz: '', everyMs: '3600000', at: '',
  payloadKind: 'agentTurn', message: '', model: '', thinking: '', timeout: '', deliveryMode: 'none', channel: '', to: '',
};

const SCHEDULE_FIELDS: Record<ScheduleKind, Array<keyof CronForm>> = { cron: ['expr', 'tz'], every: ['everyMs'], at: ['at'] };

/**
 * Nerve used to have the agent send the result, with a line at the end of its prompt, instead of
 * letting OpenClaw deliver it. Jobs made then still carry the line. The exact wording is matched
 * first, so a recipient may hold parentheses. A line without a readable channel and recipient, or
 * with words of somebody else after it, is just part of the prompt.
 */
function splitSendLine(message: string): { message: string; line: string; channel: string; to: string } {
  const match = message.match(/\n\nSend the result using the message tool \(channel=([^,)]+), target=(.+)\)\. Keep the message concise\. After sending, respond with only: NO_REPLY\s*$/)
    ?? message.match(/\n\n(?:After completing the task, s|S)end the result using the message tool \(channel=([^,)]+), target=([^)]+)\)\.?(?: Keep the message [^\n]*| After sending[^\n]*)?\s*$/);
  if (!match) return { message, line: '', channel: '', to: '' };
  return { message: message.slice(0, match.index), line: match[0], channel: match[1].trim(), to: match[2].trim() };
}

/** A one-time date as the gateway reads it, on this browser's clock. */
function localTimeOf(at: string | undefined): string {
  const instant = at === undefined ? null : instantOfAt(at);
  if (instant === null) return '';
  const date = new Date(instant);
  const pad = (n: number) => n.toString().padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** The agent a session key belongs to. */
export function agentOfSessionKey(sessionKey: string | null | undefined): string | undefined {
  return sessionKey?.match(/^agent:([^:]+):/)?.[1];
}

/** The agent a job runs as, as far as the job says. */
export function agentOfJob(job: Pick<CronJob, 'agentId' | 'sessionKey' | 'effectiveAgentId'>): string | undefined {
  return job.agentId ?? agentOfSessionKey(job.sessionKey) ?? job.effectiveAgentId;
}

/** The agent whose chat a job runs in, for one that is bound to a chat (`session:agent:<id>:<chat>`). The gateway lets no other agent run it. */
export function agentOfBoundChat(job: Pick<CronJob, 'sessionTarget'>): string | undefined {
  return job.sessionTarget?.startsWith('session:') ? agentOfSessionKey(job.sessionTarget.slice('session:'.length)) : undefined;
}

/** The form's fields for a job, or for a new one. */
export function cronFormOf(job: CronJob | null): CronForm {
  if (!job) return NEW_FORM;
  const sent = splitSendLine(job.message ?? '');
  const mode = job.delivery?.mode;
  return {
    name: job.displayName || (job.name ?? ''),
    agent: agentOfJob(job) ?? '',
    scheduleKind: job.scheduleKind in SCHEDULE_FIELDS ? job.scheduleKind as ScheduleKind : null,
    expr: job.schedule || NEW_FORM.expr,
    tz: job.scheduleTz ?? '',
    everyMs: job.everyMs?.toString() ?? NEW_FORM.everyMs,
    at: job.scheduleKind === 'at' ? localTimeOf(job.at) : '',
    payloadKind: job.payloadKind === 'agentTurn' || job.payloadKind === 'systemEvent' ? job.payloadKind : null,
    message: sent.message,
    model: splitModelPin(job.model).model,
    thinking: job.thinking ?? '',
    timeout: job.timeoutSeconds?.toString() ?? '',
    deliveryMode: sent.line ? 'announce' : mode === 'announce' || mode === 'webhook' ? mode : 'none',
    channel: sent.channel || (job.delivery?.channel ?? ''),
    to: sent.to || (mode === 'webhook' ? '' : job.delivery?.to ?? ''),
  };
}

function sameField(a: CronForm, b: CronForm, field: keyof CronForm): boolean {
  return (a[field] ?? '').trim() === (b[field] ?? '').trim();
}

function scheduleOf(form: CronForm, job: CronJob | null): { schedule: Record<string, unknown> } | { error: string } {
  if (form.scheduleKind === 'cron') {
    if (!form.expr.trim()) return { error: 'Cron expression required' };
    // The gateway keeps the spread of a job's starts only while its expression stays the same.
    const staggerMs = job?.scheduleKind === 'cron' ? job.staggerMs : undefined;
    return { schedule: {
      kind: 'cron', expr: form.expr.trim(), ...(form.tz.trim() ? { tz: form.tz.trim() } : {}), ...(staggerMs === undefined ? {} : { staggerMs }),
    } };
  }
  if (form.scheduleKind === 'every') {
    const anchorMs = job?.scheduleKind === 'every' ? job.anchorMs : undefined;
    return { schedule: { kind: 'every', everyMs: Number.parseInt(form.everyMs, 10), ...(anchorMs === undefined ? {} : { anchorMs }) } };
  }
  if (!form.at.trim()) return { error: 'Date/time required' };
  const at = new Date(form.at);
  return Number.isNaN(at.getTime()) ? { error: 'Enter a valid date/time' } : { schedule: { kind: 'at', at: at.toISOString() } };
}

/**
 * What the form changes about `job`, in the shape the gateway takes; everything, for a new job. No
 * keys at all means that there is nothing to save.
 */
export function cronChanges(job: CronJob | null, form: CronForm): { changes: Record<string, unknown> } | { error: string } {
  const before = job && cronFormOf(job);
  const changed = (...fields: Array<keyof CronForm>) => !before || fields.some((field) => !sameField(form, before, field));
  const changes: Record<string, unknown> = {};

  // The gateway refuses an empty name, and the whole edit with it: a cleared field keeps the old one.
  if (form.name.trim() && changed('name')) changes[job?.displayName ? 'displayName' : 'name'] = form.name.trim();

  // The server works out the agent from the session. A cleared choice leaves it to the gateway.
  if (form.agent && changed('agent')) changes.sessionKey = `agent:${form.agent}:main`;

  if (form.payloadKind && !form.message.trim()) return { error: 'Message/prompt is required' };

  if (form.scheduleKind && changed('scheduleKind', ...SCHEDULE_FIELDS[form.scheduleKind])) {
    const built = scheduleOf(form, job);
    if ('error' in built) return built;
    changes.schedule = built.schedule;
  }

  const newKind = changed('payloadKind');
  // An event is posted as it is. It has no result to send.
  const newDelivery = form.payloadKind !== 'systemEvent'
    && (newKind || changed('deliveryMode', ...(form.deliveryMode === 'announce' ? ['channel', 'to'] as const : [])));
  if (newDelivery) {
    const { deliveryMode: mode, channel, to } = form;
    if (mode === 'announce') {
      const keepsImplicitChannel = before?.deliveryMode === 'announce' && !before.channel;
      if (!channel && !keepsImplicitChannel) return { error: 'Select a delivery channel or switch to "Keep it inside Nerve"' };
      changes.delivery = {
        mode,
        ...(channel ? { channel } : {}),
        ...(to.trim() ? { to: to.trim() } : job ? { to: null } : {}),
        // It went to the owner, wherever they are. Now it has an address.
        ...((channel || to.trim()) && job?.delivery?.target ? { target: null } : {}),
      };
    } else if (mode === 'none') {
      changes.delivery = { mode };
    }
    // A webhook the job had stays without a word: the form neither shows nor sends its address.
  }

  if (form.payloadKind === 'systemEvent') {
    if (newKind || changed('message')) changes.payload = { kind: 'systemEvent', text: form.message.trim() };
  } else if (form.payloadKind === 'agentTurn') {
    const payload: Record<string, unknown> = {};
    // The old send line stays while the delivery does. OpenClaw takes over once that changes.
    const line = splitSendLine(job?.message ?? '').line;
    if (newKind || changed('message') || (line && newDelivery)) {
      payload.message = form.message.trim() + (newDelivery ? '' : line);
    }
    if (newKind ? form.model : changed('model')) {
      const carried = carryModelPin(job?.model, form.model, job?.id ?? '');
      if ('error' in carried) return carried;
      payload.model = carried.model || null;
    }
    // Null clears a field of a job that has it.
    if (newKind ? form.thinking.trim() : changed('thinking')) payload.thinking = form.thinking.trim() || null;
    if (newKind ? form.timeout.trim() : changed('timeout')) payload.timeoutSeconds = form.timeout.trim() ? Number(form.timeout) : null;
    if (Object.keys(payload).length > 0) changes.payload = { kind: 'agentTurn', ...payload };
  }
  // Where a job runs follows from what it runs. A job that keeps its kind keeps its session.
  if (form.payloadKind && newKind) changes.sessionTarget = form.payloadKind === 'agentTurn' ? 'isolated' : 'main';

  return { changes };
}

/** The parts of a job the way the form speaks of them, with the fields that belong together. */
const PARTS: Array<[name: string, fields: Array<keyof CronForm>]> = [
  ['name', ['name']],
  ['agent', ['agent']],
  ['schedule', ['scheduleKind', 'expr', 'tz', 'everyMs', 'at']],
  ['prompt', ['payloadKind', 'message']],
  ['model', ['model']],
  ['thinking', ['thinking']],
  ['time limit', ['timeout']],
  ['delivery', ['deliveryMode', 'channel', 'to']],
];

/**
 * Somebody changed the job while it was open. Puts the operator's changes on top of the job as it is
 * now, and names the parts that both changed, each in its own way (`clashes`), and those that the job
 * no longer has, so that the operator's change to one cannot be saved (`gone`).
 */
export function rebaseCronForm(opened: CronJob, latest: CronJob, form: CronForm): { form: CronForm; clashes: string[]; gone: string[] } {
  const before = cronFormOf(opened);
  const now = cronFormOf(latest);
  const same = (a: CronForm, b: CronForm, fields: Array<keyof CronForm>) => fields.every((field) => sameField(a, b, field));
  const next: Record<keyof CronForm, string | null> = { ...now };
  const clashes: string[] = [];
  const changed = PARTS.filter(([, fields]) => !same(form, before, fields));
  for (const [name, fields] of changed) {
    for (const field of fields) next[field] = form[field];
    if (!same(now, before, fields) && !same(now, form, fields)) clashes.push(name);
  }
  // An event has no model and no result to deliver, a job without an agent no prompt and no model.
  const kind = now.payloadKind === null ? null : next.payloadKind;
  const gone = changed.map(([name]) => name).filter((name) => (['model', 'thinking', 'time limit'].includes(name) && kind !== 'agentTurn')
    || (name === 'delivery' && kind === 'systemEvent')
    || (name === 'prompt' && now.payloadKind === null)
    || (name === 'schedule' && now.scheduleKind === null));
  for (const [name, fields] of PARTS) if (gone.includes(name)) for (const field of fields) next[field] = now[field];
  return { form: next as CronForm, clashes: clashes.filter((name) => !gone.includes(name)), gone };
}
