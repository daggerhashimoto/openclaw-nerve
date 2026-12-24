import { useCallback, useMemo, useState } from 'react';
import { useGateway } from '@/contexts/GatewayContext';
import { gatewayLacks } from '@/lib/gatewayPolicy';
import { useAgents, type KnownAgent } from '@/features/sessions/useAgents';
import type { ToastMessage } from '@/hooks/useToast';
import type { TaskStatus } from '../types';
import { columnTitle } from '../tone';
import { laneOf } from '../lib/boardRows';
import { taskRequests, type CreateTaskPayload } from '../lib/taskRequests';
import { People } from '../lib/people';
import type { ShownTask } from '../lib/taskState';
import { useKanban, type KanbanFilters } from './useKanban';
import { useTaskMoves, type TaskMoves } from './useTaskMoves';

/** What the server needs from the gateway to start an agent on a task. */
const START_METHODS = ['sessions.list', 'sessions.create', 'sessions.send'];

function sameAgents(a: readonly KnownAgent[], b: readonly KnownAgent[]): boolean {
  return a.length === b.length && a.every((agent, i) => agent.id === b[i].id && agent.name === b[i].name && agent.letters === b[i].letters);
}

type Kanban = ReturnType<typeof useKanban>;

export interface TaskBoard extends Pick<Kanban, 'loading' | 'error' | 'filters' | 'filtered' | 'setFilters' | 'fetchTasks' | 'updateTask' | 'boardColumns' | 'boardConfig'> {
  /** There is something to show: the board was read, if only an empty one. */
  ready: boolean;
  /** The board was read once, whatever became of the reads after that. */
  known: boolean;
  /** Every task on screen, with the moves under way. */
  rows: ShownTask[];
  /** The cards of a lane, from top to bottom. */
  cardsIn: (status: TaskStatus) => ShownTask[];
  laneTitle: (status: TaskStatus) => string;
  agents: readonly KnownAgent[];
  /** Who a task belongs to: `people.of(task)`. */
  people: People;
  moves: TaskMoves;
  /** The lane new tasks go to: To do, or the first one where that is hidden. */
  newIn: TaskStatus;
  /** Adds a task on top of that lane. */
  addTask: (task: Omit<CreateTaskPayload, 'status'>) => Promise<void>;
}

const NO_CARDS: ShownTask[] = [];

/**
 * The board and all that can be done with it: the tasks, the lanes, who does them, and the moves.
 * The board and the side panel each make their own; what one changes the other reads at once.
 */
export function useTaskBoard({ active = true, initialFilters, tell }: {
  /** False while nobody sees it: it stops asking the server. */
  active?: boolean;
  initialFilters?: KanbanFilters;
  tell: (toast: ToastMessage) => void;
}): TaskBoard {
  const kanban = useKanban({ active, initialFilters });
  // A new search starts from nothing. Until its answer is here the lanes and cards of the last one
  // stay, so the board does not go dark with every letter.
  const { tasks: read, boardConfig: config, boardColumns: columnsNow } = kanban;
  const waiting = kanban.loading && read.length === 0;
  // A list that stopped asking before its first answer came has read nothing
  const answered = read.length > 0 || config !== null;
  const [last, setLast] = useState<Pick<Kanban, 'tasks' | 'boardConfig' | 'boardColumns'> | null>(null);
  if (answered && !waiting && !kanban.error && (last?.tasks !== read || last.boardConfig !== config)) setLast({ tasks: read, boardConfig: config, boardColumns: columnsNow });
  const { tasks, boardConfig, boardColumns } = waiting && last ? last : { tasks: read, boardConfig: config, boardColumns: columnsNow };
  const { methods } = useGateway();
  const canStart = !gatewayLacks(methods, ...START_METHODS);

  // The session list changes all the time and the agents hardly ever: cards are drawn again only for the latter
  const listed = useAgents();
  const [agents, setAgents] = useState<readonly KnownAgent[]>(listed);
  if (agents !== listed && !sameAgents(agents, listed)) setAgents(listed);

  const columns = boardConfig?.columns;
  const laneTitle = useCallback((status: TaskStatus) => columnTitle(status, columns?.find((column) => column.key === status)?.title), [columns]);
  const people = useMemo(() => new People(agents), [agents]);
  const nameOf = useCallback((id: string) => (id ? people.agent(id).name : 'The agent'), [people]);
  const moves = useTaskMoves({
    rows: tasks, filtered: kanban.filtered, fetchTasks: kanban.fetchTasks, laneTitle, nameOf, canStart, tell,
  });

  const { rows } = moves;
  const lanes = useMemo(() => {
    const byStatus = new Map<TaskStatus, ShownTask[]>();
    for (const task of rows) if (!byStatus.has(task.status)) byStatus.set(task.status, laneOf(rows, task.status));
    return byStatus;
  }, [rows]);

  const { fetchTasks, filtered } = kanban;
  const newIn = boardColumns.includes('todo') ? 'todo' : boardColumns[0];
  const addTask = useCallback(async (task: Omit<CreateTaskPayload, 'status'>) => {
    const created = await taskRequests.create({ ...task, status: newIn });
    // The server adds at the end. If the move fails, the task is there all the same.
    await taskRequests.reorder(created.id, { version: created.version, targetStatus: newIn, targetIndex: 0 }).catch(() => undefined);
    await fetchTasks({ silent: true });
    if (filtered) tell({ text: `Added to ${laneTitle(newIn)}. The search or filter may hide it.` });
  }, [newIn, fetchTasks, filtered, laneTitle, tell]);

  return {
    loading: kanban.loading,
    error: kanban.error,
    filters: kanban.filters,
    filtered: kanban.filtered,
    setFilters: kanban.setFilters,
    fetchTasks: kanban.fetchTasks,
    addTask,
    newIn,
    updateTask: kanban.updateTask,
    boardColumns,
    ready: last !== null && !(kanban.error && read.length === 0),
    known: last !== null,
    boardConfig,
    rows,
    cardsIn: useCallback((status: TaskStatus) => lanes.get(status) ?? NO_CARDS, [lanes]),
    laneTitle,
    agents,
    people,
    moves,
  };
}
