import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Transcript } from '@/features/chat/transcript/Transcript';
import type { ChatMsg } from '@/features/chat/types';
import { EMPTY_QUESTIONS_STATE, applyRequested, applyResolved, parseQuestionRecord, type QuestionPrompt } from './questionModel';
import { questionSummaryText, withQuestionSummaries } from './questionSummaryRows';
import { lifestyleRecord } from './testFixtures';

describe('question summaries in the transcript', () => {
  const showSummary = (prompt: QuestionPrompt) => render(<Transcript messages={withQuestionSummaries([], [prompt])} env={{ agentName: 'Scout' }} />);
  const ended = (status: 'answered' | 'cancelled' | 'expired', at: number) => {
    let s = applyRequested(EMPTY_QUESTIONS_STATE, parseQuestionRecord(lifestyleRecord())!);
    s = applyResolved(s, {
      id: 'q-1',
      status,
      ...(status === 'answered'
        ? { answers: { use_moment: ['Evenings'], glance_job: ['Weather', 'commute_time'], tuna_identity: ['Yellowfin'] } }
        : {}),
    }, at);
    return s.prompts['q-1'];
  };

  it('lists each question beside its answer, in option labels', () => {
    showSummary(ended('answered', 5_000));
    expect(screen.getByText(/When will you use this most\?/)).toBeInTheDocument();
    expect(screen.getByText('Weather, Commute')).toBeInTheDocument();
    expect(screen.getByText('Yellowfin')).toBeInTheDocument();
  });

  it('omits private answers from displayed and serialized summary rows', () => {
    const prompt = parseQuestionRecord(lifestyleRecord({ questions: [
      { questionId: 'code', question: 'Enter your code', isSecret: true, options: [] },
    ] }))!;
    const s = applyResolved(applyRequested(EMPTY_QUESTIONS_STATE, prompt), {
      id: prompt.id, status: 'answered', answers: { code: ['private-example'] },
    }, 5000);
    const resolved = s.prompts[prompt.id];
    showSummary(resolved);
    expect(screen.getByText('Hidden')).toBeInTheDocument();
    expect(JSON.stringify(withQuestionSummaries([], [resolved]))).not.toContain('private-example');
  });

  it('shows a recommended answer by its label, without the suffix', () => {
    let s = applyRequested(EMPTY_QUESTIONS_STATE, parseQuestionRecord(lifestyleRecord())!);
    s = applyResolved(s, { id: 'q-1', status: 'answered', answers: { use_moment: ['Mornings (Recommended)'], glance_job: ['Weather'], tuna_identity: ['Skipjack'] } }, 5_000);
    showSummary(s.prompts['q-1']);
    expect(screen.getByText('Mornings')).toBeInTheDocument();
  });

  it('says of each skipped question that it was not answered', () => {
    showSummary(ended('cancelled', 5_000));
    expect(screen.getAllByText(/not answered/)).toHaveLength(3);
  });

  it('places a summary where the prompt ended', () => {
    const row = (text: string, t: number): ChatMsg => ({ role: 'assistant', html: text, rawText: text, timestamp: new Date(t) });
    const merged = withQuestionSummaries([row('a', 1_000), row('b', 9_000)], [ended('answered', 5_000)]);
    expect(merged.map((m) => m.questionSummary ? 'summary' : m.rawText)).toEqual(['a', 'summary', 'b']);
    const atEnd = withQuestionSummaries([row('a', 1_000)], [ended('expired', 5_000)]);
    expect(atEnd[1].questionSummary?.status).toBe('expired');
    expect(atEnd[1].msgId).toBe('question-q-1');
  });

  it('has the same words for search and copy', () => {
    const prompt = ended('answered', 5_000);
    expect(questionSummaryText(prompt)).toContain('What should a glance tell you? Weather, Commute');
  });
});
