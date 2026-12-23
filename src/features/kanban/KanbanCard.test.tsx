import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { QuestionPrompt } from '@/features/questions/questionModel';
import type { ProgressStep } from '@/features/progress/cardModel';
import type { GranularAgentState } from '@/types';
import { KanbanCard, type KanbanCardProps } from './KanbanCard';
import type { TaskPerson } from './lib/people';
import { publishSignals, resetSignals } from '@/features/workspace/panel/signals';
import { resetReviewResults } from './hooks/useReviewResult';
import { makeTask, running } from './testTasks';

const world = vi.hoisted(() => ({
  prompts: [] as unknown[],
  steps: null as unknown,
  asked: [] as string[],
  agentStatus: {} as Record<string, unknown>,
}));

vi.mock('@/features/questions/QuestionsContext', () => ({
  useQuestionsContext: () => ({ state: { prompts: Object.fromEntries((world.prompts as QuestionPrompt[]).map((prompt) => [prompt.id, prompt])) } }),
}));
vi.mock('@/features/progress/useProgressCard', () => ({
  useProgressCard: (key: string) => {
    world.asked.push(key);
    return { card: world.steps ? { steps: world.steps } : null };
  },
}));
vi.mock('@/contexts/SessionContext', () => ({ useSessionContext: () => ({ agentStatus: world.agentStatus }) }));

const ada: TaskPerson = { kind: 'agent', id: 'ada', name: 'Ada', letters: 'A' };
const NOW = new Date(2026, 10, 23, 10, 26, 20).getTime();
const working = makeTask({ status: 'in-progress', assignee: 'agent:ada', run: { ...running, startedAt: NOW - 307_000 } });
const steps = (count: number, now: number): ProgressStep[] => Array.from({ length: count }, (_, i) => ({
  step: `Step ${i + 1}`, status: i + 1 < now ? 'completed' : i + 1 === now ? 'in_progress' : 'pending',
}));
const prompt = (sessionKey: string): QuestionPrompt => ({
  id: 'q', sessionKey, createdAtMs: 1, status: 'pending', questions: [{ questionId: 'a', header: '', question: 'Which form?', options: [] }],
} as unknown as QuestionPrompt);

function draw(props: Partial<KanbanCardProps> = {}) {
  const moves = { approve: vi.fn(), start: vi.fn(), readAgain: vi.fn(() => Promise.resolve()) };
  const onOpen = vi.fn();
  const task = props.task ?? makeTask();
  const view = render(<KanbanCard task={task} person={ada} onOpen={onOpen} moves={moves} {...props} />);
  return { ...view, moves, onOpen, card: within(view.container).getByRole('article') };
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setInterval', 'clearInterval'] });
  Object.assign(world, { prompts: [], steps: null, asked: [], agentStatus: {} });
  resetReviewResults();
  resetSignals();
});

describe('a card on the board', () => {
  it('shows labels, title, two lines of what is asked, and who does it', () => {
    const { card } = draw({ task: makeTask({ labels: ['docs', 'api'], descriptionPreview: 'Use **both** forms.' }) });
    expect(card).toHaveTextContent('docs, api');
    expect(screen.getByRole('button', { name: 'Check the signup form' })).toBeInTheDocument();
    expect(card).toHaveTextContent('Use both forms.');
    expect(card).toHaveTextContent('Ada');
    expect(card).not.toHaveAttribute('data-edge');
  });

  it('names the priority only when it is not normal, and none once it is done', () => {
    expect(draw({ task: makeTask({ priority: 'normal' }) }).card).not.toHaveTextContent('Normal');
    expect(draw({ task: makeTask({ id: 'b', title: 'B', priority: 'critical' }) }).container).toHaveTextContent('Critical');
    expect(draw({ task: makeTask({ id: 'c', title: 'C', priority: 'high', status: 'done' }) }).container).not.toHaveTextContent('High');
  });

  it('counts the time while its agent works, with a blue edge', () => {
    const { card } = draw({ task: working });
    expect(card).toHaveAttribute('data-edge', 'live');
    expect(card).toHaveTextContent('5:07');
    act(() => { vi.advanceTimersByTime(2000); });
    expect(card).toHaveTextContent('5:09');
  });

  it('draws up to eight steps, and says how many there are when there are more', () => {
    world.steps = steps(5, 3);
    draw({ task: working });
    expect(screen.getByRole('img', { name: 'Step 3 of 5' }).children).toHaveLength(5);
    expect(screen.getByText('Step 3')).toBeInTheDocument();
    world.steps = steps(12, 4);
    const long = draw({ task: { ...working, id: 'long', run: { ...running, childSessionKey: 'agent:ada:subagent:long' } } });
    expect(long.container).toHaveTextContent('4 of 12');
    expect(long.container.querySelector('.diamond')).toBeNull();
  });

  it('asks for steps only of cards on screen', () => {
    let seen: (entries: { isIntersecting: boolean }[]) => void = () => undefined;
    vi.stubGlobal('IntersectionObserver', class { constructor(tell: typeof seen) { seen = tell; } observe() {} disconnect() {} });
    draw({ task: working });
    expect(world.asked).toEqual([]);
    act(() => seen([{ isIntersecting: true }]));
    expect(world.asked).toContain('agent:ada:subagent:1');
    world.asked.length = 0;
    act(() => seen([{ isIntersecting: false }]));
    expect(world.asked).toEqual([]);
    vi.unstubAllGlobals();
  });

  it('shows the tool in use when there is no plan, and how long a run waits for its model', () => {
    const task = { ...working, id: 'plain', run: { ...running, childSessionKey: 'agent:ada:subagent:plain' } };
    world.agentStatus = { 'agent:ada:subagent:plain': { status: 'THINKING', toolName: 'read', toolDescription: 'reading notes.md', since: 1 } satisfies GranularAgentState };
    const view = draw({ task });
    expect(view.container).toHaveTextContent('Reading notes.md');
    view.unmount();
    world.agentStatus = { 'agent:ada:subagent:plain': { status: 'THINKING', since: 1, retry: { message: 'Too many requests. Trying again.', retryAt: NOW + 30_000 } } };
    expect(draw({ task }).container).toHaveTextContent('Too many requests. Trying again.');
  });

  it('puts the question in place of the text, and Answer opens the task', async () => {
    world.prompts = [prompt('agent:ada:subagent:1')];
    const { card, onOpen } = draw({ task: { ...working, descriptionPreview: 'Compare both.' } });
    expect(card).toHaveAttribute('data-edge', 'operator');
    expect(card).toHaveTextContent('Which form?');
    expect(card).not.toHaveTextContent('Compare both.');
    expect(card).toHaveTextContent('asks you');
    await userEvent.setup({ advanceTimers: vi.advanceTimersByTime }).click(screen.getByRole('button', { name: 'Answer' }));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('leaves out a question of another chat, and one that names no chat', () => {
    world.prompts = [prompt('agent:bo:main'), { ...prompt(''), id: 'q2' }];
    expect(draw({ task: working }).card).toHaveAttribute('data-edge', 'live');
  });

  it('approves from Review', async () => {
    const task = makeTask({ status: 'review' });
    const { card, moves } = draw({ task });
    expect(card).toHaveAttribute('data-edge', 'operator');
    await userEvent.setup({ advanceTimers: vi.advanceTimersByTime }).click(screen.getByRole('button', { name: 'Approve' }));
    expect(moves.approve).toHaveBeenCalledWith(task);
  });

  it('is red when the run failed, says why, and can be tried again', async () => {
    const task = makeTask({ assignee: 'agent:ada', descriptionPreview: 'Text.', run: { ...running, status: 'error', error: 'The mail server did not answer.' } });
    const { card, moves } = draw({ task });
    expect(card).toHaveAttribute('data-edge', 'error');
    expect(screen.getByText('The mail server did not answer.')).toHaveClass('text-red-text');
    expect(card).not.toHaveTextContent('Text.');
    await userEvent.setup({ advanceTimers: vi.advanceTimersByTime }).click(screen.getByRole('button', { name: 'Try again' }));
    expect(moves.start).toHaveBeenCalledWith(task);
  });

  it('reads a missing result again and never starts a new run', async () => {
    const task = makeTask({ run: { ...running, status: 'error', error: 'Result unavailable', resultUnavailable: true } });
    const { moves } = draw({ task });
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    await userEvent.setup({ advanceTimers: vi.advanceTimersByTime }).click(screen.getByRole('button', { name: 'Read it again' }));
    expect(moves.readAgain).toHaveBeenCalledWith(task);
    expect(moves.start).not.toHaveBeenCalled();
  });

  it('says that a run was stopped, and what is wrong when that is not sure', () => {
    expect(draw({ task: makeTask({ run: { ...running, status: 'aborted' } }) }).card).toHaveTextContent('Stopped');
    const { container } = draw({ task: makeTask({ id: 'b', run: { ...running, status: 'aborted', error: 'It may still be working.' } }) });
    expect(container).toHaveTextContent('It may still be working.');
    expect(container.querySelector('[data-edge]')).toBeNull();
  });

  it('shows what it waits for and when it is due, in red once that has passed', () => {
    draw({ task: makeTask({ unresolvedPrerequisiteCount: 1, dueAt: new Date(2026, 10, 27, 12).getTime() }) });
    expect(screen.getByText('waits for 1')).toBeInTheDocument();
    expect(screen.getByText('27 Nov').closest('time')).not.toHaveClass('text-red-text');
    draw({ task: makeTask({ id: 'b', dueAt: new Date(2026, 10, 20, 12).getTime() }) });
    expect(screen.getByText('20 Nov').closest('time')).toHaveClass('text-red-text');
  });

  it('is flat and dark when it is done, with the time, and without its text', () => {
    const { card } = draw({ task: makeTask({ status: 'done', completedAt: new Date(2026, 10, 23, 9, 42).getTime(), descriptionPreview: 'Text.' }) });
    expect(card).toHaveAttribute('data-rest');
    expect(card).toHaveTextContent('today 09:42');
    expect(card).not.toHaveTextContent('Text.');
  });

  it('says who has it when no agent does', () => {
    expect(draw({ person: { kind: 'nobody', name: 'Unassigned' } }).card).toHaveTextContent('Unassigned');
  });

  it('lights up or goes dark in the hand with what the drop will do', () => {
    const view = draw({ task: makeTask({ assignee: 'agent:ada' }), hand: { words: 'Dropping here starts Ada', effect: 'starts' } });
    expect(view.card).toHaveAttribute('data-edge', 'live');
    expect(view.card).toHaveAttribute('data-lift', 'hand');
    expect(view.card).toHaveTextContent('Dropping here starts Ada');
    view.unmount();
    expect(draw({ task: working, hand: { words: 'Dropping here stops Ada', effect: 'stops' } }).card).not.toHaveAttribute('data-edge');
  });

  it('keeps the focus when its agent starts working', () => {
    const grip = { holdCard: vi.fn(), holdGrip: vi.fn() };
    const { rerender, onOpen, moves } = draw({ task: makeTask(), grip });
    screen.getByRole('button', { name: 'Move Check the signup form' }).focus();
    rerender(<KanbanCard task={working} person={ada} onOpen={onOpen} moves={moves} grip={grip} />);
    expect(screen.getByRole('button', { name: 'Move Check the signup form' })).toHaveFocus();
  });
});

describe('a low card', () => {
  it.each([
    ['the first sentence of a result', { task: makeTask({ status: 'review', result: 'Twenty runs pass. And more.' }) }, 'Twenty runs pass'],
    ['a stopped run', { task: makeTask({ run: { ...running, status: 'aborted' as const } }) }, 'Stopped'],
    ['a failed run', { task: makeTask({ run: { ...running, status: 'error' as const, error: 'No answer.' } }) }, 'No answer.'],
    ['what it waits for', { task: makeTask({ unresolvedPrerequisiteCount: 1 }), waitsFor: 'Write the docs' }, 'Waits for Write the docs'],
  ])('has one line under its title: %s', (_name, props, line) => {
    const { container } = draw({ form: 'low', ...props });
    expect(container.querySelector('p')).toHaveTextContent(line);
  });

  it('has the same buttons, and a key with a name', () => {
    draw({ form: 'low', task: makeTask({ status: 'review' }) });
    expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Ada, waits for you' })).toBeInTheDocument();
  });

  it('only shows without moves, but still opens the task to answer', () => {
    world.prompts = [prompt('agent:ada:subagent:1')];
    draw({ form: 'low', task: working, moves: undefined });
    expect(screen.getByRole('button', { name: 'Answer' })).toBeInTheDocument();
  });
});

describe('the result on a card in Review', () => {
  const reviewed = makeTask({ status: 'review', assignee: 'agent:ada', descriptionPreview: 'Fix the test.', resultAt: 5 });
  const answers = (result: string | null) => vi.fn<(url: string) => Promise<Response>>(() => Promise.resolve(
    new Response(JSON.stringify(result === null ? { error: 'not_found' } : { ...reviewed, result }), { status: result === null ? 404 : 200 }),
  ));

  it('is read once for every view, and stands in place of what was asked', async () => {
    const fetched = answers('**Fake timers** now. Twenty runs pass.\n\n```diff\n- old\n```');
    vi.stubGlobal('fetch', fetched);
    const view = draw({ task: reviewed });
    // Its room is there before it is
    expect(view.card.querySelector('[data-waits]')).toBeInTheDocument();
    expect(await screen.findByText('Fake timers now. Twenty runs pass.')).toBeInTheDocument();
    expect(view.card).not.toHaveTextContent('Fix the test.');
    view.unmount();
    draw({ task: reviewed, form: 'low' });
    expect(screen.getByText('Fake timers now')).toBeInTheDocument();
    expect(fetched.mock.calls.map(([url]) => url)).toEqual(['/api/kanban/tasks/one']);
    vi.unstubAllGlobals();
  });

  it('is asked for only when the card is on screen', async () => {
    let seen: (entries: { isIntersecting: boolean }[]) => void = () => {};
    vi.stubGlobal('IntersectionObserver', class { constructor(tell: typeof seen) { seen = tell; } observe() {} disconnect() {} });
    const fetched = answers('Done.');
    vi.stubGlobal('fetch', fetched);
    draw({ task: reviewed });
    expect(fetched).not.toHaveBeenCalled();
    act(() => seen([{ isIntersecting: true }]));
    expect(await screen.findByText('Done.')).toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  it('leaves what was asked when there is none, or none can be read', async () => {
    vi.stubGlobal('fetch', answers(null));
    const view = draw({ task: reviewed });
    expect(await screen.findByText('Fix the test.')).toBeInTheDocument();
    view.unmount();
    draw({ task: makeTask({ status: 'review', descriptionPreview: 'Look at it.' }) });
    expect(screen.getByText('Look at it.')).toBeInTheDocument();
    vi.unstubAllGlobals();
  });
});

describe('a run that is held by a command', () => {
  it('says that it needs your OK, and opens its task', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const { card, onOpen } = draw({ task: working });
    expect(card).toHaveAttribute('data-edge', 'live');
    act(() => publishSignals({ approvals: ['agent:ada:subagent:1'] }));
    expect(card).toHaveAttribute('data-edge', 'operator');
    expect(card).toHaveTextContent('Waits for your OK on a command');
    expect(card).toHaveTextContent('needs your OK');
    await user.click(screen.getByRole('button', { name: 'Open' }));
    expect(onOpen).toHaveBeenCalled();
    // A question comes first: it can be answered right there
    world.prompts = [prompt('agent:ada:subagent:1')];
    act(() => publishSignals({ approvals: ['agent:ada:subagent:1', 'other'] }));
    expect(screen.getByRole('button', { name: 'Answer' })).toBeInTheDocument();
  });
});
