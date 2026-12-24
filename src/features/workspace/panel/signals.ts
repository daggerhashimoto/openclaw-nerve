/**
 * What the side panel learns from work it does not read itself: which chats hold a command that
 * waits for an OK, which belong to a task in Review, and whether a tab has something to say. The
 * reader that keeps the top bar's counts true reads all of it anyway and leaves it here; a tab that
 * reads its own list leaves the newer word.
 *
 * null means that it is not known. Then a tab has no lamp and a row no note, never a guess.
 */
import { useSyncExternalStore } from 'react';
import { cronLatestState } from '@/features/attention/today/buildDay';
import type { KanbanTask } from '@/features/kanban/types';
import type { CronJob } from '../hooks/useCrons';

/** A task that is not finished, as far as its chat and its place on the board say. */
export interface TaskSignal {
  id: string;
  review: boolean;
  running: boolean;
  /** Its chats, the one that did the work first. */
  sessions: readonly string[];
}

/** What was set aside on the Desk with Later, or dismissed there. It waits nowhere until it comes back. */
export interface Aside {
  /** Ids of tasks in Review. */
  tasks: readonly string[];
  /** Ids of proposals. */
  proposals: readonly string[];
  /** Keys of the chats whose question or command was set aside. */
  sessions: readonly string[];
}

export interface PanelSignals {
  /** Keys of the chats with a command that waits for an OK. */
  approvals: readonly string[] | null;
  tasks: readonly TaskSignal[] | null;
  /** How many changes to the board agents propose. */
  proposals: number | null;
  /** How many crons that are on failed in their last run. */
  failingCrons: number | null;
  aside: Aside | null;
}

const UNKNOWN: PanelSignals = { approvals: null, tasks: null, proposals: null, failingCrons: null, aside: null };

let signals = UNKNOWN;
const listeners = new Set<() => void>();

const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

export function publishSignals(next: Partial<PanelSignals>): void {
  const changed = Object.fromEntries(
    Object.entries(next).filter(([name, value]) => !same(signals[name as keyof PanelSignals], value)),
  ) as Partial<PanelSignals>;
  if (Object.keys(changed).length === 0) return;
  signals = { ...signals, ...changed };
  for (const listener of listeners) listener();
}

/** Forget everything (tests). */
export function resetSignals(): void {
  publishSignals(UNKNOWN);
}

export function usePanelSignals(): PanelSignals {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    () => signals,
    () => signals,
  );
}

/** Crons that are on and stand failed. One that runs again has not failed yet. */
export function failingCrons(jobs: readonly CronJob[], now = Date.now()): number {
  return jobs.filter((job) => job.enabled && !job.running && cronLatestState(job, undefined, now).failing).length;
}

/** What the Desk's own list of parked items says to the counts elsewhere. */
export function asideOf(items: readonly { source: string; sourceId: string; detail: { sessionKey?: string } }[]): Aside {
  const idsOf = (source: string) => items.filter((item) => item.source === source).map(({ sourceId }) => sourceId).sort();
  return {
    tasks: idsOf('tasks'),
    proposals: idsOf('proposals'),
    sessions: items.flatMap(({ source, detail }) => ((source === 'asks' || source === 'approvals') && detail.sessionKey ? [detail.sessionKey] : [])).sort(),
  };
}

/** What the board's tasks say to the panel. Finished ones say nothing. */
export function taskSignals(tasks: readonly KanbanTask[]): TaskSignal[] {
  return tasks
    .filter(({ status, run }) => status === 'review' || (run?.status === 'running' && status !== 'done' && status !== 'cancelled'))
    .map(({ id, status, run }) => ({
      id,
      review: status === 'review',
      running: run?.status === 'running',
      sessions: [run?.childSessionKey, run?.sessionKey].filter((key): key is string => Boolean(key)),
    }));
}

/** What on the board needs the operator, by what it needs. */
export interface Needs {
  review: number;
  answer: number;
  approve: number;
  proposals: number;
}

/** What a task needs from the operator: a review, an answer, an OK for a command, or nothing. */
export function needOf(
  { review, running, sessions }: TaskSignal,
  approvals: readonly string[] | null,
  asking: Readonly<Record<string, boolean>>,
): Exclude<keyof Needs, 'proposals'> | null {
  if (review) return 'review';
  if (!running) return null;
  if (sessions.some((key) => asking[key])) return 'answer';
  return sessions.some((key) => approvals?.includes(key)) ? 'approve' : null;
}

/**
 * The one count behind the lamp of Tasks and the headline of its list. The top bar counts the same
 * things, and what waits outside the board besides. What was set aside on the Desk counts in none of
 * them. Null while the board is not known.
 */
export function needsOnBoard({ tasks, approvals, proposals, aside }: Omit<PanelSignals, 'failingCrons'>, asking: Readonly<Record<string, boolean>>): Needs | null {
  if (!tasks) return null;
  const needs: Needs = { review: 0, answer: 0, approve: 0, proposals: Math.max(0, (proposals ?? 0) - (aside?.proposals.length ?? 0)) };
  for (const task of tasks) {
    const need = needOf(task, approvals, asking);
    const parked = need === 'review' ? aside?.tasks.includes(task.id) : task.sessions.some((key) => aside?.sessions.includes(key));
    if (need && !parked) needs[need] += 1;
  }
  return needs;
}

export function needsYou(needs: Needs | null): boolean {
  return needs !== null && Object.values(needs).some((count) => count > 0);
}

/** The chats whose task is in Review: for each task the first of its chats that the list has. */
export function chatsInReview({ tasks }: Pick<PanelSignals, 'tasks'>, listed: (key: string) => boolean): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const task of tasks ?? []) {
    const key = task.review ? task.sessions.find(listed) : undefined;
    if (key) keys.add(key);
  }
  return keys;
}
