import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import type { KanbanTask } from './types';
import { useKanban } from './hooks/useKanban';
import { useProposals } from './hooks/useProposals';
import { KanbanHeader } from './KanbanHeader';
import { KanbanBoard } from './KanbanBoard';
import { CreateTaskDialog } from './CreateTaskDialog';
import { TaskDetailDrawer } from './TaskDetailDrawer';

interface KanbanPanelProps {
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
    approveTask,
    rejectTask,
    abortTask,
  } = useKanban();

  const {
    proposals,
    pendingCount: pendingProposalCount,
    loading: proposalsLoading,
    approveProposal,
    rejectProposal,
  } = useProposals();

  const [createOpen, setCreateOpen] = useState(false);
  /** The task the drawer opened on, replaced by what Save and the workflow actions return. */
  const [selectedTask, setSelectedTask] = useState<KanbanTask | null>(null);
  const consumedRef = useRef<string | null>(null);

  // The drawer shows the board's copy of the open task, so actions, a finished run and changes
  // from another device land in it. A newer copy is kept, so a task that leaves the loaded
  // results (or was opened beyond them) still shows the latest state seen.
  const liveTask = useMemo(
    () => (selectedTask ? tasks.find((t) => t.id === selectedTask.id) : undefined),
    [selectedTask, tasks],
  );
  if (selectedTask && liveTask && liveTask.version > selectedTask.version) setSelectedTask(liveTask);
  const drawerTask = selectedTask && liveTask && liveTask.version >= selectedTask.version ? liveTask : selectedTask;

  // Auto-open drawer for initialTaskId
  useEffect(() => {
    if (!initialTaskId || initialTaskId === consumedRef.current) return;
    const match = tasks.find((t) => t.id === initialTaskId);
    if (match) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional one-time sync from prop
      setSelectedTask(match);
      consumedRef.current = initialTaskId;
      onInitialTaskConsumed?.();
      return;
    }
    if (loading) return;
    // The board holds one page of tasks; fetch a task beyond it by id.
    const requested = initialTaskId;
    consumedRef.current = requested;
    fetch(`/api/kanban/tasks/${encodeURIComponent(requested)}`)
      .then((res) => (res.ok ? res.json() as Promise<KanbanTask> : null))
      .then((task) => { if (consumedRef.current === requested && task?.id === requested) setSelectedTask(task); })
      .catch(() => { /* leave the board as is */ })
      .finally(() => onInitialTaskConsumed?.());
  }, [initialTaskId, tasks, loading, onInitialTaskConsumed]);

  // The header opens the inbox and marks the proposal; consume once it is in the list, or once
  // the first load shows it is already resolved. A cleared ID makes the next request fresh.
  const proposalConsumedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!initialProposalId) {
      proposalConsumedRef.current = null;
      return;
    }
    if (initialProposalId === proposalConsumedRef.current) return;
    if (proposalsLoading && !proposals.some((p) => p.id === initialProposalId)) return;
    proposalConsumedRef.current = initialProposalId;
    onInitialProposalConsumed?.();
  }, [initialProposalId, proposals, proposalsLoading, onInitialProposalConsumed]);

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
    setSelectedTask(task);
  }, []);

  /* ── Close drawer ── */
  const handleCloseDrawer = useCallback(() => {
    setSelectedTask(null);
  }, []);

  /* ── Create handler ── */
  const handleCreate = useCallback(async (payload: Parameters<typeof createTask>[0]) => {
    await createTask(payload);
  }, [createTask]);

  /* ── Update handler (refreshes selected task) ── */
  const handleUpdate = useCallback(async (...args: Parameters<typeof updateTask>) => {
    const updated = await updateTask(...args);
    setSelectedTask(updated);
    return updated;
  }, [updateTask]);

  /* ── Workflow actions: keep what they return, unless the drawer closed, moved on or saw a newer copy meanwhile ── */
  const keepSelected = useCallback((next: KanbanTask) => {
    setSelectedTask((current) => (current?.id === next.id && next.version >= current.version ? next : current));
    return next;
  }, []);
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
    <div className="nerve-room-plate flex-1 flex flex-col min-h-0 overflow-hidden">
      {/* Header with search, filters, the board in words, and New task */}
      <KanbanHeader
        filters={filters}
        onFiltersChange={setFilters}
        statusCounts={statusCounts}
        onCreateTask={openCreateDialog}
        proposals={proposals}
        pendingProposalCount={pendingProposalCount}
        onApproveProposal={async (id) => { await approveProposal(id); await fetchTasks(); }}
        onRejectProposal={async (id) => { await rejectProposal(id); }}
        taskTitles={taskTitles}
        highlightProposalId={initialProposalId}
      />

      {/* Board body */}
      <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
        <KanbanBoard
          tasksByStatus={tasksByStatus}
          onCardClick={handleCardClick}
          loading={loading}
          error={error}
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
        task={drawerTask}
        columns={boardConfig?.columns}
        onClose={handleCloseDrawer}
        onUpdate={handleUpdate}
        onDelete={handleDelete}
        onExecute={handleExecute}
        onApprove={handleApprove}
        onReject={handleReject}
        onAbort={handleAbort}
      />
    </div>
  );
}
