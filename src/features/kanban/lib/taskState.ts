/**
 * Where a task stands, in one place for the card, the task's page and whoever else shows one.
 * Pure: the open question and the time come in as arguments.
 */
import type { PaneState } from '@/lib/paneState';
import { daysFrom, formatClock, formatDate } from '@/lib/timeWords';
import type { KanbanTask } from '../types';
import { assigneeAgentId } from '../tone';

/**
 * waiting: nobody is on it. working: its agent runs. asks: the run waits for an answer.
 * review: it waits for the operator's OK. stopped: the last run was cut short. failed: it broke.
 * missing: the run ended, but what it answered could not be read. done: finished, or called off.
 */
export type TaskState = 'waiting' | 'working' | 'asks' | 'review' | 'stopped' | 'failed' | 'missing' | 'done';

/** A task with the move that is still on its way to the server. */
export interface ShownTask extends KanbanTask {
  /** starts: its agent was asked to start. stops: its agent was asked to stop. moves: only its place changes. */
  pending?: 'starts' | 'stops' | 'moves';
}

export function isFinished(task: Pick<KanbanTask, 'status'>): boolean {
  return task.status === 'done' || task.status === 'cancelled';
}

export function taskState(task: ShownTask, asks = false): TaskState {
  if (task.pending === 'starts') return 'working';
  if (isFinished(task)) return 'done';
  if (task.pending === 'stops') return 'stopped';
  if (task.run?.status === 'running') return asks ? 'asks' : 'working';
  if (task.status === 'review') return 'review';
  if (task.run?.resultUnavailable) return 'missing';
  if (task.run?.status === 'error') return 'failed';
  if (task.run?.status === 'aborted') return 'stopped';
  return 'waiting';
}

const LIGHT: Record<TaskState, PaneState> = {
  waiting: 'off',
  working: 'live',
  asks: 'operator',
  review: 'operator',
  stopped: 'off',
  failed: 'error',
  missing: 'error',
  done: 'off',
};

/** The color of a state, for the card's lower edge and the agent's key. */
export function lightOf(state: TaskState): PaneState {
  return LIGHT[state];
}

/** What went wrong, in words. A stop that nobody confirmed also leaves a reason. */
export function reasonOf(task: KanbanTask): string | null {
  if (isFinished(task)) return null;
  if (task.run?.status === 'running') return task.run.launchUnconfirmed
    ? 'The gateway did not confirm the start. Check the linked session before stopping or starting again.'
    : null;
  if (task.run?.resultUnavailable) return 'The agent finished, but its answer could not be read.';
  return task.run?.error?.trim() || null;
}

/** The agent behind a task: the one it is assigned to, or the one whose run it was. */
export function taskAgentId(task: Pick<KanbanTask, 'assignee' | 'run'>): string | null {
  const assigned = assigneeAgentId(task.assignee);
  if (assigned || task.assignee) return assigned;
  const key = task.run?.parentSessionKey ?? task.run?.childSessionKey;
  return key?.startsWith('agent:') ? key.split(':')[1] || null : null;
}

/** Who the server's triage signs its notes as (`TRIAGE_ACTOR` in server/lib/kanban-triage.ts). */
const TRIAGE_ACTOR = 'agent:nerve-triage';

/** An agent worked on this before, so the next start is one "again". A note triage left is no work. */
export function workedBefore(task: KanbanTask): boolean {
  return Boolean(task.run || task.resultAt || task.result || task.feedback.some((note) => note.by !== TRIAGE_ACTOR));
}

/** When it was finished: "today 09:42", "yesterday 17:20", "20 November", or "20 Nov". Empty when nobody wrote it down. */
export function doneWhen(task: Pick<KanbanTask, 'completedAt'>, now: number, short = false): string {
  if (!task.completedAt) return '';
  const days = daysFrom(task.completedAt, now);
  if (days === 0) return short ? 'today' : `today ${formatClock(task.completedAt)}`;
  if (days === -1) return short ? 'yesterday' : `yesterday ${formatClock(task.completedAt)}`;
  return formatDate(task.completedAt, now, short ? 'short' : undefined);
}

function isMidnight(at: number): boolean {
  const date = new Date(at);
  const local = date.getHours() === 0 && date.getMinutes() === 0;
  return local || (date.getUTCHours() === 0 && date.getUTCMinutes() === 0);
}

/** The day a task is due. One that names only a day runs until that day is over. */
export function dueWords(task: Pick<KanbanTask, 'dueAt'>, now: number): { text: string; past: boolean } | null {
  if (!task.dueAt) return null;
  const days = daysFrom(task.dueAt, now);
  const past = isMidnight(task.dueAt) ? days < 0 : task.dueAt < now;
  return { text: formatDate(task.dueAt, now, 'short'), past };
}

/** "waits for 1", while something it waits for is not done. */
export function waitsNote(task: KanbanTask): string {
  const open = task.unresolvedPrerequisiteCount ?? 0;
  return open > 0 && !isFinished(task) && task.run?.status !== 'running' ? `waits for ${open}` : '';
}

/** Text a card can show: the marks of Markdown go, the words stay. */
export function plainWords(markdown: string | undefined): string {
  if (!markdown) return '';
  return markdown
    .replace(/^\s*```[^\n]*$/gm, '')
    .replace(/!?\[([^[\]\n]*)\]\([^\n)]*\)/g, '$1')
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+(?:\[[ xX]\]\s+)?)/gm, '')
    .replace(/(\*\*|__|~~|`)(?=\S)(.+?)(?<=\S)\1/g, '$2')
    .replace(/\s+/g, ' ')
    .trim();
}

/** More than two lines of a card ever show. */
const OPENING = 1000;

/** What a result opens with: its words up to the first block of code. */
export function openingOf(result: string): string {
  const words = result.split(/^[ \t]*(?:```|~~~)/m).find((part) => part.trim()) ?? '';
  return words.slice(0, OPENING);
}

/** The first sentence of a result, for the one line a low card has. */
export function firstSentence(markdown: string | undefined): string {
  const text = plainWords(markdown);
  const end = /[.!?](?=\s+\p{Lu}|\s*$)/u.exec(text);
  return end ? text.slice(0, end.index + 1).replace(/\.$/, '') : text;
}
