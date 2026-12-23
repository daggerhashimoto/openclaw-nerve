import { describe, expect, it } from 'vitest';
import {
  EMPTY_QUESTIONS_STATE,
  applyPendingList,
  applyRequested,
  applyResolved,
  leftForSession,
  parseQuestionRecord,
  readTypedAnswer,
  setFreeText,
  setSubmitting,
  suspendPending,
  takeLeft,
  toggleOption,
  updateDraft,
  type QuestionPrompt,
  type QuestionsState,
} from './questionModel';

const CHAT = 'agent:ada:main';

const record = (questions: Record<string, unknown>[], more: Record<string, unknown> = {}): QuestionPrompt => parseQuestionRecord({
  id: 'q', sessionKey: CHAT, createdAtMs: 1_000, expiresAtMs: 901_000, questions, ...more,
})!;
const size = { questionId: 'size', question: 'How big?', options: [{ label: 'Small' }, { label: 'Large' }] };
const extras = { questionId: 'extras', question: 'What else?', multiSelect: true, options: [{ label: 'Lid' }, { label: 'Straw' }, { label: 'Tray' }] };
const code = { questionId: 'code', question: 'The code?', isSecret: true, options: [] };

const typed = (freeText: string, selected: string[] = []) => ({ selected, freeText });

describe('readTypedAnswer', () => {
  it('leaves words alone that only say what they say', () => {
    const prompt = record([size]);
    for (const words of ['Medium, with a lid', '1.5 litres', '3', 'size matters']) {
      expect(readTypedAnswer(prompt, { size: typed(words) }, 0), words).toBeNull();
    }
    expect(readTypedAnswer(prompt, { size: typed('  ') }, 0)).toBeNull();
    expect(readTypedAnswer(prompt, undefined, 0)).toBeNull();
  });

  it('turns an option’s number or label into that pick', () => {
    const prompt = record([size]);
    expect(readTypedAnswer(prompt, { size: typed('2') }, 0)?.drafts.size).toEqual(typed('', ['Large']));
    expect(readTypedAnswer(prompt, { size: typed('small') }, 0)?.drafts.size).toEqual(typed('', ['Small']));
  });

  it('adds what is typed to what is picked when several answers are allowed', () => {
    const prompt = record([extras]);
    const read = readTypedAnswer(prompt, { extras: typed('3, a napkin', ['Lid']) }, 0);
    expect(read?.drafts.extras).toEqual(typed('a napkin', ['Lid', 'Tray']));
    expect(readTypedAnswer(prompt, { extras: typed('a napkin', ['Lid']) }, 0)).toBeNull();
  });

  it('spreads lines over the questions they name, and leaves none of them behind', () => {
    const prompt = record([size, extras]);
    const read = readTypedAnswer(prompt, { size: typed('extras: 1, 2'), extras: typed('') }, 0);
    expect(read?.filled).toEqual(['extras']);
    expect(read?.drafts).toEqual({ size: typed(''), extras: typed('', ['Lid', 'Straw']) });
  });

  it('never reads a private answer', () => {
    expect(readTypedAnswer(record([code]), { code: typed('1') }, 0)).toBeNull();
  });
});

describe('words written for a question that is over', () => {
  const asked = (prompt: QuestionPrompt) => applyRequested(EMPTY_QUESTIONS_STATE, prompt);
  const write = (state: QuestionsState, field: string, text: string) => {
    const question = state.prompts.q.questions.find(({ questionId }) => questionId === field)!;
    return updateDraft(state, 'q', field, setFreeText(question, state.drafts.q[field], text));
  };

  it('stay for its chat when it is answered elsewhere or runs out', () => {
    for (const event of [{ id: 'q', status: 'answered' as const }, { id: 'q', status: 'local-expiry' as const }]) {
      const over = applyResolved(write(asked(record([size])), 'size', 'Medium'), event, 5_000);
      expect(leftForSession(over, CHAT)).toEqual([{ id: 'q', text: 'Medium' }]);
      expect(leftForSession(over, 'agent:bob:main')).toEqual([]);
      expect(leftForSession(takeLeft(over, 'q'), CHAT)).toEqual([]);
    }
  });

  it('do not come back after they were sent', () => {
    const sending = setSubmitting(write(asked(record([size])), 'size', 'Medium'), 'q', true);
    expect(leftForSession(applyResolved(sending, { id: 'q', status: 'answered' }, 5_000), CHAT)).toEqual([]);
  });

  it('are only words: no pick, no default of the agent, no private answer', () => {
    const prompt = record([{ ...size, defaultAnswers: ['Whatever fits'] }, extras, code]);
    let state = asked(prompt);
    expect(state.drafts.q.size.freeText).toBe('Whatever fits');
    state = updateDraft(state, 'q', 'extras', toggleOption(prompt.questions[1], state.drafts.q.extras, 'Lid'));
    state = write(state, 'code', 'private-example');
    const over = applyResolved(state, { id: 'q', status: 'expired' }, 5_000);
    expect(leftForSession(over, CHAT)).toEqual([]);
    expect(JSON.stringify(over)).not.toContain('private-example');
  });

  it('stay when the question is gone after a dropped connection, and go back into it when it is not', () => {
    const prompt = record([size]);
    const cut = suspendPending(write(asked(prompt), 'size', 'Medium'), true);
    const back = applyPendingList(cut, [prompt], new Set(), 2_000);
    expect(back.drafts.q.size.freeText).toBe('Medium');
    expect(leftForSession(back, CHAT)).toEqual([]);

    expect(leftForSession(applyPendingList(cut, [], new Set(), 2_000), CHAT)).toEqual([{ id: 'q', text: 'Medium' }]);
    const reworded = record([{ ...size, question: 'How big, really?' }]);
    expect(leftForSession(applyPendingList(cut, [reworded], new Set(), 2_000), CHAT)).toEqual([{ id: 'q', text: 'Medium' }]);
  });

  it('are nobody else’s: another viewer finds none', () => {
    const over = applyResolved(write(asked(record([size])), 'size', 'Medium'), { id: 'q', status: 'expired' }, 5_000);
    const other = applyRequested(over, record([size], { id: 'p' }));
    expect(leftForSession(suspendPending(other, false), CHAT)).toEqual([]);
    expect(leftForSession(suspendPending(other, true), CHAT)).toHaveLength(1);
  });
});
