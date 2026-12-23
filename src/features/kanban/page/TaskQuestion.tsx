/**
 * The question a task's agent waits with, on the task's page. Everything about answering is in
 * features/questions; this file is the one place where the page meets it.
 */
import { QuestionDock } from '@/features/questions/QuestionDock';
import { useQuestionsContext } from '@/features/questions/QuestionsContext';
import type { QuestionPrompt } from '@/features/questions/questionModel';

export function TaskQuestion({ prompts, agentName }: { prompts: QuestionPrompt[]; agentName: string }) {
  const questions = useQuestionsContext();
  if (!questions) return null;
  const { state } = questions;
  return (
    <QuestionDock
      prompts={prompts}
      drafts={state.drafts}
      steps={state.steps}
      submitting={state.submitting}
      errors={state.errors}
      notices={state.notices}
      onToggleOption={questions.toggleOption}
      onFreeText={questions.setFreeText}
      onStep={questions.setStep}
      onSubmit={(id) => void questions.submit(id)}
      onSkip={(id) => void questions.skip(id)}
      onDismissNotice={questions.dismissNotice}
      agentName={agentName}
      disabled={questions.canResolve === false}
    />
  );
}
