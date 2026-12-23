import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { EMPTY_QUESTIONS_STATE, type QuestionPrompt } from './questionModel';
import { QuestionsProvider, useQuestionsContext } from './QuestionsContext';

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
