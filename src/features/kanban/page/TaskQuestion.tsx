import { QuestionForm, QuestionPlace, QuestionTimeLeft, WaitingArrows } from '@/features/questions/QuestionControls';
import type { QuestionPrompt } from '@/features/questions/questionModel';
import { useQuestionsContext } from '@/features/questions/QuestionsContext';
import { useQuestionControl } from '@/features/questions/useQuestionControl';
import { useChanges } from '@/features/workspace/panel';

/** The question a task's agent waits with, on the task's page. Everything about answering is in features/questions. */
export function TaskQuestion({ prompts }: { prompts: QuestionPrompt[] }) {
  const questions = useQuestionsContext();
  const held = Boolean(useChanges()['aria-disabled']);
  const control = useQuestionControl(prompts, { disabled: held || questions?.canResolve === false });
  if (!control) return null;
  const { question, prompt, requests } = control;
  return (
    <QuestionForm control={control} stacked>
      <div className="task-question">
        <p className="task-asked"><QuestionPlace control={control} />{question.question}</p>
        <QuestionTimeLeft control={control} />
        <WaitingArrows {...requests} what="question" />
        {prompt.message && <p className="type-small">{prompt.message}</p>}
      </div>
    </QuestionForm>
  );
}
