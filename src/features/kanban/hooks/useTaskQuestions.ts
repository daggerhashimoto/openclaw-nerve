import { useQuestionsContext } from '@/features/questions/QuestionsContext';
import { pendingForSession, type QuestionPrompt } from '@/features/questions/questionModel';
import type { ShownTask } from '../lib/taskState';

const NONE: QuestionPrompt[] = [];

/** The questions a task's run waits for, oldest first. */
export function useTaskQuestions(task: ShownTask): QuestionPrompt[] {
  const questions = useQuestionsContext();
  const key = task.run?.status === 'running' && !task.pending ? task.run.childSessionKey : undefined;
  if (!questions || !key) return NONE;
  // A question that names no chat belongs to every one of them, and so to no card
  return pendingForSession(questions.state, key).filter((prompt) => prompt.sessionKey);
}
