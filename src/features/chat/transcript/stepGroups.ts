/**
 * Deterministic grouping for consecutive low-signal / read-only probe steps.
 *
 * Read-only inspections (file reads, searches, git status/log, read-only inline scripts) and
 * interleaved thoughts fold into one expandable milestone once two or more probe calls sit
 * together. Active, failed, approval, state-changing, and narration steps always stand alone.
 */

import { analyzeCommand, filesLookedAt, toEnding } from '@/utils/explainCommand';
import { canonicalTool, explainToolUse, filePathOf } from '@/utils/explainToolUse';
import { describeFinishedWork, type ToolCall, type WorkNames } from '@/utils/finishedWork';
import { commandText, toolScriptCalls, unwrapShell } from '@/utils/helpers';
import { isReadOnlyCommand } from '@/utils/readOnlyCommand';
import { fileKey, fileLabel, hostLabel, readableTerm, SOME_FILES } from '@/utils/toolLabels';
import type { StepDecision } from './run';
import { hasSucceeded, isRunning, type WorkStep } from './steps';

export type StepItem =
  | { kind: 'step'; step: WorkStep }
  | { kind: 'group'; key: string; steps: WorkStep[] };

const READ_ONLY_TOOLS = new Set([
  'read', 'grep', 'glob', 'ls',
  'memory_search', 'memory_get',
  'sessions_list', 'sessions_history', 'sessions_search', 'agents_list',
  'web_search', 'web_fetch',
  'toolsearch', 'tool_search',
  'pdf', 'image', 'view_image',
]);

const LITERAL = String.raw`(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|-?\d+|true|false)`;
/** A call in a script of Codex code mode whose arguments stand there whole. */
const PLAIN_CALL = new RegExp(String.raw`\btools\.(exec_command|write_stdin)\(\s*\{\s*(?:\w+\s*:\s*${LITERAL}\s*,?\s*)*\}\s*\)`, 'g');

/** Longer scripts are not read, so nothing is known of them. */
const MOST_SCRIPT = 20_000;

/** Whether a script of Codex code mode calls nothing but commands that only look, pages and searches. */
function isReadOnlyScript(script: string): boolean {
  if (script.length > MOST_SCRIPT) return false;
  const { commands, stdin } = toolScriptCalls(script);
  const used = [...script.matchAll(/\btools\b(?:\.(\w+)\()?/g)].map((match) => match[1]);
  const plain = [...script.matchAll(PLAIN_CALL)].map((match) => match[1]);
  const count = (names: string[], name: string) => names.filter((one) => one === name).length;
  return used.length > 0
    && used.every((name) => name === 'web__run' || name === 'exec_command' || name === 'write_stdin')
    && count(used, 'exec_command') === commands.length && count(plain, 'exec_command') === commands.length && commands.every(isReadOnlyCommand)
    // Nothing typed: it only asks how a running command stands
    && count(used, 'write_stdin') === stdin.length && count(plain, 'write_stdin') === stdin.length && stdin.every((typed) => typed === '');
}

function isReadOnlyExec(input: Record<string, unknown>): boolean {
  const command = commandText(input).trim();
  if (command) return isReadOnlyCommand(unwrapShell(command));
  return typeof input.input === 'string' && isReadOnlyScript(input.input);
}

function onlyLooks(call: ToolCall): boolean {
  const rawTool = canonicalTool(call.name);
  const input = call.input && typeof call.input === 'object' ? call.input : {};
  const tool = rawTool === 'tool' && typeof input.Action === 'string' && ('TaskId' in input || /^(?:list|status|kill|send_input)$/i.test(input.Action))
    ? 'process'
    : rawTool;
  // Given a model it changes the chat's
  if (tool === 'session_status') return !input.model;
  if (READ_ONLY_TOOLS.has(tool)) return true;
  const action = (typeof input.action === 'string' ? input.action : typeof input.Action === 'string' ? input.Action : '').trim().toLowerCase();
  switch (tool) {
    case 'exec': return isReadOnlyExec(input);
    case 'process': return /^(?:poll|log|list|status)$/.test(action);
    case 'automations': return /^(?:list|get|status|runs|plan|scratch_get)$/.test(action);
    case 'gateway': return /(?:^|\.)(?:get|lookup|status)$/.test(action);
    case 'secrets': return action === 'list';
    case 'message': return action === 'read';
    case 'subagents': return action === '' || /^(?:list|status)$/.test(action);
    default: return false;
  }
}

const known = new WeakMap<ToolCall, boolean>();

/** Asked again with every word that arrives, so each call is read once. */
function isReadOnlyCall(call: ToolCall): boolean {
  const answer = known.get(call) ?? onlyLooks(call);
  known.set(call, answer);
  return answer;
}

/** Whether a step can fold into a read-only probe milestone: a thought, or a call known to have only looked and to have come back well. */
export function isProbeStep(step: WorkStep, decision?: StepDecision): boolean {
  if (isRunning(step) || step.failed || decision !== undefined) return false;
  if (step.kind === 'thought') return true;
  return step.kind === 'call' && step.call !== null && hasSucceeded(step) && isReadOnlyCall(step.call);
}

export interface GroupOptions {
  /** Minimum number of probe tool calls required to form a group (default 2). */
  minCalls?: number;
  /** Do not collapse an entire list into one single group (avoids double-clicking inside an already-collapsed turn). */
  avoidSingleGroup?: boolean;
  /** What a step is called while its work is on screen (default its key). */
  nameOf?: (step: WorkStep) => string;
  /** Whether the operator opened a step or stands on it: it then stays where it is. */
  isHeld?: (step: WorkStep) => boolean;
}

/**
 * Fold consecutive completed read-only probes (and any thoughts beside/between them) into
 * milestone groups whenever a run contains at least `minCalls` probe tool calls.
 */
export function groupSteps(
  steps: readonly WorkStep[],
  decisionOf: (step: WorkStep) => StepDecision | undefined = () => undefined,
  options: GroupOptions = {},
): StepItem[] {
  const { minCalls = 2, nameOf = (step) => step.key, isHeld = () => false } = options;
  const isProbe = (step: WorkStep) => isProbeStep(step, decisionOf(step));
  // Asked before anything is held: a press on one step must not fold the others around it
  if (options.avoidSingleGroup && steps.every(isProbe)) return steps.map((step) => ({ kind: 'step', step }));

  const items: StepItem[] = [];
  let buffer: WorkStep[] = [];

  const flush = () => {
    if (buffer.length === 0) return;
    const callCount = buffer.filter((step) => step.kind === 'call').length;
    if (callCount >= minCalls) {
      items.push({ kind: 'group', key: `group-${nameOf(buffer[0])}`, steps: buffer });
    } else {
      for (const step of buffer) items.push({ kind: 'step', step });
    }
    buffer = [];
  };

  for (const step of steps) {
    if (!isHeld(step) && isProbe(step)) {
      buffer.push(step);
    } else {
      flush();
      items.push({ kind: 'step', step });
    }
  }
  flush();
  return items;
}

type BucketKind = 'read' | 'inspect' | 'search' | 'find' | 'web_search' | 'web_page' | 'memory' | 'check' | 'other';

interface Probe {
  kind: BucketKind;
  /** What it was about, by what tells two of them apart (a path, an address), with the name each goes by. */
  about: readonly (readonly [key: string, label: string])[];
}

interface Bucket {
  kind: BucketKind;
  about: Map<string, string>;
  count: number;
}

const textOf = (value: unknown) => (typeof value === 'string' ? value : '');
const pageProbe = (pages: string[]): Probe => ({ kind: 'web_page', about: pages.map((page) => [page, hostLabel(page).replace(/^this machine$/, 'a page on this machine')] as const) });

function classifyCommand(command: string, folder: string): Probe {
  const { finished = '' } = analyzeCommand(command) ?? {};
  const files = filesLookedAt(command, folder);
  if (files.length > 0) {
    return { kind: finished.startsWith('Inspected ') ? 'inspect' : 'read', about: files.map(({ path, label }) => [path, label] as const) };
  }
  const found = /^Searched the files for (.+)$/.exec(finished)?.[1];
  if (found) return { kind: 'search', about: [[found, found]] };
  if (finished.startsWith('Searched ')) return { kind: 'search', about: [] };
  if (finished === 'Listed files' || finished === 'Looked for files') return { kind: 'find', about: [] };
  const host = /^Fetched from (.+)$/.exec(finished)?.[1];
  if (host) return { kind: 'web_page', about: [[command, host]] };
  return finished ? { kind: 'check', about: [[finished, finished]] } : { kind: 'other', about: [] };
}

function classifyProbeCall(call: ToolCall): Probe {
  const tool = canonicalTool(call.name);
  const input = call.input && typeof call.input === 'object' ? call.input : {};
  switch (tool) {
    case 'read': {
      const path = filePathOf(input);
      return { kind: 'read', about: path ? [[fileKey(path), fileLabel(path)]] : [] };
    }
    case 'grep': {
      const term = readableTerm(textOf(input.pattern));
      return { kind: 'search', about: term ? [[term, term]] : [] };
    }
    case 'glob':
    case 'ls':
      return { kind: 'find', about: [] };
    case 'web_search':
      return textOf(input.url) && input.action && input.action !== 'search' ? pageProbe([textOf(input.url)]) : { kind: 'web_search', about: [] };
    case 'web_fetch': {
      const pages = Array.isArray(input.urls) ? input.urls.map(textOf).filter(Boolean) : [];
      return pageProbe(pages.length > 0 ? pages : [textOf(input.url)].filter(Boolean));
    }
    case 'memory_search':
    case 'memory_get':
      return { kind: 'memory', about: [] };
    case 'exec': {
      const command = unwrapShell(commandText(input).trim()) || toolScriptCalls(textOf(input.input)).commands.join('\n');
      return classifyCommand(command, textOf(input.workdir) || textOf(input.cwd) || textOf(input.Cwd));
    }
    default: {
      const says = toEnding(explainToolUse(call.name, input), 'done');
      return { kind: 'check', about: [[says, says]] };
    }
  }
}

/** Files nobody can count are "some files": a pattern can stand for any number of them. */
function filesPhrase(did: string, about: ReadonlyMap<string, string>): string {
  const labels = [...about.values()];
  if (labels.includes(SOME_FILES)) return `${did} some files`;
  return labels.length > 1 ? `${did} ${labels.length} files` : `${did} ${labels[0] || 'a file'}`;
}

function phraseForBucket({ kind, about, count }: Bucket): string {
  const labels = [...about.values()];
  const [only = ''] = labels.length === 1 ? labels : [];
  switch (kind) {
    case 'read':
      return filesPhrase('read', about);
    case 'inspect':
      return filesPhrase('inspected', about);
    case 'search':
      return only ? `searched for ${only}` : count === 1 ? 'searched files' : `searched files ${count} times`;
    case 'find':
      return 'looked for files';
    case 'web_search':
      return count === 1 ? 'searched the web' : `searched the web ${count} times`;
    case 'web_page':
      return labels.length > 1 ? `opened ${labels.length} pages` : `opened ${only || 'a page'}`;
    case 'memory':
      return 'checked its memory';
    case 'check':
      return only ? only.charAt(0).toLowerCase() + only.slice(1) : `ran ${count} checks`;
    default:
      return count === 1 ? 'checked a tool' : `ran ${count} checks`;
  }
}

function joinClauses(clauses: string[]): string {
  if (clauses.length === 0) return '';
  const shown = clauses.slice(0, 2);
  const text = shown.length === 1 ? shown[0] : `${shown[0]} and ${shown[1]}`;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** One crisp English milestone headline for a folded group of read-only probes. */
export function summarizeProbeGroup(steps: readonly WorkStep[], names: WorkNames = {}): string {
  const calls = steps.flatMap((step) => (step.kind === 'call' && step.call ? [step.call] : []));
  if (calls.length === 0) return 'Investigated';

  const buckets = new Map<BucketKind, Bucket>();
  for (const [i, call] of calls.entries()) {
    const { kind, about } = classifyProbeCall(call);
    const bucket = buckets.get(kind) ?? { kind, about: new Map<string, string>(), count: 0 };
    buckets.set(kind, bucket);
    bucket.count += 1;
    // A call that names nothing may have been about anything
    for (const [key, label] of about.length > 0 ? about : [[`#${i}`, ''] as const]) bucket.about.set(key, label);
  }

  const summary = joinClauses([...buckets.values()].map(phraseForBucket));
  return summary || describeFinishedWork(calls, names)?.text || 'Checked several things';
}
