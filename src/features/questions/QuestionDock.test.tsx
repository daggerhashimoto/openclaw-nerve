import { describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { QuestionDock } from './QuestionDock';
import { QuestionSummary } from './QuestionSummary';
import { withQuestionSummaries } from './questionSummaryRows';
import {
  EMPTY_QUESTIONS_STATE,
  applyRequested,
  applyResolved,
  parseQuestionRecord,
  pendingForSession,
  setFreeText,
  setStep,
  toggleOption,
  updateDraft,
  type QuestionsState,
} from './questionModel';
import { lifestyleRecord } from './testFixtures';
import type { ChatMsg } from '@/features/chat/types';

const SESSION = 'agent:lifestyle:main';

/** The dock on a live store, as App wires it, with Submit and Skip spied. */
function Harness({ onSubmit, onSkip, record = lifestyleRecord() }: { onSubmit: (id: string) => void; onSkip: (id: string) => void; record?: Record<string, unknown> }) {
  const [state, setState] = useState<QuestionsState>(() => applyRequested(EMPTY_QUESTIONS_STATE, parseQuestionRecord(record)!));
  const question = (promptId: string, questionId: string) => state.prompts[promptId].questions.find((q) => q.questionId === questionId)!;
  return (
    <QuestionDock
      prompts={pendingForSession(state, SESSION)}
      drafts={state.drafts}
      steps={state.steps}
      submitting={state.submitting}
      errors={state.errors}
      notices={state.notices}
      onToggleOption={(p, q, v) => setState((s) => updateDraft(s, p, q, toggleOption(question(p, q), s.drafts[p]?.[q], v)))}
      onFreeText={(p, q, t) => setState((s) => updateDraft(s, p, q, setFreeText(question(p, q), s.drafts[p]?.[q], t)))}
      onStep={(p, i) => setState((s) => setStep(s, p, i))}
      onSubmit={onSubmit}
      onSkip={onSkip}
      agentName="Lifestyle"
      now={() => 1_000}
    />
  );
}

describe('QuestionDock', () => {
  it('shows one question at a time with a stepper and advances on a single choice', () => {
    render(<Harness onSubmit={vi.fn()} onSkip={vi.fn()} />);
    expect(screen.getByRole('heading', { name: /When will you use this most/ })).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Questions' })).toBeInTheDocument();
    expect(screen.getByText('15:00 left')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: /Evenings/ }));
    // moved on to the multi-select question
    expect(screen.getByRole('heading', { name: /What should a glance tell you/ })).toBeInTheDocument();
    expect(screen.getByText('Choose any that apply.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Question 1: Use moment, answered' })).toBeInTheDocument();
  });

  it('toggles multi-select choices and takes free text', () => {
    render(<Harness onSubmit={vi.fn()} onSkip={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Question 2/ }));
    const weather = screen.getByRole('checkbox', { name: /Weather/ });
    const calendar = screen.getByRole('checkbox', { name: /Calendar/ });
    fireEvent.click(weather);
    fireEvent.click(calendar);
    expect(weather).toHaveAttribute('aria-checked', 'true');
    expect(calendar).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(weather);
    expect(weather).toHaveAttribute('aria-checked', 'false');
    fireEvent.change(screen.getByLabelText('Other'), { target: { value: 'Tides' } });
    expect(calendar).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByLabelText('Other')).toHaveValue('Tides');
  });

  it('picks options with number keys and continues with Ctrl+Enter', () => {
    const onSubmit = vi.fn();
    render(<Harness onSubmit={onSubmit} onSkip={vi.fn()} />);
    const dock = screen.getByRole('heading', { name: /When will you use/ }).closest('section')!;
    fireEvent.keyDown(dock, { key: '2' }); // Evenings, advances
    fireEvent.keyDown(dock, { key: '1' }); // Weather (multi: stays)
    fireEvent.keyDown(dock, { key: 'Enter', ctrlKey: true }); // next
    expect(screen.getByRole('heading', { name: /Which tuna/ })).toBeInTheDocument();
    fireEvent.keyDown(dock, { key: '1' }); // Skipjack
    fireEvent.keyDown(dock, { key: 'Enter', ctrlKey: true }); // submit
    expect(onSubmit).toHaveBeenCalledWith('q-1');
  });

  it('Submit on the last question jumps to an unanswered one instead of submitting', () => {
    const onSubmit = vi.fn();
    render(<Harness onSubmit={onSubmit} onSkip={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Question 3/ }));
    fireEvent.click(screen.getByRole('radio', { name: /Albacore/ }));
    expect(screen.getByText('2 still to answer')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { name: /When will you use/ })).toBeInTheDocument();
  });

  it('Skip declines the whole request', () => {
    const onSkip = vi.fn();
    render(<Harness onSubmit={vi.fn()} onSkip={onSkip} />);
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
    expect(onSkip).toHaveBeenCalledWith('q-1');
  });

  it('marks the recommended option with a badge instead of the label suffix', () => {
    render(<Harness onSubmit={vi.fn()} onSkip={vi.fn()} />);
    const mornings = screen.getByRole('radio', { name: /Mornings/ });
    expect(mornings).toHaveTextContent('Recommended');
    expect(mornings).not.toHaveTextContent('(Recommended)');
    expect(screen.getByRole('radio', { name: /Evenings/ })).not.toHaveTextContent('Recommended');
  });

  it('collapses to a slim row and opens again', () => {
    render(<Harness onSubmit={vi.fn()} onSkip={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Collapse the question' }));
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument();
    expect(screen.getByText('When will you use this most?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open the question' }));
    expect(screen.getByRole('radiogroup')).toBeInTheDocument();
  });

  it('Escape collapses it from the free-text field too, and the typed answer stays', () => {
    render(<Harness onSubmit={vi.fn()} onSkip={vi.fn()} />);
    const field = screen.getByPlaceholderText('Or write your own answer');
    fireEvent.change(field, { target: { value: 'After dinner' } });
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open the question' }));
    expect(screen.getByPlaceholderText('Or write your own answer')).toHaveValue('After dinner');
  });

  it('shows a rejected answer as an error', () => {
    const prompt = parseQuestionRecord(lifestyleRecord())!;
    render(
      <QuestionDock
        prompts={[prompt]}
        drafts={{}}
        steps={{}}
        submitting={{}}
        errors={{ 'q-1': "The answer was not accepted: question 'glance_job' requires an answer" }}
        notices={{ 'q-1': 'Your message is in the answer below. Check it, then submit.' }}
        onToggleOption={vi.fn()}
        onFreeText={vi.fn()}
        onStep={vi.fn()}
        onSubmit={vi.fn()}
        onSkip={vi.fn()}
        now={() => 1_000}
      />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent("question 'glance_job' requires an answer");
    expect(screen.getByRole('status')).toHaveTextContent('Your message is in the answer below');
  });

  it('fits the answer box to a message moved in from the composer, not only to typing', () => {
    // jsdom has no layout: a line of text is 20px tall, plus the box's padding
    Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', {
      configurable: true,
      get(this: HTMLTextAreaElement) { return this.value.split('\n').length * 20 + 16; },
    });
    try {
      const prompt = parseQuestionRecord(lifestyleRecord())!;
      const first = prompt.questions[0];
      const dock = (drafts: Record<string, Record<string, { selected: string[]; freeText: string }>>) => (
        <QuestionDock prompts={[prompt]} drafts={drafts} steps={{}} submitting={{}} errors={{}} notices={{}}
          onToggleOption={vi.fn()} onFreeText={vi.fn()} onStep={vi.fn()} onSubmit={vi.fn()} onSkip={vi.fn()} now={() => 1_000} />
      );
      const { rerender } = render(dock({}));

      // The composer's three lines land in the answer through the store, not through a keystroke here
      rerender(dock({ [prompt.id]: { [first.questionId]: { selected: [], freeText: 'After dinner\nOn the couch\nWith tea' } } }));

      expect(screen.getByPlaceholderText('Or write your own answer').style.height).toBe('76px');
    } finally {
      delete (HTMLTextAreaElement.prototype as { scrollHeight?: number }).scrollHeight;
    }
  });

  it('reports the selected request id to the composer and retains selection across reordering', () => {
    const first = parseQuestionRecord(lifestyleRecord())!;
    const second = { ...first, id: 'q-2' };
    const onSelectRequest = vi.fn();
    const view = (selectedId: string, prompts: typeof first[]) => (
      <QuestionDock prompts={prompts} drafts={{}} steps={{}} submitting={{}} errors={{}} notices={{}}
        selectedId={selectedId} onSelectRequest={onSelectRequest}
        onToggleOption={vi.fn()} onFreeText={vi.fn()} onStep={vi.fn()} onSubmit={vi.fn()} onSkip={vi.fn()} now={() => 1_000} />
    );
    const { rerender } = render(view(first.id, [first, second]));
    fireEvent.click(screen.getByRole('button', { name: 'Next question request' }));
    expect(onSelectRequest).toHaveBeenCalledWith(second.id);
    rerender(view(second.id, [second, first]));
    fireEvent.click(screen.getByRole('button', { name: 'Next question request' }));
    expect(onSelectRequest).toHaveBeenLastCalledWith(first.id);
  });

  it('renders nothing without a pending prompt', () => {
    const { container } = render(
      <QuestionDock prompts={[]} drafts={{}} steps={{}} submitting={{}} errors={{}} notices={{}}
        onToggleOption={vi.fn()} onFreeText={vi.fn()} onStep={vi.fn()} onSubmit={vi.fn()} onSkip={vi.fn()} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('caps mobile dock height and gives step chips and action buttons 44px mobile touch targets', () => {
    const prompt = parseQuestionRecord(lifestyleRecord())!;
    const { container } = render(
      <QuestionDock
        prompts={[prompt]}
        drafts={{}}
        steps={{ [prompt.id]: 0 }}
        submitting={{}}
        errors={{}}
        notices={{}}
        onToggleOption={vi.fn()}
        onFreeText={vi.fn()}
        onStep={vi.fn()}
        onSubmit={vi.fn()}
        onSkip={vi.fn()}
      />,
    );

    const section = container.querySelector('section.nerve-question-dock');
    expect(section).not.toBeNull();
    expect(section).toHaveClass('max-h-[45vh]');
    expect(section).not.toHaveClass('overflow-y-auto');

    const gutterPane = section?.querySelector('.nerve-question-pane');
    expect(gutterPane).not.toBeNull();
    const scrollContainer = section?.querySelector('.overflow-y-auto');
    expect(scrollContainer).not.toBeNull();
    expect(scrollContainer?.contains(gutterPane!)).toBe(false);

    const stepChip = screen.getByRole('button', { name: /Question 1/i });
    expect(stepChip).toHaveClass('max-sm:min-h-[44px]!');

    expect(screen.getByRole('button', { name: 'Skip' })).toHaveClass('max-sm:min-h-[44px]');
    expect(screen.getByRole('button', { name: 'Next' })).toHaveClass('max-sm:min-h-[44px]');
  });
});

describe('question summaries in the transcript', () => {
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
    render(<QuestionSummary prompt={ended('answered', 5_000)} />);
    expect(screen.getByText('Answered 3 questions')).toBeInTheDocument();
    expect(screen.getByText('When will you use this most?')).toBeInTheDocument();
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
    render(<QuestionSummary prompt={resolved} />);
    expect(screen.getByText('Hidden')).toBeInTheDocument();
    expect(JSON.stringify(withQuestionSummaries([], [resolved]))).not.toContain('private-example');
  });

  it('shows a recommended answer by its label, without the suffix', () => {
    let s = applyRequested(EMPTY_QUESTIONS_STATE, parseQuestionRecord(lifestyleRecord())!);
    s = applyResolved(s, { id: 'q-1', status: 'answered', answers: { use_moment: ['Mornings (Recommended)'], glance_job: ['Weather'], tuna_identity: ['Skipjack'] } }, 5_000);
    render(<QuestionSummary prompt={s.prompts['q-1']} />);
    expect(screen.getByText('Mornings')).toBeInTheDocument();
  });

  it('keeps the wording of a skipped prompt', () => {
    render(<QuestionSummary prompt={ended('cancelled', 5_000)} />);
    expect(screen.getByText('Skipped 3 questions')).toBeInTheDocument();
    expect(screen.getAllByText('Skipped')).toHaveLength(3);
  });

  it('places a summary where the prompt ended', () => {
    const row = (text: string, t: number): ChatMsg => ({ role: 'assistant', html: text, rawText: text, timestamp: new Date(t) });
    const merged = withQuestionSummaries([row('a', 1_000), row('b', 9_000)], [ended('answered', 5_000)]);
    expect(merged.map((m) => m.questionSummary ? 'summary' : m.rawText)).toEqual(['a', 'summary', 'b']);
    const atEnd = withQuestionSummaries([row('a', 1_000)], [ended('expired', 5_000)]);
    expect(atEnd[1].questionSummary?.status).toBe('expired');
    expect(atEnd[1].msgId).toBe('question-q-1');
  });
});
