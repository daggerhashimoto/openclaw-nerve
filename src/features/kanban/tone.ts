import type { TaskPriority, TaskStatus } from './types';
import { COLUMN_LABELS } from './types';

const PRIORITY_LABEL: Record<TaskPriority, string> = {
  critical: 'Critical',
  high: 'High',
  normal: 'Normal',
  low: 'Low',
};

/** A priority as a task keeps it. Old boards say "medium", and anything unknown is normal. */
export function getTaskPriority(value: string | null | undefined): TaskPriority {
  return value && Object.hasOwn(PRIORITY_LABEL, value) ? value as TaskPriority : 'normal';
}

export function getTaskPriorityLabel(value: string | null | undefined): string {
  return PRIORITY_LABEL[getTaskPriority(value)];
}

/** The priority a card names. Normal says nothing. */
export function priorityWord(priority: string | null | undefined): string | null {
  const known = getTaskPriority(priority);
  return known === 'normal' ? null : PRIORITY_LABEL[known];
}

/** The agent id behind an `agent:<id>` assignee, or null for the operator and unassigned. */
export function assigneeAgentId(assignee: string | null | undefined): string | null {
  if (!assignee || !assignee.startsWith('agent:')) return null;
  // The server canonicalises assignees to agent:<id>; a persisted legacy value such as
  // agent:reviewer:main still means the reviewer family, so take the first segment.
  const id = assignee.slice('agent:'.length).split(':')[0];
  return id || null;
}

/** Sentence case: the first word capitalised, the rest lowercase; an all-caps word (an acronym) keeps its case. */
function sentenceCase(raw: string): string {
  return raw
    .split(' ')
    .map((word, i) => (i === 0 ? word.charAt(0).toUpperCase() + word.slice(1) : word === word.toUpperCase() && word.length > 1 ? word : word.toLowerCase()))
    .join(' ');
}

/**
 * The title a column carries on the board.
 *
 * A title the operator configured is shown exactly as typed: "Waiting for GitHub" stays
 * "Waiting for GitHub". Sentence case is for the names the board makes itself: the stock title
 * of a built-in column ("In Progress" reads "In progress", also when the config still holds the
 * stock title it shipped with) and a name made from the column key when no title is configured.
 */
export function columnTitle(status: TaskStatus, label?: string): string {
  const stock = COLUMN_LABELS[status];
  if (label && label.trim() && label !== stock) return label;
  return sentenceCase(stock ?? status.replace(/-/g, ' '));
}
