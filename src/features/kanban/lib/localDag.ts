import type { KanbanTask } from '../types';
import type { WorkboardCard, WorkboardCardStatus as WorkboardStatus } from '../../../../server/lib/workboard-client';

const STATUSES = new Set<WorkboardStatus>(['running', 'blocked', 'review', 'ready', 'todo', 'scheduled', 'triage', 'backlog', 'done']);

/** Local Nerve tasks in the Workboard card shape the graph reads; prerequisites become parents. */
export function localDagCards(tasks: readonly KanbanTask[]): WorkboardCard[] {
  return tasks.map((task) => ({
    id: task.id,
    boardId: 'nerve',
    title: task.title,
    status: (STATUSES.has(task.status as WorkboardStatus) ? task.status : task.status === 'in-progress' ? 'running' : 'todo') as WorkboardStatus,
    priority: 'normal',
    agentId: task.assignee?.startsWith('agent:') ? task.assignee.slice('agent:'.length) : undefined,
    labels: task.labels,
    notes: task.descriptionPreview ?? task.description,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    parents: task.prerequisiteIds ?? [],
  }));
}
