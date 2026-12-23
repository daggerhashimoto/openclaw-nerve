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

export interface PanelSignals {
  /** Keys of the chats with a command that waits for an OK. */
  approvals: readonly string[] | null;
  tasks: readonly TaskSignal[] | null;
  /** How many crons that are on failed in their last run. */
  failingCrons: number | null;
}

const UNKNOWN: PanelSignals = { approvals: null, tasks: null, failingCrons: null };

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

/** Tasks that need the operator: a result to review, or work held by a question or a command. */
export function tasksThatNeedYou(
  { tasks, approvals }: PanelSignals,
  asking: Readonly<Record<string, boolean>>,
): number | null {
  if (!tasks) return null;
  const waits = (key: string) => Boolean(asking[key]) || Boolean(approvals?.includes(key));
  return tasks.filter((task) => task.review || (task.running && task.sessions.some(waits))).length;
}

/** The chats whose task is in Review: for each task the first of its chats that the list has. */
export function chatsInReview({ tasks }: PanelSignals, listed: (key: string) => boolean): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const task of tasks ?? []) {
    const key = task.review ? task.sessions.find(listed) : undefined;
    if (key) keys.add(key);
  }
  return keys;
}
