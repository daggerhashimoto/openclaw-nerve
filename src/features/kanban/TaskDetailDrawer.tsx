import { useState, useCallback, useEffect, useLayoutEffect, useRef, useMemo, lazy, Suspense } from 'react';
import {
  X, Play, CheckCircle2, XCircle, Trash2, Save, Loader2, StopCircle, Pencil,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Pane } from '@/components/ui/Pane';
import { paneStateLabel } from '@/lib/paneState';
import { useAgentHues } from '@/lib/agentColors';
import { useSessionContext } from '@/contexts/SessionContext';
import { getSessionKey } from '@/types';
import { useBackHandler } from '@/hooks/useBackHandler';
import { Prerequisites } from './Prerequisites';
import { COLUMN_LABELS, type KanbanTask, type TaskStatus, type TaskPriority } from './types';
import type { BoardColumnConfig, UpdateTaskPayload, VersionConflictError } from './hooks/useKanban';
import { TaskRunLabel } from './components/TaskRunLabel';
import { AssigneeCombobox } from './components/AssigneeCombobox';
import { buildAssigneeOptionsForEdit } from './lib/assigneeOptions';
import {
  assigneeAgentId, columnTitle, getTaskPriorityLabel, getTaskPriority, getTaskRunStatus,
  runPaneState, taskPaneState,
} from './tone';

const MarkdownRenderer = lazy(() =>
  import('@/features/markdown/MarkdownRenderer').then(m => ({ default: m.MarkdownRenderer })),
);

const NO_IDS: readonly string[] = [];

/* Elapsed time helper */
function formatElapsed(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rs = s % 60;
  if (m < 60) return `${m}m ${rs}s`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return `${h}h ${rm}m`;
}

function RunElapsed({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  return (
    <span className="font-mono text-[0.8rem] text-live-text tabular">
      {formatElapsed(now - startedAt)}
    </span>
  );
}

function DetailRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <span className="text-muted-foreground">{label}</span>
      <span className="min-w-0 break-words text-foreground">{children}</span>
    </>
  );
}

function sameLinks(left: string[], right: string[] = []) {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

// Replay only the links this draft added or removed. A retry must also retain
// changes saved in another tab while this drawer was open.
function mergeLinks(base: string[], draft: string[], latest: string[]) {
  return [
    ...latest.filter(id => !base.includes(id) || draft.includes(id)),
    ...draft.filter(id => !base.includes(id) && !latest.includes(id)),
  ];
}

interface TaskDetailDrawerProps {
  onRelatedTask?: (task: KanbanTask) => void;
  boardRows?: KanbanTask[];
  night?: boolean;
  onOpenRun?: (sessionKey: string) => void;
  task: KanbanTask | null;
  loadingReplacement?: boolean;
  refreshError?: string | null;
  onRetryDetails?: () => void;
  /** The board's columns from its config: the Status choices and the titles they carry. */
  columns?: BoardColumnConfig[];
  onClose: () => void;
  onUpdate: (id: string, payload: UpdateTaskPayload) => Promise<KanbanTask>;
  onDelete: (id: string) => Promise<void>;
  onExecute?: (id: string, options?: { model?: string; thinking?: string; version?: number; creationId?: string | null }) => Promise<KanbanTask>;
  onRetryResult?: (id: string, version: number, sessionKey: string) => Promise<KanbanTask>;
  /** `version` is the version of the task the drawer shows, so a newer result is not approved unseen. */
  onApprove?: (id: string, note?: string, version?: number) => Promise<KanbanTask>;
  onReject?: (id: string, note: string, version?: number) => Promise<KanbanTask>;
  onAbort?: (id: string, note?: string, expectedRunKey?: string) => Promise<KanbanTask>;
}

/**
 * The task's room: a floating Panel drawer on the right with the edge light along its inner
 * edge. The header carries the task's pane (its light temperature, the assignee's hue in the
 * glass), the body is a flat form with the description as an operator window, then the
 * details, the run and the result in sections; the footer holds the workflow actions.
 */
export function TaskDetailDrawer(props: TaskDetailDrawerProps) {
  // Each opening owns its form and its pending action state, including reopening the same task.
  return <TaskForm key={props.task?.id} {...props} />;
}

function TaskForm({ task, night, boardRows, onRelatedTask, onOpenRun, columns, refreshError, loadingReplacement, onRetryDetails, onClose, onUpdate, onDelete, onExecute, onRetryResult, onApprove, onReject, onAbort }: TaskDetailDrawerProps) {
  const { sessions, agentName } = useSessionContext();
  const runKey = night && task?.run && onOpenRun
    ? [task.run.childSessionKey, task.run.sessionKey, task.run.parentSessionKey]
      .find(key => key && sessions.some(session => getSessionKey(session) === key))
    : undefined;
  const [editTitle, setEditTitle] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [editStatus, setEditStatus] = useState<TaskStatus>('todo');
  const [editPriority, setEditPriority] = useState<TaskPriority>('normal');
  const [editLabels, setEditLabels] = useState('');
  const [links, setLinks] = useState<string[]>([]);
  const picked = useRef(new Map<string, string | null>());
  const [editAssignee, setEditAssignee] = useState('');
  const [editVersion, setEditVersion] = useState(0);
  const [editCreationId, setEditCreationId] = useState(task?.creationId);
  const replaced = editCreationId !== task?.creationId;
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [descriptionEditing, setDescriptionEditing] = useState(true);
  const drawerRef = useRef<HTMLDivElement>(null);

  /* Populate fields when a task opens. When the open task changes underneath (an action, its
     run, another device), refresh them too, unless the operator has unsaved edits: Save then
     meets the version conflict, which keeps the edits and takes the rest from the latest. */
  const shownTaskIdRef = useRef<string | null>(null);
  const revision = useRef(0);
  const generation = useRef(0);
  /* The task the fields were last filled from: on a version conflict, a field still equal to it
     was not edited and takes the latest value, and an edited one is kept. */
  const formBaseRef = useRef<KanbanTask | null>(null);
  useEffect(() => {
    if (!task) {
      shownTaskIdRef.current = null;
      return;
    }
    const opened = task.id !== shownTaskIdRef.current;
    shownTaskIdRef.current = task.id;
    if (!opened && (dirty || (!replaced && (formBaseRef.current?.version ?? 0) > task.version))) return;
    formBaseRef.current = task;
    setEditCreationId(task.creationId);
    setEditTitle(task.title);
    setEditDescription(task.description || '');
    setEditStatus(task.status);
    setEditPriority(getTaskPriority(task.priority));
    setEditLabels(task.labels.join(', '));
    setLinks(task.prerequisiteIds ?? []);
    picked.current.clear();
    setEditAssignee(task.assignee || '');
    setEditVersion(task.version);
    if (opened || replaced) {
      setError(null);
      setDirty(false);
      setDescriptionEditing(true);
      setConfirmDelete(false);
    }
  }, [task, dirty, replaced]);

  /* Safe close: warn on unsaved changes */
  const safeClose = useCallback(() => {
    if (dirty && !window.confirm('You have unsaved changes. Discard?')) return;
    onClose();
  }, [dirty, onClose]);
  // Android hardware back closes the drawer (or asks about dirty edits) first.
  useBackHandler(task !== null, safeClose);

  /* Close on Escape, unless the Assignee list or the reject note already closed on that key.
     Marked used, so the app's own Escape (which stops a running reply) stands down. */
  useEffect(() => {
    if (!task) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      safeClose();
    };
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, [task, safeClose]);

  const markDirty = useCallback(() => {
    revision.current += 1;
    setDirty(true);
  }, []);

  const handleSave = useCallback(async () => {
    if (!task || task.summary || saving || loadingReplacement || replaced) return;
    const submitted = revision.current;
    const owner = generation.current;
    setSaving(true);
    setError(null);
    try {
      const labels = editLabels
        .split(',')
        .map(l => l.trim())
        .filter(Boolean);
      const saved = await onUpdate(task.id, {
        title: editTitle.trim(),
        description: editDescription.trim() || null,
        // Only a move sends the status, so saving an edit never relocates the task
        ...(editStatus !== formBaseRef.current?.status ? { status: editStatus } : {}),
        priority: editPriority,
        labels,
        creationId: editCreationId ?? null,
        ...(night && !sameLinks(links, formBaseRef.current?.prerequisiteIds) ? {
          prerequisiteIds: links,
          prerequisiteCreations: Array.from(picked.current, ([id, creationId]) => ({ id, creationId })),
        } : {}),
        assignee: editAssignee.trim() || null,
        version: editVersion,
      });
      if (owner !== generation.current) return;
      // The board may have shown this save while the form was still dirty; edit on from it.
      formBaseRef.current = saved;
      picked.current.clear();
      setEditVersion(saved.version);
      if (revision.current === submitted) setDirty(false);
    } catch (err) {
      if (owner !== generation.current) return;
      if (err instanceof Error && err.message === 'version_conflict') {
        const latest = (err as VersionConflictError).latest;
        const base = formBaseRef.current;
        if (latest && base && latest.creationId !== base.creationId) {
          setError('This task was replaced. Copy your edits before closing.');
          return;
        }
        if (latest) {
          // Keep what the operator typed; a field they did not touch follows the task. Status
          // above all: the old one would pull a task that went on to Review back on the next Save.
          setEditTitle(value => !base || value === base.title ? latest.title : value);
          setEditDescription(value => !base || value === (base.description || '') ? latest.description || '' : value);
          setEditStatus(value => !base || value === base.status ? latest.status : value);
          setEditPriority(value => !base || value === getTaskPriority(base.priority) ? getTaskPriority(latest.priority) : value);
          setEditLabels(value => !base || value === base.labels.join(', ') ? latest.labels.join(', ') : value);
          setEditAssignee(value => !base || value === (base.assignee || '') ? latest.assignee || '' : value);
          setLinks(value => mergeLinks(base?.prerequisiteIds ?? [], value, latest.prerequisiteIds ?? []));
          setEditVersion(latest.version);
          formBaseRef.current = latest;
        }
        setError('This task changed while you were editing. Your changes are still here. Save again to apply them.');
      } else {
        setError(err instanceof Error ? err.message : 'Save failed');
      }
    } finally {
      if (owner === generation.current) setSaving(false);
    }
  }, [task, night, links, saving, loadingReplacement, replaced, editCreationId, editTitle, editDescription, editStatus, editPriority, editLabels, editAssignee, editVersion, onUpdate]);

  const [confirmDelete, setConfirmDelete] = useState(false);

  const handleDelete = useCallback(async () => {
    if (!task || deleting) return;
    const owner = generation.current;
    setDeleting(true);
    try {
      await onDelete(task.id);
      if (owner === generation.current) onClose();
    } catch (err) {
      if (owner === generation.current) setError(err instanceof Error ? err.message : 'Delete failed');
    } finally {
      if (owner === generation.current) {
        setDeleting(false);
        setConfirmDelete(false);
      }
    }
  }, [task, deleting, onDelete, onClose]);

  /* Workflow action state */
  const [workflowLoading, setWorkflowLoading] = useState<string | null>(null);
  const [rejectNote, setRejectNote] = useState('');
  const [showRejectInput, setShowRejectInput] = useState(false);

  // All five workflow buttons share a pending state. Only the task that
  // started an operation can change that state when its response arrives.
  const runWorkflow = async (action: string, work: () => Promise<unknown>, fallback: string) => {
    if (workflowLoading || loadingReplacement || replaced) return;
    const owner = generation.current;
    setWorkflowLoading(action);
    setError(null);
    try {
      await work();
      if (owner === generation.current && action === 'reject') {
        setShowRejectInput(false);
        setRejectNote('');
      }
    } catch (err) {
      if (owner === generation.current) setError(err instanceof Error ? err.message : fallback);
    } finally {
      if (owner === generation.current) setWorkflowLoading(null);
    }
  };

  const handleExecute = () => {
    if (!task || task.summary || !onExecute || dirty || saving || editVersion !== task.version) return;
    const options = { version: editVersion, creationId: formBaseRef.current?.creationId ?? null };
    return runWorkflow('execute', () => onExecute(task.id, options), 'Execute failed');
  };

  const handleRetryResult = () => {
    if (!task?.run?.resultUnavailable || !onRetryResult || dirty || saving) return;
    const { sessionKey } = task.run;
    return runWorkflow('retry', () => onRetryResult(task.id, task.version, sessionKey), 'Result unavailable. Try again later.');
  };

  const handleApprove = () => {
    if (task && onApprove) return runWorkflow('approve', () => onApprove(task.id, undefined, task.version), 'Approve failed');
  };

  const handleReject = () => {
    if (!task || !onReject || workflowLoading) return;
    if (!showRejectInput) {
      setShowRejectInput(true);
      return;
    }
    if (!rejectNote.trim()) return;
    return runWorkflow('reject', () => onReject(task.id, rejectNote.trim(), task.version), 'Reject failed');
  };

  const handleAbort = () => {
    if (task && onAbort) return runWorkflow('abort', () => onAbort(task.id, undefined, task.run?.sessionKey), 'Abort failed');
  };

  // A replacement can reuse the slug and version. Invalidate old completions
  // during commit, including while the replacement summary awaits details.
  useLayoutEffect(() => {
    setShowRejectInput(false);
    setRejectNote('');
    setWorkflowLoading(null);
    setConfirmDelete(false);
    setSaving(false);
    setDeleting(false);
    setError(null);
    return () => { generation.current += 1; };
  }, [task?.id, task?.creationId, loadingReplacement]);

  const isOpen = task !== null;
  const titleFor = useCallback((key: string) => columns?.find(c => c.key === key)?.title, [columns]);
  /* Status choices: the board's columns, hidden ones too; the task's own column always stays one */
  const statusOptions = useMemo(() => {
    const options = columns?.length
      ? columns.map(c => ({ key: c.key, title: c.title }))
      : Object.entries(COLUMN_LABELS).map(([key, title]) => ({ key, title }));
    if (task && !options.some(o => o.key === task.status)) options.push({ key: task.status, title: columnTitle(task.status) });
    return options;
  }, [columns, task]);
  const assigneeOptions = useMemo(
    () => buildAssigneeOptionsForEdit(sessions, task?.assignee ?? null, agentName),
    [agentName, sessions, task?.assignee],
  );

  /* Identity: the assignee's family hue sits in the glass of the header pane */
  const assigneeId = assigneeAgentId(task?.assignee);
  const hueIds = useMemo(() => (assigneeId ? [assigneeId] : NO_IDS), [assigneeId]);
  const { hueFor } = useAgentHues(hueIds);
  const hue = assigneeId ? hueFor(assigneeId) : undefined;

  const paneState = task ? taskPaneState(task) : 'off';
  const runStatus = task?.run ? getTaskRunStatus(task.run.status) : null;
  const resultView = task?.result?.trim() && (
    <div className="space-y-2">
      <h3 className="settings-heading">Result</h3>
      <div className="rounded-[3px] bg-plate p-3 text-[0.867rem] text-foreground">
        <Suspense fallback={<div className="whitespace-pre-wrap">{task.result}</div>}>
          <MarkdownRenderer content={task.result} suppressImages />
        </Suspense>
      </div>
    </div>
  );
  const selectClass = 'cockpit-select h-11 sm:h-[2.133rem]';

  return (
    <>
      {/* Backdrop: the room dims, nothing blurs */}
      {isOpen && (
        <div
          className="fixed inset-0 z-40 bg-background/60 transition-opacity duration-200"
          onClick={safeClose}
        />
      )}

      {/* Drawer */}
      <div
        ref={drawerRef}
        role="dialog"
        aria-modal={isOpen ? true : undefined}
        aria-hidden={!isOpen || undefined}
        inert={!isOpen || undefined}
        aria-label="Task details"
        data-night-inspector={night || undefined}
        className={`nerve-drawer pt-safe pr-safe pb-safe fixed right-0 top-0 z-50 flex h-full w-[min(92vw,520px)] max-w-full flex-col overflow-hidden transition-transform duration-[220ms] ease-[var(--arrive-ease)] ${
          isOpen ? 'translate-x-0 visible' : 'translate-x-full invisible pointer-events-none'
        }`}
      >
        {task && (
          <>
            {/* Header: the task's pane, where it stands, and its priority */}
            <div className="flex min-h-[2.933rem] shrink-0 items-center gap-2 border-b border-border pl-4 pr-2">
              <Pane state={paneState} hue={hue} label={paneStateLabel(paneState)} />
              <span className="min-w-0 flex-1 truncate text-[0.867rem] text-foreground">
                {columnTitle(task.status, titleFor(task.status))}
                <span className="text-muted-foreground"> · {getTaskPriorityLabel(editPriority)} priority</span>
              </span>
              <button
                onClick={safeClose}
                className="shell-icon-button"
                aria-label="Close drawer"
              >
                <X size={16} />
              </button>
            </div>

            <div className="flex-1 space-y-5 overflow-y-auto px-4 py-4" data-task-body={night || undefined}>
              {refreshError && (
                <div role="alert" className="cockpit-note" data-tone="danger">
                  Could not refresh task. {refreshError} <button className="underline" onClick={onRetryDetails}>Retry</button>
                </div>
              )}
              {error && (
                <div className="cockpit-note" data-tone="danger">
                  {error}
                </div>
              )}

              {night && (
                <section className="night-task-outcome" aria-label="Task overview">
                  <h2>{task.title}</h2>
                  {task.run?.resultUnavailable ? (
                    <p>Result unavailable. You can retry fetching it without starting a new run.</p>
                  ) : (
                    <>
                      {task.run?.error && <p role="alert">{task.run.error}</p>}
                      {resultView}
                    </>
                  )}
                  {task.run && (
                    <div className="night-run-link">
                      {runKey ? (
                        <button type="button" className="shell-chip" disabled={dirty || saving || !!workflowLoading || replaced || loadingReplacement}
                          onClick={() => onOpenRun?.(runKey)}>
                          {runKey === task.run.parentSessionKey ? 'Open parent chat' : 'Open run chat'} →
                        </button>
                      ) : <span>Run chat unavailable</span>}
                      {dirty && runKey && <span>Save your edits to open the chat.</span>}
                    </div>
                  )}
                </section>
              )}
              {night && onRelatedTask && (
                <Prerequisites task={task} titleFor={titleFor} boardRows={boardRows} links={links}
                  change={(next, added) => {
                    if (added) picked.current.set(added.id, added.creationId ?? null);
                    for (const id of picked.current.keys()) {
                      if (!next.includes(id)) picked.current.delete(id);
                    }
                    setLinks(next);
                    markDirty();
                  }}
                  busy={saving || !!workflowLoading || replaced || !!loadingReplacement}
                  dirty={dirty} open={onRelatedTask} />
              )}
              <div className="space-y-4">
                <div className="cockpit-field">
                  <label htmlFor="kb-title" className="cockpit-field-label">Title</label>
                  <Input
                    id="kb-title"
                    value={editTitle}
                    onChange={e => { setEditTitle(e.target.value); markDirty(); }}
                    maxLength={500}
                    className="cockpit-input h-11 font-medium sm:h-[2.133rem]"
                  />
                </div>

                <div className="cockpit-field">
                  <div className="flex items-center justify-between">
                    <label htmlFor="kb-description" className="cockpit-field-label">Description</label>
                    <button
                      type="button"
                      aria-label="Toggle description edit mode"
                      aria-pressed={descriptionEditing}
                      onClick={() => setDescriptionEditing(v => !v)}
                      className="shell-icon-button"
                      data-active={descriptionEditing ? 'true' : 'false'}
                      title={descriptionEditing ? 'Preview' : 'Edit'}
                    >
                      <Pencil size={14} />
                    </button>
                  </div>
                  {descriptionEditing ? (
                    /* The description is an operator window: Plate at rest, warm while you type */
                    <div className="nerve-window-frame">
                      <div className="nerve-window rounded-[3px]">
                        <textarea
                          id="kb-description"
                          value={editDescription}
                          onChange={e => { setEditDescription(e.target.value); markDirty(); }}
                          placeholder="Markdown description"
                          rows={8}
                          className="block min-h-[180px] w-full resize-y border-0 bg-transparent px-3 py-2 text-[0.867rem] leading-relaxed text-foreground outline-none placeholder:text-muted-foreground"
                        />
                      </div>
                    </div>
                  ) : (
                    <div className="min-h-[180px] rounded-[3px] bg-plate p-3 text-[0.867rem] text-foreground">
                      <Suspense fallback={<div className="whitespace-pre-wrap">{editDescription}</div>}>
                        <MarkdownRenderer content={editDescription} suppressImages />
                      </Suspense>
                    </div>
                  )}
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="cockpit-field">
                    <label htmlFor="kb-status" className="cockpit-field-label">Status</label>
                    <select
                      id="kb-status"
                      value={editStatus}
                      onChange={e => { setEditStatus(e.target.value as TaskStatus); markDirty(); }}
                      className={selectClass}
                    >
                      {statusOptions.map(({ key, title }) => (
                        <option key={key} value={key}>{columnTitle(key, title)}</option>
                      ))}
                    </select>
                  </div>
                  <div className="cockpit-field">
                    <label htmlFor="kb-priority" className="cockpit-field-label">Priority</label>
                    <select
                      id="kb-priority"
                      value={editPriority}
                      onChange={e => { setEditPriority(getTaskPriority(e.target.value)); markDirty(); }}
                      className={selectClass}
                    >
                      {(['critical', 'high', 'normal', 'low'] as TaskPriority[]).map(p => (
                        <option key={p} value={p}>{getTaskPriorityLabel(p)}</option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="cockpit-field">
                    <label htmlFor="kb-labels" className="cockpit-field-label">Labels</label>
                    <Input
                      id="kb-labels"
                      value={editLabels}
                      onChange={e => { setEditLabels(e.target.value); markDirty(); }}
                      placeholder="bug, urgent"
                      className="cockpit-input h-11 sm:h-[2.133rem]"
                    />
                  </div>
                  <div className="cockpit-field">
                    <label htmlFor="kb-assignee" className="cockpit-field-label">Assignee</label>
                    <AssigneeCombobox
                      id="kb-assignee"
                      value={editAssignee}
                      onChange={(nextValue) => { setEditAssignee(nextValue); markDirty(); }}
                      options={assigneeOptions}
                      ariaLabel="Assignee"
                      placeholder="Select assignee"
                      noResultsText="No matching assignees"
                      inline
                    />
                  </div>
                </div>
              </div>

              <div className="space-y-2" data-task-dates={night || undefined}>
                <h3 className="settings-heading">Details</h3>
                <div className="grid grid-cols-[5.5rem_minmax(0,1fr)] gap-x-3 gap-y-1 text-[0.8rem]">
                  <DetailRow label="Created">{new Date(task.createdAt).toLocaleString()}</DetailRow>
                  <DetailRow label="Updated">{new Date(task.updatedAt).toLocaleString()}</DetailRow>
                  <DetailRow label="By">{task.createdBy === 'operator' ? 'You' : task.createdBy}</DetailRow>
                </div>
              </div>

              {task.run && runStatus && (
                <div className="space-y-2" data-task-run={night || undefined}>
                  <h3 className="settings-heading">Agent run</h3>
                  <div className="flex items-center gap-2 text-[0.867rem]">
                    <Pane state={runPaneState(task.run.status)} size="sm" />
                    <TaskRunLabel task={task} status={runStatus} />
                    {runStatus === 'running' && task.run.startedAt && (
                      <RunElapsed startedAt={task.run.startedAt} />
                    )}
                  </div>
                  <div className="grid grid-cols-[5.5rem_minmax(0,1fr)] gap-x-3 gap-y-1 text-[0.8rem]">
                    <DetailRow label="Session">
                      <code className="cockpit-kbd cursor-pointer select-all">{task.run.sessionKey}</code>
                    </DetailRow>
                    {task.run.startedAt && (
                      <DetailRow label="Started">{new Date(task.run.startedAt).toLocaleString()}</DetailRow>
                    )}
                    {task.run.endedAt && (
                      <DetailRow label="Ended">{new Date(task.run.endedAt).toLocaleString()}</DetailRow>
                    )}
                  </div>
                  {!night && task.run.error && !task.run.resultUnavailable && (
                    <div className="break-words text-[0.8rem] text-destructive">{task.run.error}</div>
                  )}
                </div>
              )}

              {!night && resultView}

              {task.feedback.length > 0 && (
                <div className="space-y-2" data-task-feedback={night || undefined}>
                  <h3 className="settings-heading">Feedback</h3>
                  <div className="space-y-1.5">
                    {task.feedback.map((fb, i) => (
                      <div key={i} className="rounded-[3px] bg-plate p-3 text-[0.867rem]">
                        <div className="mb-1 flex items-center justify-between gap-2 text-[0.8rem] text-muted-foreground">
                          <span>{fb.by === 'operator' ? 'You' : fb.by}</span>
                          <span className="font-mono tabular">{new Date(fb.at).toLocaleString()}</span>
                        </div>
                        <p className="text-foreground">{fb.note}</p>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Footer: the workflow at the left, Delete and Save at the right */}
            {loadingReplacement || replaced ? (
              <div role="status" className="shrink-0 border-t border-border px-3 py-2">
                {dirty ? 'This task was replaced. Copy your edits before closing.' : 'This task was replaced. Waiting for its details.'}
              </div>
            ) : (
            <div className="shrink-0 border-t border-border px-3 py-2">
              {showRejectInput && (
                <div className="mb-2 flex items-center gap-2">
                  <Input
                    value={rejectNote}
                    onChange={e => setRejectNote(e.target.value)}
                    placeholder="Why it is rejected (required)"
                    className="cockpit-input h-11 flex-1 sm:h-[2.133rem]"
                    onKeyDown={e => { if (e.key === 'Enter') handleReject(); if (e.key === 'Escape') { e.preventDefault(); setShowRejectInput(false); setRejectNote(''); } }}
                    autoFocus
                  />
                  <Button size="row" variant="outline" onClick={() => { setShowRejectInput(false); setRejectNote(''); }}>
                    Cancel
                  </Button>
                </div>
              )}

              {(task.status === 'backlog' || task.status === 'todo') && onExecute && (dirty || saving) && (
                <p className="mb-2 text-[0.8rem] text-muted-foreground">
                  {task.run?.resultUnavailable ? 'Save changes before fetching the result.' : 'Save changes to run this task.'}
                </p>
              )}
              <div className="flex flex-wrap items-center gap-1.5">
                {(task.status === 'todo' || task.status === 'backlog') && task.run?.resultUnavailable && onRetryResult ? (
                  <Button variant="main" size="row" onClick={handleRetryResult} disabled={dirty || saving || workflowLoading !== null}>
                    {workflowLoading === 'retry' && <Loader2 size={14} className="animate-spin" />}
                    Result unavailable · Retry
                  </Button>
                ) : (task.status === 'backlog' || task.status === 'todo') && onExecute && (
                  <Button variant="main" size="row" onClick={handleExecute} disabled={task.summary || dirty || saving || editVersion !== task.version || workflowLoading !== null}>
                    {workflowLoading === 'execute' ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />}
                    Execute
                  </Button>
                )}
                {task.status === 'in-progress' && task.run?.status === 'running' && onAbort && (
                  <Button size="row" variant="outline" onClick={handleAbort} disabled={workflowLoading !== null}>
                    {workflowLoading === 'abort' ? <Loader2 size={14} className="animate-spin" /> : <StopCircle size={14} />}
                    Abort
                  </Button>
                )}
                {task.status === 'review' && (
                  <>
                    {onApprove && (
                      <Button variant="main" size="row" onClick={handleApprove} disabled={workflowLoading !== null}>
                        {workflowLoading === 'approve' ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={14} />}
                        Approve
                      </Button>
                    )}
                    {onReject && (
                      <Button size="row" variant="outline" onClick={handleReject} disabled={workflowLoading !== null || (showRejectInput && !rejectNote.trim())}>
                        {workflowLoading === 'reject' ? <Loader2 size={14} className="animate-spin" /> : <XCircle size={14} />}
                        Reject
                      </Button>
                    )}
                  </>
                )}

                <div className="flex-1" />

                {confirmDelete ? (
                  <span className="inline-flex items-center gap-1.5">
                    <span className="text-[0.8rem] text-destructive">Delete this task?</span>
                    <Button
                      size="row"
                      variant="danger"
                      onClick={handleDelete}
                      disabled={deleting}
                    >
                      {deleting ? <Loader2 size={14} className="animate-spin" /> : 'Yes'}
                    </Button>
                    <Button
                      size="row"
                      variant="outline"
                      onClick={() => setConfirmDelete(false)}
                      disabled={deleting}
                    >
                      No
                    </Button>
                  </span>
                ) : (
                  <Button
                    size="row"
                    variant="quiet"
                    onClick={() => setConfirmDelete(true)}
                    className="hover:text-destructive"
                  >
                    <Trash2 size={14} />
                    Delete
                  </Button>
                )}

                <Button
                  size="row"
                  data-clean-save={night && !dirty && !saving || undefined}
                  variant={night && !dirty ? 'outline' : 'main'}
                  onClick={handleSave}
                  disabled={!dirty || saving}
                >
                  {saving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
                  Save
                </Button>
              </div>
            </div>
            )}
          </>
        )}
      </div>
    </>
  );
}
