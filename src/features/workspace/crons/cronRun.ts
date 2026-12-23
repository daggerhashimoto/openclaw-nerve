/**
 * What one run of a cron came to, in a line and as steps.
 *
 * The words name who says it. That a run ended, and how, is the gateway's word. An outcome such as
 * "needs you" is what the agent reported, and nobody checked it. What nobody records is not said: the
 * gateway does not know whether a run began on time or who began it.
 */

import { durationInWords, formatClock, formatDuration } from '@/lib/timeWords';
import type { StepState } from '@/components/ui/Steps';
import type { StartedRun } from '../hooks/useCrons';
import { deliveryOf, type CronReceipt, type CronRunEntry } from '../cronReceipts';
import { isFailedCronStatus, isOkCronStatus } from '../cronStatus';
import type { Destination } from './cronWords';

/**
 * failed: it ended with an error. needs: the agent reported that it needs you. skipped: it did not take
 * place. lost: it ran, and its result did not arrive. quiet: the agent reported that nothing changed.
 * record: an older Nerve noted that it was started, and nothing more.
 */
export type RunKind = 'failed' | 'needs' | 'skipped' | 'lost' | 'quiet' | 'record' | 'ran';

export function runKind(run: CronReceipt): RunKind {
  if (run.manual) return 'record';
  if (isFailedCronStatus(run.status)) return 'failed';
  if (run.status.toLowerCase() === 'skipped') return 'skipped';
  const outcome = run.result?.outcome;
  if (outcome === 'needs_attention' || outcome === 'blocked') return 'needs';
  if (wasNotDelivered(run)) return 'lost';
  return outcome === 'no_change' ? 'quiet' : 'ran';
}

/** Something was to be sent and did not arrive. A result the gateway had a reason not to send is not lost. */
function wasNotDelivered(run: CronReceipt): boolean {
  if (run.deliverySuppressionReason && !run.deliveryError) return false;
  const delivery = deliveryOf(run);
  return delivery === 'Failed' || delivery === 'Not delivered';
}

/** When a run began. A record that only has the time of its end stands there. */
export function startOfRun(run: CronRunEntry): number {
  return run.runAtMs ?? run.at;
}

export function runKey(run: CronRunEntry): string {
  return `${run.runId ?? ''}:${run.at}`;
}

/** One start is not another. A run pressed here begins within this time, on the gateway's clock. */
const BEGINS_WITHIN_MS = 60_000;
const CLOCKS_APART_MS = 5_000;

/** Whether this is the run that was started in this window. */
export function wasStartedHere(run: { runId?: string; startedAt: number | undefined }, started: StartedRun | undefined): boolean {
  if (!started) return false;
  if (run.runId && started.runId) return run.runId === started.runId;
  return run.startedAt !== undefined && run.startedAt >= started.at - CLOCKS_APART_MS && run.startedAt <= started.at + BEGINS_WITHIN_MS;
}

// ─── What came out, in a line ───

/** A line of Markdown as it reads: without its marks. */
function plain(line: string): string {
  return line
    .replace(/^\s*(?:#{1,6}\s+|>\s?|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)/, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__|~~|`)(.+?)\1/g, '$2')
    .replace(/(^|\s)([*_])(\S(?:.*?\S)?)\2(?=\W|$)/g, '$1$3')
    .trim();
}

function firstLine(text: string | undefined): string {
  for (const line of (text ?? '').split(/\r?\n/)) {
    const words = plain(line);
    // A fence or a rule has no words
    if (/[\p{L}\p{N}]/u.test(words) && !/^```/.test(words)) return words;
  }
  return '';
}

/** The first sentence of a text, without its full stop. */
export function firstSentence(text: string | undefined): string {
  const line = firstLine(text);
  const end = /[.!?](?=\s+[\p{Lu}\p{N}“"'(])/u.exec(line);
  return (end ? line.slice(0, end.index + 1) : line).replace(/\.$/, '');
}

/** What an agent answers when there is nothing to send. */
const NO_REPLY = /^\s*NO_REPLY\s*$/;

/** What came out of a run, for its row. */
export function runLine(run: CronReceipt): string {
  const said = NO_REPLY.test(run.summary ?? '') ? '' : firstSentence(run.summary);
  const reported = firstSentence(run.result?.summary) || said;
  switch (runKind(run)) {
    case 'failed': return firstSentence(run.error) || 'Failed, without a reason';
    case 'skipped': return 'Skipped';
    case 'record': return 'Started by hand';
    case 'needs': return reported || 'Needs you';
    case 'quiet': return reported || 'Nothing changed';
    case 'lost': return reported ? `${reported}, not delivered` : 'Not delivered';
    case 'ran': return reported || 'Finished';
  }
}

/** The text below the steps: all that the run left, without the line its row already shows. */
export function runText(run: CronReceipt): string {
  const shown = runLine(run).replace(/, not delivered$/, '');
  const parts: string[] = [];
  const add = (text: string | undefined) => {
    const whole = (text ?? '').trim();
    if (!whole || NO_REPLY.test(whole) || parts.includes(whole)) return;
    const [head, ...rest] = whole.split(/\r?\n/);
    // The row has said the first line, all of it
    const body = plain(head).replace(/\.$/, '') === shown ? rest.join('\n').trim() : whole;
    if (body && !parts.includes(body)) parts.push(body);
  };
  if (isFailedCronStatus(run.status)) add(run.error);
  // A skipped run says why in its step
  if (run.status.toLowerCase() !== 'skipped') {
    add(run.result?.summary);
    add(run.summary);
  }
  return parts.join('\n\n');
}

// ─── What happened, step by step ───

export interface RunStep {
  state: StepState;
  words: string;
  time?: string;
}

/** What the steps have to know about the cron. */
export interface StepContext {
  agent: string;
  /** It posts a line into the agent's main chat. */
  reminder?: boolean;
  /** Without an agent: a command or a script. */
  noAgent?: boolean;
  /** Where its result goes, when that is known. */
  destination?: Destination;
  timeoutSeconds?: number;
  startedHere?: boolean;
}

const REPORTED: Record<string, string> = {
  done: 'it is done', progress: 'it made progress', no_change: 'nothing changed', needs_attention: 'it needs you', blocked: 'it cannot go on',
};

/** Why the gateway sent nothing, in its own short words. */
const NOT_SENT: Record<string, string> = {
  silent: 'There was nothing to say, so nothing was sent',
  empty: 'The result was empty, so nothing was sent',
};

const sentence = (text: string) => text.trim().replace(/\.$/, '');

function endStep(run: CronRunEntry, { agent, reminder, noAgent, timeoutSeconds }: StepContext): RunStep {
  const time = formatDuration(run.durationMs) || undefined;
  const who = noAgent ? 'It' : agent;
  if (runKind(run) === 'failed') {
    const limit = timeoutSeconds ? timeoutSeconds * 1000 : undefined;
    const ranOut = /^time[d-]*\s*-?out$/i.test(run.status) || (limit !== undefined && run.durationMs !== undefined && run.durationMs >= limit);
    const after = run.durationMs !== undefined && run.durationMs >= 1000 ? ` after ${durationInWords(run.durationMs)}` : '';
    return { state: 'failed', words: ranOut ? `Stopped${after}, its time limit` : `Stopped${after}, with an error`, time };
  }
  if (!isOkCronStatus(run.status)) return { state: 'stopped', words: `The gateway says “${run.status}”`, time };
  return { state: 'done', words: reminder ? `Posted in ${agent}'s main chat` : `${who} finished without errors`, time };
}

function deliveryStep(run: CronRunEntry, { agent, reminder, destination }: StepContext): RunStep | null {
  if (reminder) return null;
  const to = destination && 'to' in destination ? ` to ${destination.to}` : '';
  const delivery = deliveryOf(run);
  if (delivery === 'Delivered') return { state: 'done', words: `Delivered${to}`, time: formatClock(run.at) };
  if (run.deliverySuppressionReason && !run.deliveryError) {
    return { state: 'stopped', words: NOT_SENT[run.deliverySuppressionReason] ?? `Nothing was sent. The gateway says “${run.deliverySuppressionReason}”` };
  }
  // The agent sends it itself, so the gateway cannot say whether it arrived
  if (destination?.by === 'agent' && !run.deliveryError) return { state: 'stopped', words: `${agent} was asked to send it${to}` };
  if (wasNotDelivered(run)) return { state: 'failed', words: `Not delivered${to}${run.deliveryError ? `. ${sentence(run.deliveryError)}` : ''}` };
  if (runKind(run) === 'failed') return delivery === 'Not requested' ? { state: 'stopped', words: 'No result, so nothing was sent' } : null;
  if (delivery === 'Not requested') {
    return { state: 'stopped', words: run.result?.outcome === 'no_change' ? 'Nothing changed, so nothing was sent' : 'The result stayed in Nerve' };
  }
  return destination && destination.by === 'nobody' ? { state: 'stopped', words: 'The result stayed in Nerve' } : null;
}

/** What happened in a run, in order. */
export function runSteps(run: CronRunEntry, context: StepContext): RunStep[] {
  const started: RunStep = { state: 'done', words: context.startedHere ? 'You started it' : 'Started', time: formatClock(startOfRun(run)) };
  const kind = runKind(run);
  if (kind === 'record') return [started, { state: 'stopped', words: 'How it ended was not recorded' }];
  if (kind === 'skipped') {
    const why = sentence(run.error ?? run.summary ?? '');
    return [{ state: 'stopped', words: why || 'Skipped, without a reason', time: started.time }];
  }
  const steps = [started];
  if (run.triggerFired !== undefined) steps.push({ state: 'done', words: run.triggerFired ? 'Its check found something to do' : 'Its check found nothing to do' });
  steps.push(endStep(run, context));
  const outcome = run.result?.outcome;
  const delivery = deliveryStep(run, context);
  if (outcome && REPORTED[outcome]) {
    const waits = outcome === 'needs_attention' || outcome === 'blocked';
    steps.push({ state: waits ? 'needs' : 'done', words: `${context.noAgent ? 'It' : context.agent} says ${REPORTED[outcome]}` });
  }
  if (delivery) steps.push(delivery);
  if (kind !== 'failed' && kind !== 'lost' && isFailedCronStatus(run.completionStatus)) {
    steps.push({ state: 'failed', words: 'The gateway counts the run as failed' });
  }
  return steps;
}

/** What a run is called where only its lamp or its bar shows. */
export const RUN_WORDS: Record<RunKind, string> = {
  failed: 'Failed', needs: 'Needs you', skipped: 'Skipped', lost: 'Not delivered', quiet: 'No change', record: 'Started', ran: 'Finished',
};

/** The time that half of the runs stay under, from five timed runs on. */
export function usualTime(runs: readonly CronReceipt[]): number | null {
  const lengths = runs.map((run) => run.durationMs ?? 0).filter((ms) => ms > 0).sort((a, b) => a - b);
  return lengths.length < 5 ? null : lengths[Math.floor(lengths.length / 2)];
}

/** "Mon 23 Nov 10:15, 30s, failed": a run in a few words, for a bar of the chart. */
export function runInShort(run: CronRunEntry, when: string): string {
  return joinParts([when, formatDuration(run.durationMs), RUN_WORDS[runKind(run)].toLowerCase()]);
}

const joinParts = (parts: string[]) => parts.filter(Boolean).join(', ');

