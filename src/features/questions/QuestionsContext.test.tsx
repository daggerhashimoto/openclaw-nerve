import '@testing-library/jest-dom';
import { act, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { NOTHING_ON_THE_WAY, publishOnTheWay } from '@/features/attention/onTheWay';
import { EMPTY_QUESTIONS_STATE, type QuestionPrompt } from './questionModel';
import { QuestionsProvider, useAskedQuestions, useQuestionsContext } from './QuestionsContext';

const gateway = vi.fn();
const store = vi.fn();
vi.mock('@/contexts/GatewayContext', () => ({ useGateway: () => gateway() }));
vi.mock('@/contexts/SessionContext', () => ({ useSessionContext: () => ({ currentSession: 'agent:alpha:main' }) }));
vi.mock('./useQuestions', () => ({ useQuestions: () => store() }));

const asked = { q1: { id: 'q1', status: 'pending' } as QuestionPrompt };

function Known() {
  const questions = useQuestionsContext();
  return <p>{Object.keys(questions?.known ?? {}).join() || 'none'} of {Object.keys(questions?.state.prompts ?? {}).join() || 'none'}</p>;
}
const tree = () => <QuestionsProvider><Known /></QuestionsProvider>;

const at = (connectionState: string, prompts: Record<string, QuestionPrompt>, listed = true) => {
  gateway.mockReturnValue({ connectionState });
  store.mockReturnValue({ listed, state: { ...EMPTY_QUESTIONS_STATE, prompts } });
};

it('goes on knowing it until the list was read over the new line, so that nothing blinks', () => {
  at('connected', asked);
  const { rerender } = render(tree());
  at('reconnecting', asked);
  rerender(tree());
  at('connected', {}, false);
  rerender(tree());
  expect(screen.getByText('q1 of none')).toBeInTheDocument();
  // Answered elsewhere meanwhile
  at('connected', {});
  rerender(tree());
  expect(screen.getByText('none of none')).toBeInTheDocument();
});

it('knows what was asked for as long as the line is down, and no longer', () => {
  at('connected', asked);
  const { rerender } = render(tree());
  expect(screen.getByText('q1 of q1')).toBeInTheDocument();
  // The state of the line changes one render before the store lets go
  at('reconnecting', asked);
  rerender(tree());
  at('reconnecting', {});
  rerender(tree());
  expect(screen.getByText('q1 of none')).toBeInTheDocument();
  // Another viewer may come next, so a closed line keeps nothing
  at('disconnected', {});
  rerender(tree());
  expect(screen.getByText('none of none')).toBeInTheDocument();
});

it('leaves out for everybody but the Desk what was answered there and is on its way', () => {
  function Asked() {
    const { prompts, known } = useAskedQuestions()!;
    return <p>asked: {Object.keys(prompts).join() || 'none'}, {Object.keys(known).join() || 'none'}</p>;
  }
  at('connected', { ...asked, q2: { id: 'q2', status: 'pending' } as QuestionPrompt, q3: { id: 'q3', status: 'answered' } as QuestionPrompt });
  render(<QuestionsProvider><Known /><Asked /></QuestionsProvider>);
  act(() => publishOnTheWay({ ...NOTHING_ON_THE_WAY, questions: new Set(['q1', 'q3']) }));
  expect(screen.getByText('asked: q2,q3, q2,q3')).toBeInTheDocument();
  expect(screen.getByText('q1,q2,q3 of q1,q2,q3')).toBeInTheDocument();
  // It did not go through, so it is asked again
  act(() => publishOnTheWay(NOTHING_ON_THE_WAY));
  expect(screen.getByText('asked: q1,q2,q3, q1,q2,q3')).toBeInTheDocument();
});

it('tells everybody whether the questions were read yet, so that no count says nothing is asked too early', () => {
  function Read() {
    return <p>read: {String(useAskedQuestions()!.listed)}</p>;
  }
  const page = () => <QuestionsProvider><Read /></QuestionsProvider>;
  at('connected', {}, false);
  const { rerender } = render(page());
  expect(screen.getByText('read: false')).toBeInTheDocument();
  at('connected', {});
  rerender(page());
  expect(screen.getByText('read: true')).toBeInTheDocument();
});
