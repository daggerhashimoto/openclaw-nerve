import { useCallback, useEffect, useState } from 'react';
import type { KanbanTask } from '../types';
import { BOARD_TIMEOUT_MS } from '../lib/boardReads';
import { taskRequests } from '../lib/taskRequests';

export interface TaskDetails {
  /** The last full copy, also while a newer one loads. Null until the first one is here. */
  task: KanbanTask | null;
  /** The task with this id was deleted and another one took its place, whose details are on their way. */
  replaced: boolean;
  /** Why the newest copy could not be read. */
  error: string | null;
  retry: () => void;
  /** Takes what a request returned, unless a newer copy is here already. */
  keep: (task: KanbanTask) => void;
}

/**
 * One task in full. The board's rows are summaries: they leave the description, the result and the
 * notes out, so nothing is ever filled in from one. A row only says that there is a newer version,
 * and this reads it. `returned` is what the last move of this task gave back, in full.
 */
export function useTaskDetails(id: string | null, row: KanbanTask | undefined, returned?: KanbanTask): TaskDetails {
  const [full, setFull] = useState<KanbanTask | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [shownId, setShownId] = useState(id);
  if (shownId !== id) {
    setShownId(id);
    setFull(null);
    setError(null);
  }
  const task = shownId === id ? full : null;
  // A new task can take an old one's id, and then counts its versions from the start
  const replaced = Boolean(row && task && row.creationId !== task.creationId);
  const newer = Boolean(row && (!task || replaced || row.version > task.version));
  if (row && !row.summary && newer) setFull(row);
  else if (returned && task && returned.id === task.id && returned.creationId === task.creationId && returned.version > task.version) setFull(returned);

  const wanted = id !== null && (!task || newer) ? id : null;
  const version = row?.version;
  const creationId = row?.creationId;
  useEffect(() => {
    if (!wanted) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error('Timed out')), BOARD_TIMEOUT_MS);
    let stale = false;
    taskRequests.read(wanted, controller.signal)
      .then((read) => {
        if (stale) return;
        // An answer from before the change the row already shows
        if (read.id !== wanted || read.summary || read.version < (version ?? 0)
          || (version !== undefined && read.creationId !== creationId)) throw new Error('Task changed');
        setError(null);
        setFull((current) => (current && current.id === read.id && current.creationId === read.creationId && current.version > read.version ? current : read));
      })
      .catch((err: unknown) => {
        if (stale) return;
        const gone = err instanceof Error && 'status' in err && err.status === 404;
        setError(gone ? 'Task no longer exists' : err instanceof Error ? err.message : 'Could not load task');
      })
      .finally(() => clearTimeout(timeout));
    return () => {
      stale = true;
      clearTimeout(timeout);
      controller.abort();
    };
  }, [wanted, version, creationId, attempt]);

  const retry = useCallback(() => {
    setError(null);
    setAttempt((n) => n + 1);
  }, []);
  const keep = useCallback((next: KanbanTask) => {
    setFull((current) => (current?.id === next.id && current.creationId === next.creationId && next.version >= current.version ? next : current));
  }, []);

  return { task, replaced, error: wanted ? error : null, retry, keep };
}
