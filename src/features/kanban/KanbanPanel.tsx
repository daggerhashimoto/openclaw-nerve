import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import type { KanbanTask } from './types';
import { useKanban, type KanbanFilters } from './hooks/useKanban';
import { NightBoard } from './NightBoard';
import './night-board.css';
import { useProposals } from './hooks/useProposals';
import { BOARD_TIMEOUT_MS } from './lib/boardReads';
import { KanbanHeader } from './KanbanHeader';
import { KanbanBoard } from './KanbanBoard';
import { CreateTaskDialog } from './CreateTaskDialog';
import { TaskDetailDrawer } from './TaskDetailDrawer';

interface KanbanPanelProps {
  night?: boolean;
  initialFilters?: KanbanFilters;
  onOpenRun?: (id: string, session: string, filters: KanbanFilters) => void;
  /** If set, auto-open the drawer for this task ID on mount. */
  initialTaskId?: string | null;
  /** Called after the initial task drawer has been opened (to clear the ID). */
  onInitialTaskConsumed?: () => void;
  /** If set, open the proposal inbox with this proposal marked. */
  initialProposalId?: string | null;
  /** Called once the proposal has been shown (to clear the ID). */
  onInitialProposalConsumed?: () => void;
  /** A request to open the create task dialog; each new value opens it once, also when it arrives before mount. */
  createTaskRequest?: number | null;
  /** Called once the create dialog has opened for the request (to clear it). */
  onCreateTaskRequestConsumed?: () => void;
}

/**
 * Main Kanban panel — replaces the placeholder from Wave 1.
 * Full board with header, columns, create dialog, and detail drawer.
 */
export function KanbanPanel({
  night = false, initialFilters, onOpenRun,
  initialTaskId,
  onInitialTaskConsumed,
  initialProposalId,
  onInitialProposalConsumed,
  createTaskRequest,
  onCreateTaskRequestConsumed,
}: KanbanPanelProps = {}) {
  const {
    tasks,
    loading,
    error,
    filters,
    setFilters,
    fetchTasks,
    createTask,
    updateTask,
    deleteTask,
    reorderTask,
    tasksByStatus,
    statusCounts,
    boardColumns,
    boardConfig,
    executeTask,
    retryResult,
    approveTask,
    rejectTask,
    abortTask,
  } = useKanban({ initialFilters });

  const {
    proposals,
    pendingCount: pendingProposalCount,
    loading: proposalsLoading,
    error: proposalError,
    refetch: retryProposals,
    approveProposal,
    rejectProposal,
  } = useProposals();

  const [createOpen, setCreateOpen] = useState(false);
  const [selection, setSelection] = useState<{ id: string; task: KanbanTask | null; error?: string } | null>(null);
  const selectedTask = selection?.task ?? null;
  const selectedId = selection?.id;
  const detailError = selection?.error;
  const [retryDetail, setRetryDetail] = useState(0);
  const consumedRef = useRef<string | null>(null);
  const liveTask = useMemo(() => tasks.find(t => t.id === selectedId), [selectedId, tasks]);

  // A summary never seeds an editable form. Keep the last full copy while a new version loads,
  // including when a filter hides the selected task. The drawer preserves any dirty fields.
  // Recreating a task can reuse its slug but resets the version counter.
  const replaced = !!liveTask && !!selectedTask && liveTask.creationId !== selectedTask.creationId;
  const changed = !!liveTask && (!selectedTask || replaced || liveTask.version > selectedTask.version);
  if (liveTask && !liveTask.summary && changed) {
    setSelection({ id: liveTask.id, task: liveTask });
  }
  const needsDetails = !!selectedId && (!selectedTask || changed);
  const detailId = needsDetails ? selectedId : null;
  const detailVersion = liveTask?.version;
  const detailCreationId = liveTask?.creationId;
  const retryDetails = useCallback(() => {
    setSelection(current => current && { ...current, error: undefined });
    setRetryDetail(n => n + 1);
  }, []);

  const [requestedId, setRequestedId] = useState<string | null>(null);
  if (!loading && requestedId !== (initialTaskId ?? null)) {
    setRequestedId(initialTaskId ?? null);
    if (initialTaskId) {
      const match = tasks.find(t => t.id === initialTaskId);
      setSelection({ id: initialTaskId, task: match && !match.summary ? match : null });
    }
  }
  useEffect(() => {
    if (!requestedId) {
      consumedRef.current = null;
      return;
    }
    if (requestedId === consumedRef.current) return;
    consumedRef.current = requestedId;
    onInitialTaskConsumed?.();
  }, [requestedId, onInitialTaskConsumed]);

  useEffect(() => {
    if (!detailId) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error('Timed out')), BOARD_TIMEOUT_MS);
    let stale = false;
    fetch(`/api/kanban/tasks/${encodeURIComponent(detailId)}`, { signal: controller.signal, cache: 'no-store' })
      .then(async res => {
        if (!res.ok) throw new Error(res.status === 404 ? 'Task no longer exists' : `HTTP ${res.status}`);
        const task = await res.json() as KanbanTask;
        if (task?.id !== detailId || task.summary || task.version < (detailVersion ?? 0)
          || (detailVersion !== undefined && task.creationId !== detailCreationId)) throw new Error('Task changed');
        if (stale || controller.signal.aborted) return;
        setSelection(current => current?.id === detailId
          && (current.task?.creationId !== task.creationId || (current.task?.version ?? 0) <= task.version)
          ? { id: detailId, task } : current);
      })
      .catch(err => {
        if (!stale) setSelection(current => current?.id === detailId
          ? { ...current, error: err instanceof Error ? err.message : 'Could not load task' } : current);
      })
      .finally(() => clearTimeout(timeout));
    return () => {
      stale = true;
      clearTimeout(timeout);
      controller.abort();
    };
  }, [detailId, detailVersion, detailCreationId, retryDetail]);

  // The header opens the inbox and marks the proposal; consume once it is in the list, or once
  // the first load shows it is already resolved. A cleared ID makes the next request fresh.
  const proposalConsumedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!initialProposalId) {
      proposalConsumedRef.current = null;
      return;
    }
    if (initialProposalId === proposalConsumedRef.current) return;
    if ((proposalError || proposalsLoading) && !proposals.some((p) => p.id === initialProposalId)) return;
    proposalConsumedRef.current = initialProposalId;
    onInitialProposalConsumed?.();
  }, [initialProposalId, proposals, proposalsLoading, proposalError, onInitialProposalConsumed]);

  // Create task from the command palette: the request is held by the app until this panel has
  // mounted after the view switch, so it is not lost to a listener that did not exist yet.
  const createConsumedRef = useRef<number | null>(null);
  useEffect(() => {
    if (createTaskRequest == null || createTaskRequest === createConsumedRef.current) return;
    createConsumedRef.current = createTaskRequest;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional one-time open from a request prop
    setCreateOpen(true);
    onCreateTaskRequestConsumed?.();
  }, [createTaskRequest, onCreateTaskRequestConsumed]);

  /* An update proposal names its task by the title the board holds */
  const taskTitles = useMemo(() => Object.fromEntries(tasks.map((t) => [t.id, t.title])), [tasks]);

  /* ── Card click → open drawer ── */
  const handleCardClick = useCallback((task: KanbanTask) => {
    setSelection({ id: task.id, task: task.summary ? null : task });
  }, []);

  /* ── Close drawer ── */
  const handleCloseDrawer = useCallback(() => {
    setSelection(null);
  }, []);

  /* ── Create handler ── */
  const handleCreate = useCallback(async (payload: Parameters<typeof createTask>[0]) => {
    await createTask(payload);
  }, [createTask]);

  /* ── Workflow actions: keep what they return, unless the drawer closed, moved on or saw a newer copy meanwhile ── */
  const keepSelected = useCallback((next: KanbanTask) => {
    setSelection(current => current?.task?.id === next.id && current.task.creationId === next.creationId
      && next.version >= current.task.version
      ? { id: next.id, task: next } : current);
    return next;
  }, []);
  const handleUpdate = useCallback(
    async (...args: Parameters<typeof updateTask>) => keepSelected(await updateTask(...args)),
    [updateTask, keepSelected],
  );
  const handleRetryResult = useCallback(
    async (...args: Parameters<typeof retryResult>) => keepSelected(await retryResult(...args)),
    [retryResult, keepSelected],
  );
  const handleExecute = useCallback(
    async (...args: Parameters<typeof executeTask>) => keepSelected(await executeTask(...args)),
    [executeTask, keepSelected],
  );
  const handleApprove = useCallback(
    async (...args: Parameters<typeof approveTask>) => keepSelected(await approveTask(...args)),
    [approveTask, keepSelected],
  );
  const handleReject = useCallback(
    async (...args: Parameters<typeof rejectTask>) => keepSelected(await rejectTask(...args)),
    [rejectTask, keepSelected],
  );
  const handleAbort = useCallback(
    async (...args: Parameters<typeof abortTask>) => keepSelected(await abortTask(...args)),
    [abortTask, keepSelected],
  );

  /* ── Clear the search and priority filters (the header's search box follows) ── */
  const filtersActive = Boolean(filters.q || filters.priority.length > 0 || filters.assignee || filters.labels.length > 0);
  const handleClearFilters = useCallback(() => {
    setFilters({ q: '', priority: [], assignee: '', labels: [] });
  }, [setFilters]);

  /* ── Delete handler ── */
  const handleDelete = useCallback(async (id: string) => {
    await deleteTask(id);
  }, [deleteTask]);

  /* Open create dialog (also listens for Command Palette custom event) */
  const openCreateDialog = useCallback(() => {
    setCreateOpen(true);
  }, []);

  useEffect(() => {
    const handleOpenCreate = () => setCreateOpen(true);
    window.addEventListener('nerve:open-create-task', handleOpenCreate);
    return () => window.removeEventListener('nerve:open-create-task', handleOpenCreate);
  }, []);

  return (
    <NightBoard.Provider value={night}>
    <div data-night-board={night || undefined} className="nerve-room-plate flex-1 flex flex-col min-h-0 overflow-hidden">
      {/* Header with search, filters, the board in words, and New task */}
      <KanbanHeader
        filters={filters}
        onFiltersChange={setFilters}
        statusCounts={statusCounts}
        onCreateTask={openCreateDialog}
        proposals={proposals}
        pendingProposalCount={pendingProposalCount}
        proposalError={proposalError}
        proposalsLoading={proposalsLoading}
        onRetryProposals={() => void retryProposals()}
        onApproveProposal={async (id) => { await approveProposal(id); await fetchTasks(); }}
        onRejectProposal={async (id) => { await rejectProposal(id); }}
        taskTitles={taskTitles}
        highlightProposalId={initialProposalId}
      />

      {/* Board body */}
      {error && tasks.length > 0 && (
        <div role="alert" className="cockpit-note" data-tone="danger">
          Showing the last available tasks. {error}{' '}
          <button className="underline" onClick={() => void fetchTasks({ silent: true })}>Retry</button>
        </div>
      )}
      {detailId && !selectedTask && (
        <div role="status" className="cockpit-note flex items-center gap-3">
          {detailError ? `Could not open task. ${detailError}` : 'Loading task…'}
          {detailError && <button className="underline" onClick={retryDetails}>Retry</button>}
          <button className="underline" onClick={handleCloseDrawer}>Cancel</button>
        </div>
      )}
      <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
        <KanbanBoard
          night={night}
          selectedId={selectedId}
          tasksByStatus={tasksByStatus}
          onCardClick={handleCardClick}
          loading={loading}
          error={tasks.length ? null : error}
          onRetry={() => fetchTasks()}
          hasAnyTasks={tasks.length > 0}
          filtersActive={filtersActive}
          onClearFilters={handleClearFilters}
          onCreateTask={openCreateDialog}
          reorderTask={reorderTask}
          boardColumns={boardColumns}
          columns={boardConfig?.columns}
        />
      </div>

      {/* Create Task Modal */}
      <CreateTaskDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        onCreate={handleCreate}
        columns={boardConfig?.columns}
      />

      {/* Task Detail Drawer */}
      <TaskDetailDrawer
        task={selectedTask}
        night={night}
        onRelatedTask={night ? handleCardClick : undefined}
        boardRows={loading || filtersActive || error ? undefined : tasks}
        onOpenRun={onOpenRun && selectedTask ? key => onOpenRun(selectedTask.id, key, filters) : undefined}
        loadingReplacement={replaced}
        refreshError={detailId ? detailError : null}
        onRetryDetails={retryDetails}
        columns={boardConfig?.columns}
        onClose={handleCloseDrawer}
        onUpdate={handleUpdate}
        onDelete={handleDelete}
        onExecute={handleExecute}
        onRetryResult={handleRetryResult}
        onApprove={handleApprove}
        onReject={handleReject}
        onAbort={handleAbort}
      />
    </div>
    </NightBoard.Provider>
  );
}
