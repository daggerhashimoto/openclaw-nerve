import { useState, useCallback, useMemo } from 'react';
import type { KanbanTask, TaskStatus, TaskPriority } from '../types';
import { COLUMNS } from '../types';
import { taskReads, boardConfigFor, BOARD_TASKS } from '../lib/boardReads';
import { taskRequests, type UpdateTaskPayload } from '../lib/taskRequests';
import { useBoardPoll } from './useBoardPoll';

/* ── Filter state ── */
export interface KanbanFilters {
  q: string;
  priority: TaskPriority[];
  assignee: string;
  labels: string[];
}

export const NO_FILTERS: KanbanFilters = { q: '', priority: [], assignee: '', labels: [] };

/* ── Build query string from filters ── */
function buildQuery(filters: KanbanFilters): string {
  const p = new URLSearchParams();
  if (filters.q) p.set('q', filters.q);
  for (const pr of filters.priority) p.append('priority[]', pr);
  if (filters.assignee) p.set('assignee', filters.assignee);
  for (const l of filters.labels) p.append('label', l);
  return p.size ? `${BOARD_TASKS}&${p}` : BOARD_TASKS;
}

/* ── Board config ── */
export interface BoardColumnConfig {
  key: string;
  title: string;
  visible: boolean;
}

export interface BoardConfig {
  columns: BoardColumnConfig[];
  defaults: { status: string; priority: string };
  proposalPolicy: 'confirm' | 'auto';
}

/* ── Hook ── */

export function useKanban({ active = true, initialFilters }: { active?: boolean; initialFilters?: KanbanFilters } = {}) {
  const [filters, setFilters] = useState<KanbanFilters>(initialFilters ?? NO_FILTERS);
  const { rows: tasks, loading, error, refresh } = useBoardPoll(taskReads, buildQuery(filters), active);
  const total = tasks.length;
  const filtered = Boolean(filters.q || filters.assignee || filters.priority.length || filters.labels.length);
  const boardConfig = boardConfigFor(tasks);
  const boardColumns = useMemo((): TaskStatus[] => {
    if (!boardConfig) return COLUMNS;
    return boardConfig.columns.filter(c => c.visible).map(c => c.key);
  }, [boardConfig]);

  // Always refresh the current query, even if filters changed while a write was in flight.
  const fetchTasks = useCallback((options: { silent?: boolean } = {}) => {
    taskReads.invalidate();
    return refresh(options);
  }, [refresh]);

  /* What a move, a start, a new task or a delete does is in useTaskMoves and useTaskBoard. */
  const updateTask = useCallback(async (id: string, payload: UpdateTaskPayload): Promise<KanbanTask> => {
    const updated = await taskRequests.update(id, payload);
    await fetchTasks({ silent: true });
    return updated;
  }, [fetchTasks]);

  /* ── Helpers ── */
  const tasksByStatusMap = useMemo(() => {
    const map = new Map<TaskStatus, KanbanTask[]>();
    for (const t of tasks) {
      let list = map.get(t.status);
      if (!list) { list = []; map.set(t.status, list); }
      list.push(t);
    }
    for (const list of map.values()) list.sort((a, b) => a.columnOrder - b.columnOrder);
    return map;
  }, [tasks]);

  const tasksByStatus = useCallback((status: TaskStatus): KanbanTask[] => {
    return tasksByStatusMap.get(status) ?? [];
  }, [tasksByStatusMap]);

  const statusCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const t of tasks) counts[t.status] = (counts[t.status] || 0) + 1;
    return counts;
  }, [tasks]);

  return {
    tasks,
    total,
    loading,
    error,
    filters,
    filtered,
    setFilters,
    fetchTasks,
    updateTask,
    tasksByStatus,
    statusCounts,
    boardColumns,
    boardConfig,
  };
}
