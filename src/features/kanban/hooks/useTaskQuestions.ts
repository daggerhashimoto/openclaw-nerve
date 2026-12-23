import { useMemo } from 'react';
import { useAskedQuestions } from '@/features/questions/QuestionsContext';
import { pendingForSession, sessionsAwaitingAnswer, type QuestionPrompt } from '@/features/questions/questionModel';
import { usePanelSignals } from '@/features/workspace/panel/signals';
import type { ShownTask } from '../lib/taskState';

const NONE: QuestionPrompt[] = [];
const NOBODY: Readonly<Record<string, boolean>> = {};

/** The chat in which a task's agent works now. */
export function runningChat(task: ShownTask): string | undefined {
  return task.run?.status === 'running' && !task.pending ? task.run.childSessionKey : undefined;
}

/** The questions a task's run waits for, oldest first. They stay while the line is down. */
export function useTaskQuestions(task: ShownTask): QuestionPrompt[] {
  const known = useAskedQuestions()?.known;
  const key = runningChat(task);
  if (!known || !key) return NONE;
  // A question that names no chat belongs to every one of them, and so to no card
  return pendingForSession({ prompts: known }, key).filter((prompt) => prompt.sessionKey);
}

/** Whether a task's run is held by a command that waits for an OK. Its chat has the command. */
export function useWaitsForOk(task: ShownTask): boolean {
  const { approvals } = usePanelSignals();
  const key = runningChat(task);
  return Boolean(key && approvals?.includes(key));
}

/** The chats that wait for an answer, for a whole list of tasks at once. */
export function useAskingChats(): Readonly<Record<string, boolean>> {
  const known = useAskedQuestions()?.known;
  return useMemo(() => (known ? sessionsAwaitingAnswer({ prompts: known }) : NOBODY), [known]);
}
