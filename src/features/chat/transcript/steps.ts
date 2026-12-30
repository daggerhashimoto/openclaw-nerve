/**
 * The steps of the work behind an answer, from the rows of history and from the calls of the live run.
 *
 * A row can hold several calls (they went out together), and history can hold a call before its result
 * is in. The live run names each call by the same id as history does, so a call is never shown twice.
 */

import type { ActivityLogEntry } from '@/contexts/ChatContext';
import { commandEndOf, outcomeOf, type CommandEnd } from '@/utils/callOutcome';
import { canonicalTool, filePathOf } from '@/utils/explainToolUse';
import { describeFinishedWork, type FinishedWork, type ToolCall, type WorkNames } from '@/utils/finishedWork';
import { commandText, redactSecrets, unwrapShell } from '@/utils/helpers';
import { mayFindNothing } from '@/utils/readOnlyCommand';
import { decodeHtmlEntities } from '@/lib/formatting';
import { durationInWords } from '@/lib/timeWords';
import { toolCallText } from '../operations/loadHistory';
import { toolCallOf } from '../toolCalls';
import type { ChatMsg } from '../types';
import { rowKey } from './rows';
import type { CommandDecision, StepDecision } from './run';

/** `added` is a message the operator put into the reply, `sent` one this agent wrote to another. */
export type StepKind = 'call' | 'sent' | 'thought' | 'said' | 'added' | 'stopped';

export interface WorkStep {
  key: string;
  kind: StepKind;
  /** The row it came in; none for a call only the live run knows of. */
  row?: ChatMsg;
  /** Epoch ms of its row, or of its start. */
  at: number;
  callId?: string;
  call: ToolCall | null;
  /** The call as text: the diffs and file views are read from it. */
  rawText: string;
  /** What the call does, as the tool names it. For a tooltip, and for a result without its call. */
  preview: string;
  result?: string;
  /** It came back without words, or the live run saw its end before history had it. */
  cameBack?: boolean;
  failed: boolean;
  /** The live run's own word of it. */
  live?: ActivityLogEntry;
}

const stepsByRow = new WeakMap<ChatMsg, WorkStep[]>();

/** How the command of a call ended, when its result says so. A search that found nothing did what it was for. */
function endOfCommand(call: ToolCall | null, result: string | undefined): CommandEnd {
  if (!call || canonicalTool(call.name) !== 'exec') return {};
  const end = commandEndOf(result);
  return end.exitCode === 1 && mayFindNothing(commandText(call.input ?? {})) ? {} : end;
}

function readSteps(row: ChatMsg): WorkStep[] {
  const key = rowKey(row);
  const base = { row, at: row.timestamp.getTime(), call: null, rawText: row.rawText, preview: '', failed: false };
  if (row.stopped) return [{ ...base, key, kind: 'stopped' }];
  if (row.role === 'user') return [{ ...base, key, kind: 'added' }];
  if (row.isThinking) return [{ ...base, key, kind: 'thought' }];
  if (row.role === 'assistant') return [{ ...base, key, kind: 'said' }];
  if (row.agentMessage) {
    return [{ ...base, key, kind: 'sent', callId: row.callId, call: toolCallOf(row.rawText), failed: row.agentMessage.problem?.arrived === 'no' }];
  }
  const calls = row.toolGroup ?? [{
    rawText: row.rawText,
    preview: decodeHtmlEntities(row.html.replace(/<[^>]*>/g, '').trim()),
    result: row.toolResult,
    error: row.toolError,
    callId: row.callId,
    cameBack: row.toolCameBack,
    at: base.at,
  }];
  return calls.map(({ rawText, preview, result, error, callId, cameBack, at = base.at }, i) => {
    const end = outcomeOf(result);
    // What was refused, or only asked, did not fail: it did not run
    const failed = error === true && !end;
    const call = toolCallOf(rawText, failed);
    return {
      ...base,
      at,
      key: i === 0 ? key : `${key}#${i}`,
      kind: 'call' as const,
      callId,
      call: call && { ...call, ...(end ? { end } : endOfCommand(call, result)) },
      rawText,
      preview: preview || rawText.slice(0, 80).replace(/\s+/g, ' '),
      result,
      ...(cameBack ? { cameBack } : {}),
      failed,
    };
  });
}

/** Steps that are like another one but for a word more, once for each: the same step gives the same object. */
function variantOf(change: (step: WorkStep) => WorkStep): (step: WorkStep) => WorkStep {
  const known = new WeakMap<WorkStep, WorkStep>();
  return (step) => {
    const variant = known.get(step) ?? change(step);
    known.set(step, variant);
    return variant;
  };
}
const asCameBack = variantOf((step) => ({ ...step, cameBack: true }));
const asEnding = (end: NonNullable<ToolCall['end']>) => variantOf((step) => ({ ...step, failed: false, call: step.call && { ...step.call, failed: false, end } }));
const asOpen = asEnding('open');
const asRefused = asEnding('refused');
const asAsked = asEnding('asked');

/** The steps of some rows. The same row gives the same steps, so that they are not drawn again. */
export function stepsOf(rows: readonly ChatMsg[]): WorkStep[] {
  return rows.flatMap((row) => {
    let steps = stepsByRow.get(row);
    if (!steps) {
      steps = readSteps(row);
      stepsByRow.set(row, steps);
    }
    return steps;
  });
}

const liveSteps = new WeakMap<ActivityLogEntry, WorkStep>();

function liveStep(entry: ActivityLogEntry): WorkStep {
  let step = liveSteps.get(entry);
  if (!step) {
    const failed = entry.failed === true;
    step = {
      key: `live-${entry.id}`,
      kind: 'call',
      at: entry.startedAt,
      callId: entry.id,
      call: { name: entry.toolName, input: entry.input, failed },
      rawText: toolCallText(entry.toolName, entry.input ?? {}),
      preview: entry.description,
      failed,
      live: entry,
    };
    liveSteps.set(entry, step);
  }
  return step;
}

/**
 * Whether a recorded step is the call the live run tells of. Some providers number the calls of every reply
 * from the start again, so a call that is still out cannot be one that has its result already.
 */
function isSameCall(step: WorkStep, entry: ActivityLogEntry): boolean {
  if (step.callId === undefined || step.callId !== entry.id) return false;
  return entry.phase !== 'running' || entry.unconfirmed === true || step.result === undefined;
}

/** The steps history holds, with the calls the live run is ahead with. */
export function withLiveCalls(steps: readonly WorkStep[], log: readonly ActivityLogEntry[]): WorkStep[] {
  if (log.length === 0) return steps as WorkStep[];
  const taken = new Set<number>();
  const news: WorkStep[] = [];
  const recorded = new Map<number, ActivityLogEntry>();
  for (const entry of log) {
    // An id that comes again means the latest call that has it
    let at = steps.map((step, i) => !taken.has(i) && isSameCall(step, entry)).lastIndexOf(true);
    // Rows of a harness that keeps no ids: the same call by its words, from the newest up.
    if (at < 0) {
      const same = steps.flatMap((step, i) => (!taken.has(i) && step.kind === 'call' && step.callId === undefined && step.preview === entry.description ? [i] : []));
      at = same.at(-1) ?? -1;
    }
    if (at < 0) news.push(liveStep(entry));
    else {
      taken.add(at);
      recorded.set(at, entry);
    }
  }
  if (recorded.size === 0) return [...steps, ...news];
  return [
    ...steps.map((step, i) => {
      const entry = recorded.get(i);
      if (!entry || step.result !== undefined) return step;
      // A row can come before its result. Until that is in, the live run knows better.
      return entry.phase === 'running' ? { ...liveStep(entry), key: step.key, row: step.row } : asCameBack(step);
    }),
    ...news,
  ];
}

export const isRunning = (step: WorkStep) => step.live?.phase === 'running';

const hasNoEnd = (step: WorkStep) => step.kind === 'call' && !step.live && step.result === undefined && !step.cameBack;

/**
 * Marks the calls nothing ever came back from. An agent goes on only once it has every result, so a call
 * that something came after did come back, whatever history kept of it. Only the last calls of work that
 * ended without an answer are open: the run died, or was stopped, in the middle of them.
 */
export function withOpenEnds(steps: readonly WorkStep[], followed: boolean): readonly WorkStep[] {
  if (followed) return steps;
  const last = steps.map((step) => !hasNoEnd(step) && step.kind !== 'stopped' && step.kind !== 'added').lastIndexOf(true);
  return steps.slice(last + 1).some(hasNoEnd) ? steps.map((step, i) => (i > last && hasNoEnd(step) ? asOpen(step) : step)) : steps;
}

/** How far the clock of a step and that of a request may differ. */
const CLOCK_SLACK_MS = 3000;

/**
 * Which steps the decisions on commands belong to: to the last call of that command before its OK was asked
 * for. The same command can be asked for again after a no, so the newest request has the first choice.
 */
export function decisionsFor(steps: readonly WorkStep[], commands: readonly CommandDecision[] = []): Map<string, StepDecision> {
  const found = new Map<string, StepDecision>();
  if (commands.length === 0) return found;
  const taken = new Set<string>();
  const words = (command: string) => unwrapShell(command.trim());
  const calls = steps.filter((step) => step.kind === 'call');
  for (const { command, at, state } of [...commands].sort((a, b) => b.at - a.at)) {
    const same = calls.filter((step) => !taken.has(step.key) && words(commandText(step.call?.input ?? {})) === words(command));
    // What waits now belongs to a call that is out now, whatever the clocks say
    const step = same.filter((one) => one.at <= at + CLOCK_SLACK_MS).at(-1) ?? (state === 'waiting' ? same.at(-1) : undefined);
    if (!step) continue;
    taken.add(step.key);
    if (state !== 'over') found.set(step.key, state);
  }
  return found;
}

/** The steps as the decisions on their commands leave them: what waits only asked, and what got a no did not run. */
export function withDecisions(steps: readonly WorkStep[], decisions: ReadonlyMap<string, StepDecision>): readonly WorkStep[] {
  if (decisions.size === 0) return steps;
  return steps.map((step) => {
    const decision = decisions.get(step.key);
    return decision === undefined ? step : decision === 'waiting' ? asAsked(step) : asRefused(step);
  });
}

/**
 * What a step is called for as long as its work is on screen, by the id of its call. The key of a step is that of
 * its row, and a call has none until history holds it. Some providers number their calls from the start again.
 */
export function namesOf(steps: readonly WorkStep[]): ReadonlyMap<WorkStep, string> {
  const names = new Map<WorkStep, string>();
  const times = new Map<string, number>();
  for (const step of steps) {
    if (step.callId === undefined) {
      names.set(step, step.key);
      continue;
    }
    const time = times.get(step.callId) ?? 0;
    times.set(step.callId, time + 1);
    names.set(step, `call-${step.callId}${time > 0 ? `#${time}` : ''}`);
  }
  return names;
}

/** The agent's own housekeeping of its plan: the plan shows it, so the sentence need not. */
export function isPlanUpdate(step: WorkStep): boolean {
  return step.kind === 'call' && /^(?:progress_card|update_plan|todowrite)$/.test(canonicalTool(step.call?.name ?? ''));
}

/** What a step was about, whole: a path, a command, an address. */
export function subjectOf({ call, preview }: Pick<WorkStep, 'call' | 'preview'>): string {
  const input = call?.input ?? {};
  switch (canonicalTool(call?.name ?? '')) {
    case 'read':
    case 'write':
    case 'edit': return filePathOf(input);
    case 'exec': return redactSecrets(unwrapShell(commandText(input).trim())).split('\n').find((line) => line.trim() !== '')?.trim() ?? '';
    case 'web_fetch': return typeof input.url === 'string' ? input.url.replace(/^https?:\/\//, '').replace(/\/$/, '') : '';
    default: return /^[^:\s]+:\s+(\S[\s\S]*)$/.exec(preview)?.[1] ?? '';
  }
}

/** "Thought for 12 seconds", or "Thought" when nobody measured it. */
export function thoughtWords(ms: number | undefined): string {
  return ms && ms > 0 ? `Thought for ${durationInWords(ms)}` : 'Thought';
}

/** The work as one sentence. Never null: steps that are no calls say what they are. */
export function sentenceOf(steps: readonly WorkStep[], names: WorkNames = {}): FinishedWork {
  const calls = steps.flatMap((step) => (step.call && !isPlanUpdate(step) ? [{ ...step.call, failed: step.failed }] : step.failed ? [{ name: '', failed: true }] : []));
  const said = describeFinishedWork(calls, names);
  if (said) return said;
  const thought = steps.find((step) => step.kind === 'thought');
  const text = thought ? thoughtWords(thought.row?.thinkingDurationMs)
    : steps.some((step) => step.kind === 'stopped') ? 'Stopped before anything was done'
      : steps.some(isPlanUpdate) ? 'Updated its plan' : 'Worked on it';
  return { parts: [{ kind: 'text', text }], text, failed: 0 };
}

/** The call was refused, or nothing ever came back from it. */
export const didNotFinish = ({ call }: WorkStep) => call?.end === 'open' || call?.end === 'refused';

/** Whether the call is known to have done what it was for: it came back, nothing went wrong, and nothing goes on. */
export function hasSucceeded({ call, failed, result, cameBack, live }: WorkStep): boolean {
  const back = result !== undefined || cameBack === true || live?.phase === 'completed';
  return back && !failed && call !== null && !call.end && call.exitCode === undefined && !call.stillRuns;
}

/** How a step that is over stands. A call that only asked for an OK neither did anything nor was stopped. */
export function endStateOf(step: WorkStep): 'done' | 'failed' | 'stopped' | 'nothing' {
  if (step.failed) return 'failed';
  if (step.kind === 'stopped' || didNotFinish(step)) return 'stopped';
  return step.call?.end === 'asked' ? 'nothing' : 'done';
}

/** Up to five diamonds for the line, a failed step and a stop always among them. */
export function diamondsOf(steps: readonly WorkStep[], most = 5): ReturnType<typeof endStateOf>[] {
  const places = steps.map((step, i) => ({ i, state: endStateOf(step) }));
  const chosen = [...places.filter(({ state }) => state !== 'done'), ...places.filter(({ state }) => state === 'done')].slice(0, most);
  return chosen.sort((a, b) => a.i - b.i).map(({ state }) => state);
}
