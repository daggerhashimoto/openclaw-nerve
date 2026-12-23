import { useCallback, useEffect, useMemo, useState } from 'react';
import { leadSentence } from '@/features/attention/itemPresentation';
import { useBoardPoll } from '@/features/kanban/hooks/useBoardPoll';
import { BOARD_TASKS, taskReads } from '@/features/kanban/lib/boardReads';
import type { KanbanTask } from '@/features/kanban/types';
import { getSessionType } from '@/features/sessions/sessionKeys';
import type { TaskReview } from './needs';
import { approveTask, sendTaskBack } from './taskCall';

const isOf = (task: KanbanTask, sessionKey: string) => task.run?.childSessionKey === sessionKey || task.run?.sessionKey === sessionKey;

/** The task whose agent works in this chat, while its result waits for the operator. */
export function useTaskReview(sessionKey: string, active: boolean): TaskReview | null {
  // Only a chat that another one started can hold a task's run
  const possible = getSessionType(sessionKey) === 'subagent';
  const { rows, refresh } = useBoardPoll(taskReads, BOARD_TASKS, active && possible);
  const task = possible ? rows.find((row) => row.status === 'review' && isOf(row, sessionKey)) : undefined;

  const [result, setResult] = useState<{ of: string; words: string } | null>(null);
  const version = task && `${task.id} ${task.version}`;
  const id = task?.id;
  useEffect(() => {
    if (!id || !version) return;
    const request = new AbortController();
    fetch(`/api/kanban/tasks/${encodeURIComponent(id)}`, { signal: request.signal, cache: 'no-store' })
      .then(async (answer) => (answer.ok ? await answer.json() as KanbanTask : null))
      .then((full) => { if (full?.result) setResult({ of: version, words: leadSentence(full.result) }); })
      .catch(() => {
        // The call can be made without its first words
      });
    return () => request.abort();
  }, [id, version]);

  const done = useCallback(async (call: Promise<string | null>) => {
    const refused = await call;
    await refresh({ silent: true });
    return refused;
  }, [refresh]);
  const words = result && result.of === version ? result.words : undefined;
  return useMemo(() => (task ? {
    id: task.id,
    words,
    approve: () => done(approveTask(task)),
    sendBack: (note: string) => done(sendTaskBack(task, note)),
  } : null), [task, words, done]);
}
