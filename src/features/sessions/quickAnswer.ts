import { optionValue, promptSessions, type QuestionOption, type QuestionPrompt, type QuestionsState } from '@/features/questions/questionModel';
import type { QuestionsApi } from '@/features/questions/useQuestions';

const MOST_ANSWERS = 4;

/** One part, one possible answer and up to four options: enough to be answered from the list. */
export function isQuickQuestion(prompt: QuestionPrompt): boolean {
  const [question, ...more] = prompt.questions;
  return prompt.status === 'pending' && more.length === 0 && Boolean(question)
    && !question.multiSelect && !question.isSecret
    && question.options.length > 0 && question.options.length <= MOST_ANSWERS;
}

/**
 * The question to show under each chat's row: the oldest one that waits in it, when it is simple. A
 * question that two chats show stands under the one whose agent asked, if that is in the list.
 */
export function quickQuestions(state: Pick<QuestionsState, 'prompts'>, listed: (key: string) => boolean): ReadonlyMap<string, QuestionPrompt> {
  const oldest = new Map<string, QuestionPrompt>();
  const waiting = Object.values(state.prompts)
    .filter((prompt) => prompt.status === 'pending')
    .sort((a, b) => a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id));
  for (const prompt of waiting) {
    const key = promptSessions(prompt).find(listed);
    if (key && !oldest.has(key)) oldest.set(key, prompt);
  }
  return new Map([...oldest].filter(([, prompt]) => isQuickQuestion(prompt)));
}

/** Sends one option as the answer, whatever was picked or typed for this question elsewhere before. */
export function answerQuickly(questions: QuestionsApi, prompt: QuestionPrompt, option: QuestionOption): Promise<boolean> {
  const { questionId } = prompt.questions[0];
  const value = optionValue(option);
  const draft = questions.state.drafts[prompt.id]?.[questionId];
  const picked = draft?.selected.length === 1 && draft.selected[0] === value && !draft.freeText.trim();
  // Picking it a second time would take it back
  if (!picked) questions.toggleOption(prompt.id, questionId, value);
  return questions.submit(prompt.id);
}
