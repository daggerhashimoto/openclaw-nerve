/** Who a task belongs to, with the name and the letters that stand on an agent's key everywhere. */
import type { KnownAgent } from '@/features/sessions/useAgents';
import type { KanbanTask } from '../types';
import { taskAgentId } from './taskState';

export interface TaskPerson {
  kind: 'agent' | 'you' | 'nobody';
  /** An agent's id. */
  id?: string;
  name: string;
  letters?: string;
}

const YOU: TaskPerson = { kind: 'you', name: 'You' };
const NOBODY: TaskPerson = { kind: 'nobody', name: 'Unassigned' };

/**
 * Everyone a task can belong to. The same person is always the same object, so a card is drawn again
 * only when something about it changed.
 */
export class People {
  private readonly known = new Map<string, TaskPerson>();

  constructor(agents: readonly KnownAgent[]) {
    for (const { id, name, letters } of agents) this.known.set(id, { kind: 'agent', id, name, letters });
  }

  /** An agent by its id. One the gateway no longer lists keeps its id as a name. */
  agent(id: string): TaskPerson {
    const known = this.known.get(id);
    if (known) return known;
    const gone: TaskPerson = { kind: 'agent', id, name: id.charAt(0).toUpperCase() + id.slice(1) };
    this.known.set(id, gone);
    return gone;
  }

  of(task: Pick<KanbanTask, 'assignee' | 'run'>): TaskPerson {
    if (task.assignee === 'operator') return YOU;
    const id = taskAgentId(task);
    return id ? this.agent(id) : NOBODY;
  }
}

/** The value a task keeps for an agent. */
export function assigneeValue(id: string): string {
  return `agent:${id}`;
}

/** The board gives tasks to every agent but one with the id "main", which stands for the root of the gateway. */
export function canHoldTasks(agent: KnownAgent): boolean {
  return agent.id !== 'main';
}
