/**
 * Since you looked, as one line: when the operator comes back after being away (the last look
 * more than 30 minutes ago) and things changed, one sentence under the heading says what
 * changed, "Since 18:40: Linus sent 4 reviews, location-watch started failing, 2 tasks done."
 * It is composed from the board, never by a model, so it is the same sentence for the same
 * board. Each clause names the items it stands for (as `source:sourceId`), so the page can jump
 * to their rows. Pure.
 */

import type { KanbanTask } from '@/features/kanban/types';
import { formatDayClock } from './briefCopy';
import { doneTimeOf, startOfWorkingDay } from './today/buildDay';
import type { AttentionItem } from './types';

/** A look this long ago counts as having been away. */
export const AWAY_MS = 30 * 60_000;
/** Clauses kept; the first ones are the most urgent. */
const MAX_CLAUSES = 5;

export interface SinceClause {
  text: string;
  /** The items it stands for, as `source:sourceId` (rows carry the same in `data-jump`). */
  ids: string[];
  /** Where its rows are: decisions, failures, or what finished. */
  lane: 'waiting' | 'failing' | 'done';
}

export interface SinceLine {
  since: number;
  /** "Since 18:40", or "Since Fri 18:40" on another day. */
  lead: string;
  clauses: SinceClause[];
}

export interface SinceInput {
  lastLook: number | null;
  now: number;
  /** When this look began: away is judged once, so the line never appears mid-look. */
  lookStart?: number;
  /** The board's lanes, parked items already out of them. */
  waiting: readonly AttentionItem[];
  failing: readonly AttentionItem[];
  done: readonly AttentionItem[];
  /** The kanban tasks: those that reached done since the last look, and today, are counted. */
  tasks: readonly KanbanTask[];
  /** An agent's name by id. */
  nameOf: (agentId: string) => string;
}

const idOf = (item: AttentionItem) => `${item.source}:${item.sourceId}`;

function plural(count: number, one: string, many: string): string {
  return count === 1 ? `a ${one}` : `${count} ${many}`;
}

/** "Linus sent 4 reviews", "Kim asked a question", "Forge asked to run 2 commands". */
function waitingClause(kind: AttentionItem['kind'], count: number, who: string | undefined): string {
  switch (kind) {
    case 'review':
      return who ? `${who} sent ${plural(count, 'review', 'reviews')}` : `${plural(count, 'review', 'reviews')} came in`;
    case 'proposal':
      return who ? `${who} proposed ${plural(count, 'task', 'tasks')}` : `${plural(count, 'proposal', 'proposals')} came in`;
    case 'ask':
      return `${who ?? 'An agent'} asked ${count === 1 ? 'a question' : `${count} questions`}`;
    case 'approval':
      return `${who ?? 'An agent'} asked to run ${count === 1 ? 'a command' : `${count} commands`}`;
    default:
      return `${count} waiting on you`;
  }
}

export function composeSinceLine(input: SinceInput): SinceLine | null {
  const { lastLook, now } = input;
  if (lastLook === null || (input.lookStart ?? now) - lastLook <= AWAY_MS) return null;
  const isNew = (item: AttentionItem) => item.updatedAt > lastLook && item.updatedAt <= now + 60_000;
  const clauses: SinceClause[] = [];

  // What waits: one clause per agent and kind, in the board's order.
  const groups = new Map<string, { kind: AttentionItem['kind']; agentId?: string; items: AttentionItem[] }>();
  for (const item of input.waiting.filter(isNew)) {
    const id = `${item.ownerId ?? ''}|${item.kind}`;
    const group = groups.get(id) ?? { kind: item.kind, agentId: item.ownerId, items: [] };
    group.items.push(item);
    groups.set(id, group);
  }
  for (const group of groups.values()) {
    const who = group.agentId ? input.nameOf(group.agentId) : undefined;
    clauses.push({ text: waitingClause(group.kind, group.items.length, who), ids: group.items.map(idOf), lane: 'waiting' });
  }

  // What started failing: by name when there are one or two.
  const failing = input.failing.filter(isNew);
  if (failing.length > 0 && failing.length <= 2) {
    for (const item of failing) clauses.push({ text: `${item.title} started failing`, ids: [idOf(item)], lane: 'failing' });
  } else if (failing.length > 2) {
    clauses.push({ text: `${failing.length} things started failing`, ids: failing.map(idOf), lane: 'failing' });
  }

  // What finished: tasks by count (the ones that reached done, timed as Done today times them,
  // and only those Done today lists, so every one has a row to jump to), recovered crons by name.
  const done = input.done.filter(isNew);
  const dayStart = startOfWorkingDay(now);
  const tasks = input.tasks.filter((task) => {
    const at = task.status === 'done' ? doneTimeOf(task) : undefined;
    return at !== undefined && at > lastLook && at >= dayStart && at <= now + 60_000;
  });
  if (tasks.length > 0) clauses.push({ text: `${tasks.length} ${tasks.length === 1 ? 'task' : 'tasks'} done`, ids: tasks.map((task) => `tasks:${task.id}`), lane: 'done' });
  for (const item of done.filter((entry) => entry.kind === 'cron-recovered')) {
    clauses.push({ text: `${item.title} recovered`, ids: [idOf(item)], lane: 'done' });
  }

  if (clauses.length === 0) return null;
  // "Since 18:40", or "Since Fri 18:40" when the last look was on another day.
  return { since: lastLook, lead: `Since ${formatDayClock(lastLook, now)}`, clauses: clauses.slice(0, MAX_CLAUSES) };
}

/** The whole sentence, as a screen reader and the tests read it. */
export function sinceSentence(line: SinceLine): string {
  return `${line.lead}: ${line.clauses.map((clause) => clause.text).join(', ')}.`;
}
