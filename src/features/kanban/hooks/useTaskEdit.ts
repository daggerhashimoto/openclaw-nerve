import { useCallback, useRef } from 'react';
import type { KanbanTask } from '../types';
import { TaskRequestError, type UpdateTaskPayload } from '../lib/taskRequests';

type Change = Omit<UpdateTaskPayload, 'version' | 'creationId'>;

export type EditResult =
  | { result: 'saved'; task: KanbanTask }
  /** Somebody else changed the same thing. `latest` is what stands there now. */
  | { result: 'clash'; latest: KanbanTask }
  | { result: 'failed'; words: string };

/** Another change can come between two tries. After this many it is said instead of tried again. */
const MOST_TRIES = 4;

/**
 * Saves one thing about a task. When somebody changed something else meanwhile, it is saved on top of that;
 * when they changed the same thing, nothing is written and the caller keeps what was typed beside what
 * stands there now. `clashes` compares with what the change was made from. It is asked before the first try
 * too: the page may have read the other change while one was typing, and then the server sees no conflict.
 */
export function useTaskEdit(update: (id: string, payload: UpdateTaskPayload) => Promise<KanbanTask>, keep: (task: KanbanTask) => void) {
  // One after the other: the second save needs the version the first one returned
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const newest = useRef<KanbanTask | null>(null);

  return useCallback((task: KanbanTask, changeOf: (latest: KanbanTask) => Change, clashes: (latest: KanbanTask) => boolean = () => false): Promise<EditResult> => {
    const run = queue.current.then(async (): Promise<EditResult> => {
      const last = newest.current;
      let base = last && last.id === task.id && last.creationId === task.creationId && last.version > task.version ? last : task;
      if (clashes(base)) return { result: 'clash', latest: base };
      for (let tries = 1; ; tries += 1) {
        try {
          const saved = await update(task.id, { ...changeOf(base), version: base.version, creationId: task.creationId ?? null });
          newest.current = saved;
          keep(saved);
          return { result: 'saved', task: saved };
        } catch (err) {
          const latest = err instanceof TaskRequestError && err.code === 'version_conflict' ? err.latest : undefined;
          if (!latest || tries === MOST_TRIES) return { result: 'failed', words: err instanceof Error ? err.message : 'Save failed' };
          if (latest.creationId !== task.creationId) return { result: 'failed', words: 'This task was replaced by another one, so nothing was saved.' };
          keep(latest);
          newest.current = latest;
          if (clashes(latest)) return { result: 'clash', latest };
          base = latest;
        }
      }
    });
    queue.current = run.catch(() => undefined);
    return run;
  }, [update, keep]);
}
