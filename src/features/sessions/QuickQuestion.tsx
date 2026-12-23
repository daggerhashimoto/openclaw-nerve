import type { CSSProperties } from 'react';
import { NumberKey } from '@/components/ui/Options';
import type { QuestionsApi } from '@/features/questions/useQuestions';
import type { QuestionPrompt } from '@/features/questions/questionModel';
import { useChanges } from '@/features/workspace/panel/panelContext';
import { answerQuickly } from './quickAnswer';

interface QuickQuestionProps {
  prompt: QuestionPrompt;
  questions: QuestionsApi;
  /** Who asks, for screen readers. */
  agentName: string;
  /** How far in the chat's row stands. */
  level: number;
}

/** A simple question, answered under its row: pressing an answer sends it. */
export function QuickQuestion({ prompt, questions, agentName, level }: QuickQuestionProps) {
  const changes = useChanges();
  const [question] = prompt.questions;
  const sending = Boolean(questions.state.submitting[prompt.id]);
  const error = questions.state.errors[prompt.id];
  return (
    <div role="group" aria-label={`${agentName} asks: ${question.question}`} aria-busy={sending || undefined} data-stands={`question ${prompt.id}`} className="quick-question" style={{ '--row-level': level } as CSSProperties}>
      <p className="type-card quick-question-asked leading-[1.4rem]">{question.question}</p>
      {question.options.map((option, index) => (
        <button
          key={option.value ?? option.label}
          type="button"
          className="quick-answer focus-inside"
          title={option.description}
          disabled={sending}
          {...changes}
          onClick={() => void answerQuickly(questions, prompt, option)}
        >
          <NumberKey>{index + 1}</NumberKey>
          <span>{option.label}</span>
        </button>
      ))}
      {error && <p role="alert" className="type-small quick-question-error">{error}</p>}
    </div>
  );
}
