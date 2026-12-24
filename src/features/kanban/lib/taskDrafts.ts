/**
 * What was typed on a task's page and is not saved yet. It is still there after a look at another
 * task, another view or a reload of this window, and goes when it was saved or given up.
 */
import type { KanbanTask } from '../types';

export interface TaskDraft {
  /** What is asked, changed. `base` is the text it was opened from. */
  asked?: { text: string; base: string };
  /** What to change, under Your call. */
  call?: string;
}

const KEY = 'nerve-task-draft:';

const keyOf = (task: Pick<KanbanTask, 'id' | 'creationId'>) => `${KEY}${task.id}:${task.creationId ?? ''}`;

const drafts = new Map<string, TaskDraft>();

export function readTaskDraft(task: Pick<KanbanTask, 'id' | 'creationId'>): TaskDraft {
  const key = keyOf(task);
  const known = drafts.get(key);
  if (known) return known;
  let draft: TaskDraft = {};
  try {
    const stored: unknown = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (stored && typeof stored === 'object') draft = stored;
  } catch {
    /* Storage can be off, and then a draft lives as long as the page */
  }
  drafts.set(key, draft);
  return draft;
}

export function writeTaskDraft(task: Pick<KanbanTask, 'id' | 'creationId'>, change: TaskDraft): TaskDraft {
  const key = keyOf(task);
  const next: TaskDraft = { ...readTaskDraft(task), ...change };
  if (next.asked === undefined) delete next.asked;
  if (!next.call) delete next.call;
  drafts.set(key, next);
  try {
    if (Object.keys(next).length === 0) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, JSON.stringify(next));
  } catch {
    /* As above */
  }
  return next;
}

/** Forgets what is held in memory (tests). */
export function resetTaskDrafts(): void {
  drafts.clear();
}
