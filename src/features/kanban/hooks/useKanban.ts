import { useState, useCallback, useMemo } from 'react';
import type { KanbanTask, TaskStatus, TaskPriority } from '../types';
import { COLUMNS } from '../types';
import { taskReads, boardConfigFor, BOARD_TASKS } from '../lib/boardReads';
import { useBoardPoll, type FetchTasksOutcome } from './useBoardPoll';
export type { FetchTasksOutcome } from './useBoardPoll';

/* ── Filter state ── */
export interface KanbanFilters {
  q: string;
  priority: TaskPriority[];
  assignee: string;
  labels: string[];
}

const EMPTY_FILTERS: KanbanFilters = { q: '', priority: [], assignee: '', labels: [] };

/** Error with attached latest task from a 409 response */
export interface VersionConflictError extends Error {
  latest?: KanbanTask;
  refreshOutcome?: FetchTasksOutcome;
}

/* ── Create / Update payloads ── */
export interface CreateTaskPayload {
  title: string;
  description?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  labels?: string[];
  assignee?: string;
}

export interface UpdateTaskPayload {
  creationId?: string | null;
  prerequisiteCreations?: { id: string; creationId: string | null }[];
  prerequisiteIds?: string[];
  title?: string;
  description?: string | null;
  status?: TaskStatus;
  priority?: TaskPriority;
  labels?: string[];
  assignee?: string | null;
  version: number;
}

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
  const [filters, setFilters] = useState<KanbanFilters>(initialFilters ?? EMPTY_FILTERS);
  const { rows: tasks, setRows: setTasks, loading, error, refresh } = useBoardPoll(taskReads, buildQuery(filters), active);
  const total = tasks.length;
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

  /* ── Mutations ── */
  const createTask = useCallback(async (payload: CreateTaskPayload): Promise<KanbanTask> => {
    const res = await fetch('/api/kanban/tasks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.details || body.error || `HTTP ${res.status}`);
    }
    const created: KanbanTask = await res.json();
    // Refetch to get accurate ordering
    await fetchTasks();
    return created;
  }, [fetchTasks]);

  const updateTask = useCallback(async (id: string, payload: UpdateTaskPayload): Promise<KanbanTask> => {
    const res = await fetch(`/api/kanban/tasks/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      if (res.status === 409) {
        const err = new Error('version_conflict');
        (err as VersionConflictError).latest = body.latest;
        throw err;
      }
      throw new Error(body.details || body.error || `HTTP ${res.status}`);
    }
    const updated: KanbanTask = await res.json();
    await fetchTasks();
    return updated;
  }, [fetchTasks]);

  /** Reorder / move a task via the dedicated reorder endpoint. */
  const reorderTask = useCallback(async (
    id: string,
    version: number,
    targetStatus: TaskStatus,
    targetIndex: number,
  ): Promise<KanbanTask> => {
    const filtered = filters.q || filters.assignee || filters.priority.length || filters.labels.length;
    const column = filtered ? tasks.filter(t => t.id !== id && t.status === targetStatus) : [];
    const neighbour = column[targetIndex] ?? column.at(-1);
    const anchor = neighbour ? { id: neighbour.id, side: column[targetIndex] ? 'before' : 'after' } : undefined;
    const res = await fetch(`/api/kanban/tasks/${encodeURIComponent(id)}/reorder`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version, targetStatus, targetIndex, anchor }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      if (res.status === 409) {
        const refreshOutcome = await fetchTasks({ silent: true });
        const err = new Error('version_conflict') as VersionConflictError;
        err.latest = body.latest;
        err.refreshOutcome = refreshOutcome;
        throw err;
      }
      throw new Error(body.details || body.error || `HTTP ${res.status}`);
    }
    const updated: KanbanTask = await res.json();
    // Refetch to sync all columnOrder values from server
    await fetchTasks({ silent: true });
    return updated;
  }, [fetchTasks, filters, tasks]);

  /** Optimistic state updater for drag-and-drop — applies immediately, no API call. */
  const setTasksOptimistic = useCallback((updater: (prev: KanbanTask[]) => KanbanTask[]) => {
    setTasks(updater);
  }, [setTasks]);

  const deleteTask = useCallback(async (id: string): Promise<void> => {
    const res = await fetch(`/api/kanban/tasks/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.details || body.error || `HTTP ${res.status}`);
    }
    await fetchTasks();
  }, [fetchTasks]);

  /* ── Workflow mutations ── */

  const executeTask = useCallback(async (id: string, options?: { model?: string; thinking?: string; version?: number; creationId?: string | null }): Promise<KanbanTask> => {
    const res = await fetch(`/api/kanban/tasks/${encodeURIComponent(id)}/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(options ?? {}),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      if (res.status === 409) await fetchTasks({ silent: true });
      throw new Error(body.details || body.error || `HTTP ${res.status}`);
    }
    const task: KanbanTask = await res.json();
    await fetchTasks({ silent: true });
    return task;
  }, [fetchTasks]);

  const retryResult = useCallback(async (id: string, version: number, sessionKey: string): Promise<KanbanTask> => {
    const res = await fetch(`/api/kanban/tasks/${encodeURIComponent(id)}/retry-result`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version, sessionKey }),
    });
    const body = await res.json().catch(() => null);
    if (res.ok || res.status === 409) await fetchTasks({ silent: true });
    if (!res.ok) throw new Error(body?.details || body?.error || `HTTP ${res.status}`);
    if (!body) throw new Error('Unexpected response');
    return body;
  }, [fetchTasks]);

  /** `version` is the task version the operator reviewed; a task changed since is refused and the board read again. */
  const approveTask = useCallback(async (id: string, note?: string, version?: number): Promise<KanbanTask> => {
    const res = await fetch(`/api/kanban/tasks/${encodeURIComponent(id)}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...(note ? { note } : {}), ...(version !== undefined ? { version } : {}) }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      if (res.status === 409) await fetchTasks({ silent: true });
      throw new Error(body.details || body.error || `HTTP ${res.status}`);
    }
    const task: KanbanTask = await res.json();
    await fetchTasks({ silent: true });
    return task;
  }, [fetchTasks]);

  const rejectTask = useCallback(async (id: string, note: string, version?: number): Promise<KanbanTask> => {
    const res = await fetch(`/api/kanban/tasks/${encodeURIComponent(id)}/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note, ...(version !== undefined ? { version } : {}) }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      if (res.status === 409) await fetchTasks({ silent: true });
      throw new Error(body.details || body.error || `HTTP ${res.status}`);
    }
    const task: KanbanTask = await res.json();
    await fetchTasks({ silent: true });
    return task;
  }, [fetchTasks]);

  const abortTask = useCallback(async (id: string, note?: string, expectedRunKey?: string): Promise<KanbanTask> => {
    const res = await fetch(`/api/kanban/tasks/${encodeURIComponent(id)}/abort`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note, expectedRunKey }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.details || body.error || `HTTP ${res.status}`);
    }
    const task: KanbanTask = await res.json();
    await fetchTasks({ silent: true });
    return task;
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
    setTasks,
    total,
    loading,
    error,
    filters,
    setFilters,
    fetchTasks,
    createTask,
    updateTask,
    deleteTask,
    reorderTask,
    setTasksOptimistic,
    tasksByStatus,
    statusCounts,
    boardColumns,
    boardConfig,
    executeTask,
    retryResult,
    approveTask,
    rejectTask,
    abortTask,
  };
}
