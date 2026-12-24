import { useMemo } from 'react';
import { leadSentence } from '@/features/attention/itemPresentation';
import { useTaskBoard } from '@/features/kanban/hooks/useTaskBoard';
import { useTaskDetails } from '@/features/kanban/hooks/useTaskDetails';
import type { KanbanTask } from '@/features/kanban/types';
import { getSessionType } from '@/features/sessions/sessionKeys';
import type { ToastMessage } from '@/hooks/useToast';
import type { TaskReview } from './needs';

const isOf = ({ run }: KanbanTask, sessionKey: string) => run?.childSessionKey === sessionKey || run?.sessionKey === sessionKey;

/**
 * The task whose agent works in this chat, while its result waits for the operator. What the two
 * answers do, with their toast and their Undo, is the board's.
 */
export function useTaskReview(sessionKey: string, active: boolean, tell: (message: ToastMessage) => void): TaskReview | null {
  // Only a chat that another one started can hold a task's run
  const possible = active && getSessionType(sessionKey) === 'subagent';
  const { rows, moves } = useTaskBoard({ active: possible, tell });
  const row = possible ? rows.find((task) => task.status === 'review' && isOf(task, sessionKey)) : undefined;
  const { task: full } = useTaskDetails(row?.id ?? null, row);
  const result = full?.id === row?.id ? full?.result : undefined;
  const { approve, sendBack } = moves;
  return useMemo(() => (row ? {
    id: row.id,
    words: result?.trim() ? leadSentence(result) : undefined,
    approve: () => approve(row),
    sendBack: (note: string) => sendBack(row, note),
  } : null), [row, result, approve, sendBack]);
}
