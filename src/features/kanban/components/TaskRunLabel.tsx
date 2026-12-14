import { RUN_WORD, RUN_WORD_CLASS } from '../tone';
import type { KanbanTask, TaskRunLink } from '../types';

/** The agent finishing its run does not mean the operator accepted the work. */
export function TaskRunLabel({ task, status }: { task: KanbanTask; status: TaskRunLink['status'] }) {
  const word = task.run?.resultUnavailable ? 'Result unavailable'
    : task.status === 'review' && status === 'done' ? 'Run finished · Awaiting review'
    : RUN_WORD[status];
  return <span className={RUN_WORD_CLASS[status]}>{word}</span>;
}
