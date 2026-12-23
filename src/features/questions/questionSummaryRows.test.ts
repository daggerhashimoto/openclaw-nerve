import { describe, expect, it } from 'vitest';
import type { ChatMsg } from '@/features/chat/types';
import { EMPTY_QUESTIONS_STATE, applyRequested, applyResolved, outcomeWords, parseQuestionRecord } from './questionModel';
import { questionSummaryText, summaryAnswerText, withQuestionSummaries } from './questionSummaryRows';
import { lifestyleRecord } from './testFixtures';

function ended(status: 'answered' | 'cancelled' | 'expired', at: number, answers?: Record<string, string[]>, more: Record<string, unknown> = {}) {
  const asked = applyRequested(EMPTY_QUESTIONS_STATE, parseQuestionRecord(lifestyleRecord(more))!);
  return applyResolved(asked, { id: 'q-1', status, ...(answers ? { answers } : {}) }, at).prompts['q-1'];
}

describe('question summaries in the transcript', () => {
  it('has each question beside its answer, in the words of the options', () => {
    const prompt = ended('answered', 5_000, { use_moment: ['Mornings (Recommended)'], glance_job: ['Weather', 'commute_time'], tuna_identity: ['Yellowfin'] });
    expect(outcomeWords(prompt)).toBe('Answered 3 questions');
    expect(prompt.questions.map((_, index) => summaryAnswerText(prompt, index))).toEqual(['Mornings', 'Weather, Commute', 'Yellowfin']);
    expect(questionSummaryText(prompt)).toContain('What should a glance tell you? Weather, Commute');
  });

  it('leaves private answers out of the words and of the row', () => {
    const prompt = ended('answered', 5_000, { code: ['private-example'] }, {
      questions: [{ questionId: 'code', question: 'Enter your code', isSecret: true, options: [] }],
    });
    expect(summaryAnswerText(prompt, 0)).toBe('Hidden');
    expect(JSON.stringify(withQuestionSummaries([], [prompt]))).not.toContain('private-example');
  });

  it('says that a request was skipped', () => {
    const prompt = ended('cancelled', 5_000);
    expect(outcomeWords(prompt)).toBe('Skipped 3 questions');
    expect(prompt.questions.map((_, index) => summaryAnswerText(prompt, index))).toEqual([null, null, null]);
  });

  it('stands where the request ended', () => {
    const row = (text: string, at: number): ChatMsg => ({ role: 'assistant', html: text, rawText: text, timestamp: new Date(at) });
    const merged = withQuestionSummaries([row('a', 1_000), row('b', 9_000)], [ended('answered', 5_000)]);
    expect(merged.map((message) => (message.questionSummary ? 'summary' : message.rawText))).toEqual(['a', 'summary', 'b']);
    const last = withQuestionSummaries([row('a', 1_000)], [ended('expired', 5_000)]).at(-1);
    expect(last?.questionSummary?.status).toBe('expired');
    expect(last?.msgId).toBe('question-q-1');
  });
});
