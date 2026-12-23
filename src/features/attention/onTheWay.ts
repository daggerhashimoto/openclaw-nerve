/**
 * What was decided on the Desk and has not arrived yet.
 *
 * An action on the Desk waits for Undo before its request goes out, and the request takes its time. Until it
 * is through, the server still lists what was answered, and every other view would ask for it once more: the
 * chat beside, the message box, the task's page, the board, the list of agents and the counts. They all look
 * here first. What could not be sent is not on its way, so it is not in here either.
 */

import { useSyncExternalStore } from 'react';
import type { KanbanTask, TaskStatus } from '@/features/kanban/types';

/** Where a decision takes a task. */
export interface TaskDecision {
  to: TaskStatus;
  how: 'moves' | 'starts' | 'stops';
  /** Set once the server has it: rows from this version on show it by themselves. */
  version?: number;
}

export interface OnTheWay {
  /** Ids of questions with an answer or a Skip. */
  questions: ReadonlySet<string>;
  /** Ids of commands that were allowed or denied. */
  commands: ReadonlySet<string>;
  /** Ids of proposals that were approved or rejected. */
  proposals: ReadonlySet<string>;
  tasks: ReadonlyMap<string, TaskDecision>;
}

export const NOTHING_ON_THE_WAY: OnTheWay = { questions: new Set(), commands: new Set(), proposals: new Set(), tasks: new Map() };

let current = NOTHING_ON_THE_WAY;
const listeners = new Set<() => void>();

const sameKeys = <T,>(a: ReadonlySet<T>, b: ReadonlySet<T>) => a.size === b.size && [...a].every((key) => b.has(key));
const sameTasks = (a: OnTheWay['tasks'], b: OnTheWay['tasks']) => a.size === b.size && [...a].every(([id, task]) => {
  const other = b.get(id);
  return other !== undefined && other.to === task.to && other.how === task.how && other.version === task.version;
});

/** Each part keeps its identity while nothing in it changes, so that a view hears only of what it shows. */
export function publishOnTheWay(next: OnTheWay): void {
  const merged: OnTheWay = {
    questions: sameKeys(current.questions, next.questions) ? current.questions : next.questions,
    commands: sameKeys(current.commands, next.commands) ? current.commands : next.commands,
    proposals: sameKeys(current.proposals, next.proposals) ? current.proposals : next.proposals,
    tasks: sameTasks(current.tasks, next.tasks) ? current.tasks : next.tasks,
  };
  if ((Object.keys(merged) as (keyof OnTheWay)[]).every((part) => merged[part] === current[part])) return;
  current = merged;
  for (const listener of [...listeners]) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/** One part of what is on its way. */
export function useOnTheWay<Part extends keyof OnTheWay>(part: Part): OnTheWay[Part] {
  return useSyncExternalStore(subscribe, () => current[part]);
}

/** What still asks the operator, of a list from the server. The same list when nothing in it was decided. */
export function stillOpen<T>(list: T[], decided: ReadonlySet<string>, idOf: (one: T) => string): T[] {
  return decided.size > 0 && list.some((one) => decided.has(idOf(one))) ? list.filter((one) => !decided.has(idOf(one))) : list;
}

/** A decision the row does not show yet. */
export const isAhead = (decision: TaskDecision | undefined, version: number): decision is TaskDecision =>
  decision !== undefined && (decision.version === undefined || version < decision.version);

/** The tasks as they stand once what was decided is through. */
export function tasksAsDecided(tasks: KanbanTask[], decided: OnTheWay['tasks']): KanbanTask[] {
  if (!tasks.some(({ id, version }) => isAhead(decided.get(id), version))) return tasks;
  return tasks.map((task) => {
    const decision = decided.get(task.id);
    if (!isAhead(decision, task.version)) return task;
    const run = decision.how === 'stops' && task.run ? { ...task.run, status: 'aborted' as const } : task.run;
    return { ...task, status: decision.to, ...(run ? { run } : {}) };
  });
}
