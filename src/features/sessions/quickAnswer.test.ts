import { describe, expect, it, vi } from 'vitest';
import { applyRequested, EMPTY_QUESTIONS_STATE, type QuestionItem, type QuestionPrompt, type QuestionsState } from '@/features/questions/questionModel';
import type { QuestionsApi } from '@/features/questions/useQuestions';
import { answerQuickly, isQuickQuestion, quickQuestions } from './quickAnswer';

const QUESTION: QuestionItem = {
  questionId: 'q', header: '', question: 'Which one?', options: [{ label: 'This' }, { label: 'That', value: 'that-one' }],
};
const prompt = (rest: Partial<QuestionPrompt> = {}): QuestionPrompt => ({
  id: 'p', questions: [QUESTION], sessionKey: 'agent:scout:subagent:a', createdAtMs: 1, expiresAtMs: 9e15, status: 'pending', ...rest,
});
const holding = (...prompts: QuestionPrompt[]): QuestionsState => prompts.reduce(applyRequested, EMPTY_QUESTIONS_STATE);

describe('isQuickQuestion', () => {
  it.each<[string, Partial<QuestionItem>, boolean]>([
    ['one answer of two', {}, true],
    ['one answer of four', { options: [1, 2, 3, 4].map((n) => ({ label: `${n}` })) }, true],
    ['five options', { options: [1, 2, 3, 4, 5].map((n) => ({ label: `${n}` })) }, false],
    ['several answers', { multiSelect: true }, false],
    ['no options', { options: [] }, false],
    ['a hidden answer', { isSecret: true }, false],
  ])('%s: %#', (_, rest, quick) => {
    expect(isQuickQuestion(prompt({ questions: [{ ...QUESTION, ...rest }] }))).toBe(quick);
  });

  it('is not one with several parts, or once it ended', () => {
    expect(isQuickQuestion(prompt({ questions: [QUESTION, { ...QUESTION, questionId: 'r' }] }))).toBe(false);
    expect(isQuickQuestion(prompt({ status: 'answered' }))).toBe(false);
  });
});

describe('quickQuestions', () => {
  it('puts the oldest waiting question under its chat, and none when that one is not simple', () => {
    const later = prompt({ id: 'later', createdAtMs: 5 });
    expect(quickQuestions(holding(later, prompt()), () => true).get('agent:scout:subagent:a')?.id).toBe('p');
    const hard = prompt({ questions: [{ ...QUESTION, multiSelect: true }] });
    expect(quickQuestions(holding(hard, later), () => true).size).toBe(0);
  });

  it('shows a question once, under the chat that is in the list', () => {
    const shared = prompt({ requesterSessionKey: 'agent:atlas:main' });
    expect([...quickQuestions(holding(shared), () => true).keys()]).toEqual(['agent:scout:subagent:a']);
    expect([...quickQuestions(holding(shared), (key) => key === 'agent:atlas:main').keys()]).toEqual(['agent:atlas:main']);
  });

  it('leaves out a question that names no chat', () => {
    expect(quickQuestions(holding(prompt({ sessionKey: undefined })), () => true).size).toBe(0);
  });
});

describe('answerQuickly', () => {
  function api(state: QuestionsState) {
    const calls: string[] = [];
    const questions = {
      state,
      toggleOption: vi.fn((_: string, __: string, value: string) => { calls.push(`pick ${value}`); }),
      submit: vi.fn(async () => { calls.push('send'); return true; }),
    } as unknown as QuestionsApi;
    return { calls, questions };
  }

  it('picks the option by its value, then sends', async () => {
    const { calls, questions } = api(holding(prompt()));
    await answerQuickly(questions, prompt(), QUESTION.options[1]);
    expect(calls).toEqual(['pick that-one', 'send']);
  });

  it('does not take back what is already picked, and replaces what was typed', async () => {
    const state = holding(prompt());
    const with_ = (selected: string[], freeText: string) => ({ ...state, drafts: { p: { q: { selected, freeText } } } });
    const picked = api(with_(['This'], ''));
    await answerQuickly(picked.questions, prompt(), QUESTION.options[0]);
    expect(picked.calls).toEqual(['send']);
    const typed = api(with_([], 'something else'));
    await answerQuickly(typed.questions, prompt(), QUESTION.options[0]);
    expect(typed.calls).toEqual(['pick This', 'send']);
  });
});
