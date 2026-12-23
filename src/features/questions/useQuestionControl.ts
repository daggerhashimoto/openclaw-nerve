import { useState } from 'react';
import {
  canSubmitPrompt,
  firstUnansweredIndex,
  isQuestionAnswered,
  optionValue,
  setFreeText,
  type QuestionDraft,
  type QuestionItem,
  type QuestionPrompt,
} from './questionModel';
import { useQuestionsContext } from './QuestionsContext';

const EMPTY_DRAFT: QuestionDraft = { selected: [], freeText: '' };

export interface QuestionControlOptions {
  /** The request on show, when somebody else keeps it. Without it the control keeps its own. */
  selectedId?: string;
  onSelect?: (id: string) => void;
  /** Nothing can be sent now: no connection, or no right to answer. */
  disabled?: boolean;
}

/** One question on show, with everything that can be done about it. Its data and rules are `useQuestions`'. */
export interface QuestionControl {
  prompt: QuestionPrompt;
  question: QuestionItem;
  draft: QuestionDraft;
  /** The place of this question in its request, from 0, and how many there are. */
  at: number;
  count: number;
  busy: boolean;
  /** Why the last try was refused. */
  error: string | null;
  /** Something to know before sending, such as "Your message picked an answer." */
  notice: string | null;
  /** This question has an answer. */
  answered: boolean;
  /** Questions of the request that still have none. */
  missing: number;
  /** The words of the main button. */
  mainLabel: 'Next' | 'Submit answer';
  /** The line is down and the question is shown as it was. Its own answer can be written on all the same. */
  cut: boolean;
  /** The own answer takes words now. */
  writable: boolean;
  /** Pick an option by its place, from 1. A single answer goes on to the next question by itself. */
  pick: (number: number, byKey?: boolean) => void;
  write: (text: string) => void;
  /** Speech for this question: it joins the own answer and stands to be checked. False when it cannot. */
  hear: (text: string) => boolean;
  goTo: (at: number) => void;
  /** The main button: on to the next question, or out with the answer. `typed` is what a field holds that has not told yet. */
  next: (typed?: string) => void;
  skip: () => void;
  /** Several requests wait in the same place. */
  requests: { at: number; count: number; show: (at: number) => void };
}

/** Which question a press answers, for `data-stands`: the next one of a request stands where the last one did. */
export function questionStands({ prompt, question }: Pick<QuestionControl, 'prompt' | 'question'>): string {
  return `question ${prompt.id} ${question.questionId}`;
}

/** Drives the requests that wait in one place (a chat, a task), the first one when none was picked. */
export function useQuestionControl(prompts: readonly QuestionPrompt[], { selectedId, onSelect, disabled = false }: QuestionControlOptions = {}): QuestionControl | null {
  const api = useQuestionsContext();
  const [ownId, setOwnId] = useState<string>();
  const place = Math.max(0, prompts.findIndex(({ id }) => id === (selectedId ?? ownId)));
  const prompt = prompts[place];
  if (!api || !prompt) return null;

  const { state } = api;
  const { id } = prompt;
  // While the line is down the store holds what was written apart, until the question is back
  const kept = state.kept?.[id];
  const drafts = state.drafts[id] ?? kept?.drafts;
  const at = Math.min(state.steps[id] ?? kept?.step ?? 0, prompt.questions.length - 1);
  const question = prompt.questions[at];
  const draft = drafts?.[question.questionId] ?? EMPTY_DRAFT;
  const count = prompt.questions.length;
  const last = at === count - 1;
  const busy = disabled || Boolean(state.submitting[id]);
  const cut = state.prompts[id]?.status !== 'pending';
  // Private words are never kept, so without the line there is nowhere to put them
  const writable = api.canResolve !== false && !state.submitting[id] && !(cut && question.isSecret);
  const answered = isQuestionAnswered(question, draft);
  const notice = state.notices[id] ?? null;
  const goTo = (to: number) => {
    if (notice) api.dismissNotice(id);
    api.setStep(id, to);
  };

  return {
    prompt, question, draft, at, count, busy, answered, notice, goTo, cut, writable,
    error: state.errors[id] ?? null,
    missing: prompt.questions.filter((q) => !isQuestionAnswered(q, drafts?.[q.questionId])).length,
    mainLabel: last ? 'Submit answer' : 'Next',
    pick(number, byKey) {
      const option = question.options[number - 1];
      if (!option || busy) return;
      const value = optionValue(option);
      if (notice) api.dismissNotice(id);
      if (byKey) api.toggleOption(id, question.questionId, value, true);
      else api.toggleOption(id, question.questionId, value);
      if (!question.multiSelect && !last) api.setStep(id, at + 1);
    },
    write(text) {
      if (notice) api.dismissNotice(id);
      api.setFreeText(id, question.questionId, text);
    },
    next(typed) {
      if (busy) return;
      const told = typed === undefined || typed === draft.freeText;
      if (!told) api.setFreeText(id, question.questionId, typed);
      if (api.readTyped(id)) return;
      const now = told ? drafts : { ...drafts, [question.questionId]: setFreeText(question, draft, typed) };
      if (!last) {
        if (isQuestionAnswered(question, now?.[question.questionId])) goTo(at + 1);
      } else if (canSubmitPrompt(prompt, now)) {
        void api.submit(id);
      } else {
        const missing = firstUnansweredIndex(prompt, now);
        if (missing !== at) goTo(missing);
      }
    },
    hear: (text) => !busy && api.hear(id, text),
    skip() {
      if (!busy) void api.skip(id);
    },
    requests: {
      at: place,
      count: prompts.length,
      show(to) {
        const next = prompts[to]?.id;
        if (next) (onSelect ?? setOwnId)(next);
      },
    },
  };
}
