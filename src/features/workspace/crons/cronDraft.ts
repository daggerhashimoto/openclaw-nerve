/**
 * The cron form while it is filled in: days and a typed time instead of an expression, a number and
 * its unit instead of milliseconds, and what is wrong with it.
 *
 * `formOfDraft` turns it into the fields that cronForm.ts compares and saves. A draft that nobody
 * touched turns into exactly the fields of the job it was opened with, so it saves nothing.
 */

import { agentOfBoundChat, cronFormOf, type CronForm, type DeliveryMode, type PayloadKind } from '../cronForm';
import type { CronJob } from '../hooks/useCrons';
import { daysOfExpression, everyMsOf, expressionOfDays, intervalOf, readExpression, type IntervalUnit, type Schedule, type TimeOfDay } from '../schedule';

export type When = 'days' | 'every' | 'once' | 'expression';

export interface CronDraft {
  /** The job as it was opened, which a save is compared with. Null for a new one. */
  opened: CronJob | null;
  name: string;
  /** Empty until one is picked: then the gateway's default agent gets it. */
  agent: string;
  /** Null for a job that runs no agent. */
  payloadKind: PayloadKind | null;
  message: string;
  /** Null for a schedule the form has no fields for. */
  when: When | null;
  days: number[];
  /** As typed, for Days and Once. */
  time: string;
  /** As typed. */
  count: string;
  unit: IntervalUnit;
  /** 2026-12-02, on the reader's calendar. Empty, as `time` is, while the cron has a date that cannot be read here. */
  date: string;
  expr: string;
  tz: string;
  deliveryMode: DeliveryMode;
  channel: string;
  to: string;
  model: string;
  thinking: string;
  timeout: string;
  /** Somebody pressed save, so what is missing may be shown. */
  tried: boolean;
  /** What the gateway, or a change made elsewhere, has to say about the last save. */
  notice: string;
}

const WEEKDAYS = [1, 2, 3, 4, 5];
const pad = (n: number) => String(n).padStart(2, '0');

export function clockOf({ hour, minute }: TimeOfDay): string {
  return `${pad(hour)}:${pad(minute)}`;
}

/** The day of an instant as the reader's calendar has it. */
export function dateOf(instant: number): string {
  const date = new Date(instant);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Noon of a date: far from midnight, so a change of the clocks cannot move it to another day. */
export function noonOf(date: string): number {
  return new Date(`${date}T12:00`).getTime();
}

export function dateShifted(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number);
  return dateOf(new Date(year, month - 1, day + days, 12).getTime());
}

/** A time as people type it: 8, 8:5 while typing, 0830, 14.30, 14:30. Null when it is none. */
export function typedTime(text: string): TimeOfDay | null {
  const match = /^(\d{1,2})(?:[:.]?(\d{2}))?$/.exec(text.trim());
  if (!match) return null;
  const [hour, minute] = [Number(match[1]), Number(match[2] ?? 0)];
  return hour < 24 && minute < 60 ? { hour, minute } : null;
}

/** A quarter of an hour on or back, to the next full one. */
export function stepTime(text: string, direction: 1 | -1): string {
  const time = typedTime(text);
  if (!time) return text;
  const at = time.hour * 60 + time.minute;
  const full = Math.floor(at / 15) * 15;
  const next = direction === 1 || at === full ? full + direction * 15 : full;
  const minutes = (next + 1440) % 1440;
  return clockOf({ hour: Math.floor(minutes / 60), minute: minutes % 60 });
}

export type Starter = Partial<Pick<CronDraft, 'name' | 'message' | 'payloadKind' | 'when' | 'count' | 'unit' | 'days' | 'time'>>;

/** An empty form: weekdays at 08:00, on the agent's usual model, without a time limit of its own. */
export function newDraft(now: number, starter: Starter = {}): CronDraft {
  return {
    opened: null, name: '', agent: '', payloadKind: 'agentTurn', message: '',
    when: 'days', days: WEEKDAYS, time: '08:00', count: '30', unit: 'minute', date: dateShifted(dateOf(now), 1), expr: '', tz: '',
    deliveryMode: 'none', channel: '', to: '', model: '', thinking: '', timeout: '', tried: false, notice: '', ...starter,
  };
}

/** The form for fields that are known: a job's, or a job's with somebody's changes on top. */
export function draftOf(opened: CronJob, now: number, form: CronForm = cronFormOf(opened)): CronDraft {
  const blank = newDraft(now);
  const days = form.scheduleKind === 'cron' ? daysOfExpression(form.expr) : null;
  const every = form.scheduleKind === 'every' ? intervalOf(Number(form.everyMs)) : null;
  const [date, time = ''] = form.scheduleKind === 'at' ? form.at.split('T') : [blank.date, days ? clockOf(days.time) : blank.time];
  const when: Record<NonNullable<CronForm['scheduleKind']>, When> = { cron: days ? 'days' : 'expression', every: 'every', at: 'once' };
  return {
    ...blank,
    opened,
    name: form.name, agent: form.agent, payloadKind: form.payloadKind, message: form.message,
    when: form.scheduleKind && when[form.scheduleKind],
    days: days?.days ?? WEEKDAYS, time, date,
    count: every ? String(every.count) : blank.count, unit: every?.unit ?? blank.unit,
    expr: form.scheduleKind === 'cron' && !days ? form.expr : '', tz: form.tz,
    deliveryMode: form.deliveryMode, channel: form.channel, to: form.to,
    model: form.model, thinking: form.thinking, timeout: form.timeout,
  };
}

const KIND_OF: Record<When, NonNullable<CronForm['scheduleKind']>> = { days: 'cron', expression: 'cron', every: 'every', once: 'at' };

/** The fields that a save compares. What the shown kind of schedule does not use stays as it was opened. */
export function formOfDraft(draft: CronDraft): CronForm {
  const before = cronFormOf(draft.opened);
  const time = typedTime(draft.time);
  const form: CronForm = {
    ...before,
    name: draft.name.trim() || (draft.opened ? '' : nameFrom(draft.message)),
    agent: draft.agent, payloadKind: draft.payloadKind, message: draft.message,
    scheduleKind: draft.when && KIND_OF[draft.when],
    deliveryMode: draft.deliveryMode, channel: draft.channel, to: draft.to,
    model: draft.model, thinking: draft.thinking, timeout: draft.timeout,
  };
  if (draft.when === 'days') {
    form.expr = (time && expressionOfDays({ days: draft.days, time }, before.scheduleKind === 'cron' ? before.expr : undefined)) ?? '';
    form.tz = draft.tz;
  } else if (draft.when === 'expression') {
    form.expr = draft.expr;
    form.tz = draft.tz;
  } else if (draft.when === 'every') {
    form.everyMs = String(everyMsOf(Number(draft.count), draft.unit));
  } else if (draft.when === 'once') {
    // Neither of them: nobody touched a date that cannot be read here. Only one: not a date yet, and not the old one any more
    form.at = time && draft.date ? `${draft.date}T${clockOf(time)}` : draft.date || draft.time ? 'incomplete' : '';
  }
  return form;
}

/** The schedule as it stands in the form, for the strip and the line below it. Null while it is not one. */
export function scheduleOfDraft(draft: CronDraft): Schedule | null {
  const form = formOfDraft(draft);
  const { opened } = draft;
  const tz = form.tz.trim();
  switch (draft.when) {
    case 'days':
    case 'expression': return form.expr.trim() ? { kind: 'cron', expr: form.expr.trim(), ...(tz ? { tz } : {}) } : null;
    case 'every': {
      const everyMs = Number(form.everyMs);
      const anchorMs = opened?.scheduleKind === 'every' ? opened.anchorMs : undefined;
      return everyMs > 0 ? { kind: 'every', everyMs, ...(anchorMs === undefined ? {} : { anchorMs }) } : null;
    }
    case 'once': {
      const at = new Date(form.at);
      return Number.isNaN(at.getTime()) ? null : { kind: 'at', at: at.toISOString() };
    }
    default: return null;
  }
}

/** Whether the form still has the schedule of the job it was opened with. */
export function keepsSchedule(draft: CronDraft): boolean {
  if (!draft.opened) return false;
  const [form, before] = [formOfDraft(draft), cronFormOf(draft.opened)];
  return form.scheduleKind === before.scheduleKind && (['expr', 'tz', 'everyMs', 'at'] as const).every((field) => form[field].trim() === before[field].trim());
}

/** Words that do not end a name well. */
const LOOSE_ENDS = /^(?:a|an|the|of|for|from|to|in|on|with|and|or|at|by|that|every)$/i;

/** The name of a cron that was given none: the first five words of its task. */
export function nameFrom(message: string): string {
  const words = message.trim().split(/[.!?,\n]/)[0].trim().split(/\s+/).slice(0, 5);
  while (words.length > 1 && LOOSE_ENDS.test(words[words.length - 1])) words.pop();
  const name = words.join(' ');
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/** The agent in whose chat the cron runs, when another one is picked for it. The gateway refuses that. */
function ownerOfItsChat({ opened, agent, payloadKind }: CronDraft): string | undefined {
  if (opened?.payloadKind !== 'agentTurn' || payloadKind !== 'agentTurn') return undefined;
  const owner = agentOfBoundChat(opened);
  return agent === '' || agent === owner || agent === cronFormOf(opened).agent ? undefined : owner;
}

export interface DraftProblem {
  part: 'agent' | 'task' | 'when' | 'then';
  text: string;
}

/** A cron that already announced without saying to whom may go on doing so. */
function mayLeaveRecipient({ opened, channel }: CronDraft): boolean {
  return channel === 'last' || (opened !== null && cronFormOf(opened).deliveryMode === 'announce');
}

/** What keeps the form from being saved, the first thing first. `agent` is the name of the one that is picked. */
export function draftProblems(draft: CronDraft, agent: string, now: number, nameOf: (id: string) => string = (id) => id): DraftProblem[] {
  const problems: DraftProblem[] = [];
  const add = (part: DraftProblem['part'], text: string) => { problems.push({ part, text }); };
  const owner = ownerOfItsChat(draft);
  if (owner !== undefined) {
    add('agent', `This cron runs in a chat of ${nameOf(owner)}'s, which ${agent} cannot use. Pick ${nameOf(owner)} again, or make a new cron for ${agent}.`);
  }
  if (draft.payloadKind && !draft.message.trim()) {
    add('task', draft.payloadKind === 'systemEvent' ? 'Write what the reminder should say.' : `Write what ${agent} should do.`);
  }
  // A schedule nobody touched is not judged: its moment may have passed, or it may be one only the gateway can read
  if (draft.when && !keepsSchedule(draft)) {
    const when = scheduleProblem(draft, now);
    if (when?.blocks) add('when', when.text);
  }
  if (draft.payloadKind !== 'systemEvent' && draft.deliveryMode === 'announce') {
    const before = draft.opened && cronFormOf(draft.opened);
    const implicit = before?.deliveryMode === 'announce' && !before.channel;
    if (!draft.channel && !implicit) add('then', 'Pick a channel, or keep the result in Nerve.');
    else if (!draft.to.trim() && !mayLeaveRecipient(draft)) add('then', 'Say who gets the result.');
  }
  return problems;
}

/** What is wrong with the schedule. The gateway may take what `blocks` is false for. */
export function scheduleProblem(draft: CronDraft, now: number): { text: string; blocks: boolean } | null {
  const blocked = (text: string) => ({ text, blocks: true });
  switch (draft.when) {
    case 'expression': {
      const { problem, blocks } = readExpression(draft.expr);
      return problem === null ? null : { text: problem, blocks };
    }
    case 'every': return Number(draft.count) > 0 && everyMsOf(Number(draft.count), draft.unit) >= 1000 ? null : blocked('Say how often, for example 30 minutes.');
    case 'days':
      if (!typedTime(draft.time)) return blocked('Write the time as 08:00.');
      return draft.days.length === 0 ? blocked('Pick at least one day.') : null;
    case 'once': {
      const time = typedTime(draft.time);
      if (!time) return blocked('Write the time as 08:00.');
      if (!draft.date) return blocked('Pick a day.');
      return new Date(`${draft.date}T${clockOf(time)}`).getTime() > now ? null : blocked('That moment has passed. Pick a later one.');
    }
    default: return null;
  }
}
