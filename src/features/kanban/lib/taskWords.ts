/** The sentences of a task's page: where it stands, and what moving it would do. */
import { getStatusMeta } from '@/features/sessions/statusUtils';
import { capitalized } from '@/lib/text/lists';
import { daysFrom, formatDate } from '@/lib/timeWords';
import type { GranularAgentState } from '@/types';
import type { KanbanTask } from '../types';
import type { TaskPerson } from './people';
import { doneWhen, type TaskState } from './taskState';

export interface Standing {
  text: string;
  /** live: work under way. operator: it waits for you. failed: it broke. Nothing else has a color. */
  tone?: 'live' | 'operator' | 'failed';
}

/** One sentence on where a task stands, under its title. `forCommand`: it asks for an OK, not for an answer. */
export function standingOf(task: KanbanTask, state: TaskState, person: TaskPerson, now: number, forCommand = false): Standing {
  const agent = person.kind === 'agent' ? person.name : null;
  switch (state) {
    case 'working': return { text: `${agent ?? 'An agent'} is working on it.`, tone: 'live' };
    case 'asks': return forCommand ? { text: `${agent ?? 'The agent'} needs your OK for a command.`, tone: 'operator' } : { text: `${agent ?? 'The agent'} asks you something.`, tone: 'operator' };
    case 'review': return { text: agent ? `${agent} is waiting for your review.` : 'It waits for your review.', tone: 'operator' };
    case 'failed': return { text: `${agent ?? 'The agent'} did not finish it.`, tone: 'failed' };
    case 'missing': return { text: `${agent ?? 'The agent'} finished, but the answer could not be read.`, tone: 'failed' };
    case 'stopped': return { text: `${agent ?? 'The agent'} was stopped.` };
    case 'done': {
      if (task.status === 'cancelled') return { text: 'Called off.' };
      const when = doneWhen(task, now);
      return { text: `Done${when && ` ${when}`}${agent ? `, by ${agent}` : ''}.` };
    }
    default:
      if (agent) return { text: 'Nobody is on it yet.' };
      return { text: person.kind === 'you' ? 'This one is yours.' : 'Nobody has it yet.' };
  }
}

/** A day by its nearest name: "Today", "Yesterday", "20 November". */
export function dayWords(at: number, now: number): string {
  const days = daysFrom(at, now);
  return days === 0 ? 'Today' : days === -1 ? 'Yesterday' : formatDate(at, now);
}

/** When a task was added and by whom: "Today, by you", "20 November, by Ada". */
export function addedWords(task: Pick<KanbanTask, 'createdAt' | 'createdBy'>, now: number, nameOf: (id: string) => string): string {
  const by = task.createdBy === 'operator' ? 'you' : nameOf(task.createdBy.replace(/^agent:/, '').split(':')[0]);
  return `${dayWords(task.createdAt, now)}, by ${by}`;
}

/** What an agent does now, in the words the tool call came with. The tool's own name only without them. */
export function liveWords(state: GranularAgentState): string {
  const { name, text } = getStatusMeta(state);
  return capitalized(text || name || '');
}
