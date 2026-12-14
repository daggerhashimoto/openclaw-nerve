import { RUN_WORD, RUN_WORD_CLASS } from '../tone';
import type { KanbanTask, TaskRunLink } from '../types';

/** The agent finishing its run does not mean the operator accepted the work. */
export function TaskRunLabel({ task, status }: { task: KanbanTask; status: TaskRunLink['status'] }) {
  const word = RUN_WORD[status];
  return (
    <span className={RUN_WORD_CLASS[status]}>
      {task.run?.resultUnavailable ? 'Result unavailable' : task.status === 'review' && status === 'done' ? (
        <>
          <span className="task-run-default">{word}</span>
          <span className="task-run-review hidden">Run finished · Awaiting review</span>
        </>
      ) : word}
    </span>
  );
}
