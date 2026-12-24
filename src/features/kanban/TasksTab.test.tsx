import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FRESH } from '@/lib/freshPress';
import type { QuestionPrompt } from '@/features/questions/questionModel';
import { PanelContext, type PanelValue } from '@/features/workspace/panel/panelContext';
import { resetPages } from '@/features/workspace/panel/panelPages';
import { publishSignals, resetSignals, usePanelSignals } from '@/features/workspace/panel/signals';
import type { KanbanTask } from './types';
import { resetReviewResults } from './hooks/useReviewResult';
import { resetTaskDrafts } from './lib/taskDrafts';
import { TestServer } from './testServer';
import { makeTask, running } from './testTasks';

const world = vi.hoisted(() => ({ prompts: {} as Record<string, unknown>, methods: null as ReadonlySet<string> | null, rpc: undefined as ((method: string, params?: unknown) => Promise<unknown>) | undefined, chat: 'agent:bo:main' }));

const SESSIONS = ['agent:ada:main', 'agent:bo:main', 'agent:ada:subagent:1'].map((sessionKey) => ({ sessionKey, key: sessionKey, identityName: sessionKey.includes('ada') ? 'Ada' : 'Bo' }));
vi.mock('@/contexts/SessionContext', () => ({
  useSessionContext: () => ({ sessions: SESSIONS, agentStatus: {}, agentName: 'Agent', identityNames: { ada: 'Ada', bo: 'Bo' }, currentSession: world.chat }),
}));
vi.mock('@/contexts/GatewayContext', () => ({ useGateway: () => ({ methods: world.methods, connectionState: 'connected', rpc: world.rpc }), useGatewayOptional: () => ({ rpc: world.rpc }) }));
vi.mock('@/features/questions/QuestionsContext', () => ({
  useAskedQuestions: () => ({ prompts: world.prompts, known: world.prompts, historyRedactions: [], canResolve: true }),
  useQuestionsContext: () => ({ state: { prompts: world.prompts, drafts: {}, steps: {}, submitting: {}, errors: {}, notices: {} }, toggleOption: vi.fn(), setFreeText: vi.fn(), setStep: vi.fn(), submit: vi.fn(), skip: vi.fn(), dismissNotice: vi.fn() }),
}));
vi.mock('@/features/progress/useProgressCard', () => ({ useProgressCard: () => ({ card: null }) }));
vi.mock('@/features/markdown/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));

import { TasksTab } from './TasksTab';

const task = (id: string, change: Partial<KanbanTask> = {}) => makeTask({ id, creationId: `c-${id}`, title: `Task ${id}`, ...change });
const inReview = (id = 'r', change: Partial<KanbanTask> = {}) => task(id, { status: 'review', assignee: 'agent:ada', description: 'Do it.', result: 'It is done. All of it.', resultAt: 5, run: { ...running, status: 'done' }, ...change });
const atWork = (id = 'w', change: Partial<KanbanTask> = {}) => task(id, { status: 'in-progress', assignee: 'agent:ada', run: { ...running, startedAt: Date.now() }, ...change });
const question = { id: 'q', sessionKey: 'agent:ada:subagent:1', createdAtMs: 1, status: 'pending', questions: [{ questionId: 'a', header: '', question: 'Which form?', options: [] }] } as unknown as QuestionPrompt;

let server: TestServer;
const tell = vi.fn();
const toast = () => tell.mock.lastCall?.[0] as { text: string; undo?: () => void; onGone?: () => void } | undefined;

function Lamp() {
  const { tasks, proposals } = usePanelSignals();
  return <output data-testid="signals">{JSON.stringify([tasks?.map(({ id }) => id) ?? null, proposals])}</output>;
}

async function open(tasks: KanbanTask[], { panel = {}, ...props }: Parameters<typeof TasksTab>[0] & { panel?: Partial<PanelValue> } = {}) {
  server = new TestServer(tasks);
  return draw(panel, props);
}
async function draw(panel: Partial<PanelValue> = {}, props: Parameters<typeof TasksTab>[0] = {}) {
  const user = userEvent.setup();
  const value: PanelValue = { tab: 'tasks', active: true, wide: false, compact: false, lost: { since: null, trying: false, tryNow: vi.fn() }, tell, request: null };
  const element = (change: Partial<PanelValue>) => <PanelContext.Provider value={{ ...value, ...panel, ...change }}><TasksTab {...props} /><Lamp /></PanelContext.Provider>;
  const view = render(element({}));
  await waitFor(() => expect(document.querySelector('.panel-lead h2')?.textContent).toBeTruthy());
  return { user, change: (next: Partial<PanelValue>) => view.rerender(element(next)), ...view };
}
const lane = (name: string) => screen.getByRole('region', { name });
const cards = (name: string) => within(lane(name)).queryAllByRole('article').map((card) => card.getAttribute('aria-label'));
const headline = () => document.querySelector('.panel-list .panel-lead')?.textContent;
const page = () => document.querySelector<HTMLElement>('.panel-view');
const press = (user: ReturnType<typeof userEvent.setup>, title: string) => user.click(within(document.querySelector<HTMLElement>('.panel-list')!).getByRole('button', { name: title }));

// A task's page loads this when it first shows a text. On a busy machine that can take longer than a query waits
beforeAll(async () => { await import('@/features/markdown/MarkdownRenderer'); });

beforeEach(() => {
  Object.assign(world, { prompts: {}, methods: null, rpc: undefined, chat: 'agent:bo:main' });
  tell.mockReset();
  for (const name of ['hasPointerCapture', 'setPointerCapture', 'releasePointerCapture', 'scrollIntoView'] as const) {
    Object.defineProperty(Element.prototype, name, { configurable: true, value: vi.fn(() => false) });
  }
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => {
  vi.unstubAllGlobals();
  resetTaskDrafts();
  resetReviewResults();
  resetPages();
  resetSignals();
  sessionStorage.clear();
});

describe('the list', () => {
  it('stacks the lanes with what needs you on top, and own ones before what is folded', async () => {
    server = new TestServer([task('a'), task('b', { columnOrder: 1 }), task('c', { status: 'blocked' })]);
    server.columns = ['backlog', 'todo', 'in-progress', 'review'].map((key) => ({ key, title: '', visible: true }));
    server.columns.push({ key: 'blocked', title: 'Waiting for GitHub', visible: true }, { key: 'done', title: 'Done', visible: true }, { key: 'secret', title: 'Secret', visible: false });
    await draw();
    expect(screen.getAllByRole('region').map((one) => one.getAttribute('aria-label'))).toEqual(['Review', 'In progress', 'To do', 'Waiting for GitHub', 'Backlog', 'Done']);
    expect(cards('To do')).toEqual(['Task a', 'Task b']);
    expect(within(lane('In progress')).getByText('Nobody is working. Drop a card here to start its agent.')).toBeInTheDocument();
  });

  it('folds Backlog and Done to two titles, and opens them', async () => {
    const { user } = await open(['a', 'b', 'c'].map((id, columnOrder) => task(id, { status: 'done', columnOrder })));
    expect(cards('Done')).toEqual([]);
    expect(within(lane('Done')).getByText('Task a, Task b and one more')).toBeInTheDocument();
    const fold = screen.getByRole('button', { name: 'Show three in Done' });
    expect(fold).toHaveAttribute('aria-expanded', 'false');
    await user.click(fold);
    expect(cards('Done')).toEqual(['Task a', 'Task b', 'Task c']);
    expect(fold).toHaveFocus();
    expect(fold).toHaveTextContent('Hide');
    expect(screen.queryByRole('button', { name: /in Backlog/ })).toBeNull();
  });

  it('shows 50 cards of a lane at a time', async () => {
    const { user } = await open(Array.from({ length: 51 }, (_, i) => task(`n${i}`, { columnOrder: i })));
    expect(cards('To do')).toHaveLength(50);
    await user.click(screen.getByRole('button', { name: 'Show 1 more' }));
    expect(cards('To do')).toHaveLength(51);
  });

  it('says under a title what counts there: the result, the question, what it waits for', async () => {
    world.prompts = { q: question };
    await open([inReview(), atWork(), task('a', { prerequisiteIds: ['w'] }), task('b', { columnOrder: 1, prerequisiteIds: ['w', 'r'] })]);
    expect(await within(lane('Review')).findByText('It is done')).toBeInTheDocument();
    expect(within(lane('In progress')).getByText('Which form?')).toBeInTheDocument();
    expect(within(lane('To do')).getByText('Waits for Task w')).toBeInTheDocument();
    expect(within(lane('To do')).getByText('Waits for 2 others')).toBeInTheDocument();
  });

  it('shows one agent’s tasks, and offers only agents that have some', async () => {
    const { user } = await open([task('a', { assignee: 'agent:ada' }), task('b', { columnOrder: 1 }), inReview()]);
    const keys = within(screen.getByRole('group', { name: 'Whose tasks to show' }));
    expect(keys.getAllByRole('button').map((key) => key.getAttribute('aria-label'))).toEqual(['All agents', 'Ada']);
    await user.click(keys.getByRole('button', { name: 'Ada' }));
    expect(cards('To do')).toEqual(['Task a']);
    // The headline still speaks of the whole board
    expect(headline()).toContain('One to review');
    await user.click(keys.getByRole('button', { name: 'All agents' }));
    expect(cards('To do')).toEqual(['Task a', 'Task b']);
  });

  it('explains itself on an empty board, and starts the first task', async () => {
    const { user } = await open([]);
    expect(headline()).toBe('Nothing on the board yetAdd a task, or ask an agent to put one here.');
    expect(within(lane('Review')).getByText('Finished work waits here for your OK.')).toBeInTheDocument();
    expect(within(screen.getByRole('group', { name: 'Whose tasks to show' })).getAllByRole('button')).toHaveLength(3);
    await user.click(screen.getByRole('button', { name: 'Add the first task' }));
    expect(within(lane('To do')).getByRole('textbox', { name: 'What needs doing?' })).toHaveFocus();
  });

  it('opens the board', async () => {
    const onOpenBoard = vi.fn();
    const { user } = await open([task('a')], { onOpenBoard });
    await user.click(screen.getByRole('button', { name: 'Open board' }));
    expect(onOpenBoard).toHaveBeenCalledOnce();
  });

  it('asks the server for nothing while another tab is in view', async () => {
    server = new TestServer([task('a')]);
    const view = render(<PanelContext.Provider value={{ tab: 'tasks', active: false, wide: false, compact: false, lost: { since: null, trying: false, tryNow: vi.fn() }, tell, request: null }}><TasksTab /></PanelContext.Provider>);
    await act(async () => { await Promise.resolve(); });
    expect(fetch).not.toHaveBeenCalled();
    // And what was never read is not an empty board
    expect(view.container).not.toHaveTextContent('Nothing on the board yet');
  });
});

describe('what needs you', () => {
  it('is said by the headline and told to the lamp, and both let go of it at once', async () => {
    world.prompts = { q: question };
    const { user } = await open([inReview(), atWork()]);
    expect(headline()).toBe('One to review, one to answerMove a card to In progress and its agent starts.');
    expect(screen.getByTestId('signals')).toHaveTextContent('[["r","w"],0]');
    await user.click(screen.getByRole('button', { name: 'Approve' }));
    expect(headline()).toContain('One to answer');
    expect(screen.getByTestId('signals')).toHaveTextContent('[["w"],0]');
  });

  it('counts a command that waits for an OK, and how much is under way when nothing waits', async () => {
    await open([atWork(), task('own', { status: 'in-progress', assignee: 'operator', columnOrder: 1 })]);
    expect(headline()).toBe('Two tasks are in progressNothing needs you right now.');
    act(() => publishSignals({ approvals: ['agent:ada:subagent:1'] }));
    expect(headline()).toContain('One to approve');
    expect(within(lane('In progress')).getByText('Waits for your OK on a command')).toBeInTheDocument();
  });

  it('leads to the chat for an OK that the page cannot take', async () => {
    const onOpenSession = vi.fn();
    publishSignals({ approvals: ['agent:ada:subagent:1'] });
    const { user } = await open([atWork()], { onOpenSession });
    await user.click(screen.getByRole('button', { name: 'Open' }));
    expect(await screen.findByText('Ada needs your OK for a command.')).toBeInTheDocument();
    await user.click(screen.getAllByRole('button', { name: 'Open the chat' }).at(-1)!);
    expect(onOpenSession).toHaveBeenCalledWith('agent:ada:subagent:1');
  });

  it('leaves the blue button to the message box when the chat beside a review asks for it too', async () => {
    const { user, change } = await open([inReview('beside')]);
    await press(user, 'Task beside');
    const approve = () => within(page()!).getByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve()).toHaveAttribute('data-variant', 'main'));
    world.chat = 'agent:ada:subagent:1';
    change({ active: true });
    expect(approve()).toHaveAttribute('data-variant', 'outline');
  });

  describe('the command itself, on the page', () => {
    const asked = (id: string, command: string, sessionKey = 'agent:ada:subagent:1') => ({
      id, request: { command, sessionKey, warningText: 'It writes outside the workspace.' }, createdAtMs: Date.now(), expiresAtMs: Date.now() + 60_000,
    });
    let waiting: ReturnType<typeof asked>[];
    const answers = vi.fn();
    beforeEach(() => {
      answers.mockReset();
      waiting = [asked('one', 'npm run deploy')];
      world.rpc = async (method, params) => {
        if (method === 'exec.approval.list') return waiting;
        if (method !== 'exec.approval.resolve') return {};
        answers(params);
        waiting = waiting.filter(({ id }) => id !== (params as { id: string }).id);
        return { ok: true };
      };
      // Everything a command says is in view here
      vi.stubGlobal('IntersectionObserver', undefined);
    });
    const part = () => screen.queryByRole('heading', { name: 'Your OK' })?.closest('section') ?? null;
    const openPage = async (panel: Partial<PanelValue> = {}) => {
      resetPages();
      const view = await open([atWork('deploy')], { panel, onOpenSession: vi.fn() });
      await press(view.user, 'Task deploy');
      await waitFor(() => expect(part()).not.toBeNull());
      return view;
    };

    it('stands there whole, and goes out at once', async () => {
      const { user } = await openPage();
      expect(within(part()!).getByText('npm run deploy')).toBeInTheDocument();
      expect(within(part()!).getByText('It writes outside the workspace.')).toBeInTheDocument();
      expect(within(page()!).getAllByRole('button', { name: 'Open the chat' })).toHaveLength(1);
      await user.click(within(part()!).getByRole('button', { name: 'Deny' }));
      expect(answers).toHaveBeenCalledWith(expect.objectContaining({ id: 'one', decision: 'deny' }));
      await waitFor(() => expect(part()).toBeNull());
      // So that Escape still leads back to the list
      expect(page()).toContainElement(document.activeElement as HTMLElement);
    });

    it('takes no second press for the command that comes up after it', async () => {
      waiting = [asked('one', 'npm run deploy'), asked('two', 'rm -rf ./cache')];
      const { user } = await openPage();
      const deny = () => within(part()!).getByRole('button', { name: 'Deny' });
      FRESH.ms = 60_000;
      try {
        // The page has stood there for a while, and only the second command is new
        vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 120_000);
        await user.click(deny());
        await waitFor(() => expect(within(part()!).getByText('rm -rf ./cache')).toBeInTheDocument());
        await user.click(deny());
      } finally {
        FRESH.ms = 0;
        vi.mocked(performance.now).mockRestore();
      }
      expect(answers.mock.calls.map(([{ id }]) => id)).toEqual(['one']);
    });

    it('says why an answer was not taken, and keeps the command', async () => {
      answers.mockImplementation(() => { throw new Error('Not now'); });
      const { user } = await openPage();
      await user.click(within(part()!).getByRole('button', { name: 'Deny' }));
      expect(await within(part()!).findByRole('alert')).toHaveTextContent('The command still waits: Not now');
      expect(within(part()!).getByText('npm run deploy')).toBeInTheDocument();
    });

    it('has the blue button before a question, and none when the chat beside it asks the same', async () => {
      world.prompts = { q: question };
      const blue = () => within(page()!).getAllByRole('button').filter((one) => one.dataset.variant === 'main' && one.textContent).map((one) => one.textContent);
      const { change } = await openPage();
      expect(within(page()!).getByText('Ada needs your OK for a command.')).toBeInTheDocument();
      expect(within(page()!).getByRole('button', { name: 'Submit answer' })).toHaveAttribute('data-variant', 'outline');
      expect(blue()).toEqual(['Allow once']);
      world.chat = 'agent:ada:subagent:1';
      change({ active: true });
      expect(blue()).toEqual([]);
      // Under the top bar of a phone the panel lies over the chat
      change({ compact: true });
      expect(blue()).toEqual(['Allow once']);
    });
  });

  it('counts what agents propose, and lets you answer it here', async () => {
    server = new TestServer([task('a')]);
    server.proposals = [{ id: 'p', type: 'create', payload: { title: 'Write a guide' }, proposedBy: 'agent:ada', proposedAt: Date.now(), status: 'pending', version: 1 }];
    const { user } = await draw();
    await waitFor(() => expect(headline()).toContain('One proposal'));
    expect(screen.getByTestId('signals')).toHaveTextContent('[[],1]');
    await user.click(screen.getByRole('button', { name: 'Proposals from agents, 1 waiting on you' }));
    expect(await screen.findByText('Write a guide')).toBeInTheDocument();
  });
});

describe('a new task', () => {
  it('is a card on top of To do, for the agent of the open chat, and gives the focus back', async () => {
    const { user } = await open([task('a')]);
    await user.click(screen.getByRole('button', { name: 'New task' }));
    const form = within(within(lane('To do')).getByRole('group', { name: 'New task' }));
    expect(form.getByRole('button', { name: 'Bo' })).toHaveAttribute('aria-pressed', 'true');
    await user.keyboard('Write it down{Enter}');
    await waitFor(() => expect(cards('To do')).toEqual(['Write it down', 'Task a']));
    expect(server.sent[0].body).toMatchObject({ title: 'Write it down', assignee: 'agent:bo', status: 'todo' });
    expect(server.sent[1].what).toBe('POST made-1/reorder');
    expect(screen.getByRole('button', { name: 'New task' })).toHaveFocus();
  });

  it('is for the agent whose tasks show, and one for somebody else shows everybody again', async () => {
    const { user } = await open([task('a', { assignee: 'agent:ada' })]);
    await user.click(screen.getByRole('button', { name: 'Ada' }));
    await user.click(screen.getByRole('button', { name: 'New task' }));
    const form = within(screen.getByRole('group', { name: 'New task' }));
    expect(form.getByRole('button', { name: 'Ada' })).toHaveAttribute('aria-pressed', 'true');
    await user.click(form.getByRole('button', { name: 'You' }));
    await user.type(form.getByRole('textbox'), 'Mine{Enter}');
    await waitFor(() => expect(cards('To do')).toEqual(['Mine', 'Task a']));
    expect(screen.getByRole('button', { name: 'All agents' })).toHaveAttribute('aria-pressed', 'true');
  });
});

describe('moving cards', () => {
  const place = () => document.querySelector('.panel-list > [aria-live=assertive]')?.textContent;

  it('walks through the lanes by keys, reads out every step, and starts the agent where it is dropped', async () => {
    const { user } = await open([task('a', { assignee: 'agent:bo' }), atWork()]);
    const grip = screen.getByRole('button', { name: 'Move Task a' });
    grip.focus();
    await user.keyboard('[Space]');
    expect(place()).toBe('Picked up. To do, 1 of 1');
    await user.keyboard('{ArrowUp}');
    expect(place()).toBe('In progress, 2 of 2. Dropping here starts Bo');
    await user.keyboard('{ArrowUp}');
    expect(place()).toBe('In progress, 1 of 2. Dropping here starts Bo');
    await user.keyboard('[Space]');
    await waitFor(() => expect(cards('In progress')).toEqual(['Task a', 'Task w']));
    await waitFor(() => expect(server.what()).toEqual(['POST a/execute', 'POST a/reorder']));
    expect(server.sent[1].body).toMatchObject({ targetStatus: 'in-progress', targetIndex: 0 });
    expect(screen.getByRole('button', { name: 'Move Task a' })).toHaveFocus();
  });

  it('puts a card on top of a folded lane, and the focus on the way to it', async () => {
    const { user } = await open([task('a'), task('d', { status: 'backlog' })]);
    screen.getByRole('button', { name: 'Move Task a' }).focus();
    await user.keyboard('[Space]{ArrowDown}');
    expect(place()).toBe('Backlog, 1 of 2');
    await user.keyboard('[Space]');
    await waitFor(() => expect(within(lane('Backlog')).getByText('Task a, Task d')).toBeInTheDocument());
    expect(server.sent[0].body).toMatchObject({ targetStatus: 'backlog', targetIndex: 0 });
    expect(screen.getByRole('button', { name: 'Show two in Backlog' })).toHaveFocus();
    await waitFor(() => expect(toast()?.text).toBe('Moved to Backlog.'));
  });

  it('leaves hidden cards where they are while one agent’s tasks show', async () => {
    const { user } = await open([task('a', { assignee: 'agent:ada' }), task('x', { columnOrder: 1 }), task('b', { assignee: 'agent:ada', columnOrder: 2 }), task('y', { columnOrder: 3 })]);
    await user.click(screen.getByRole('button', { name: 'Ada' }));
    screen.getByRole('button', { name: 'Move Task a' }).focus();
    await user.keyboard('[Space]{ArrowDown}[Space]');
    await waitFor(() => expect(server.sent[0]?.body).toMatchObject({ targetStatus: 'todo', targetIndex: 2 }));
  });
});

describe('the page of a task', () => {
  it('takes the place of the list and gives it back, with the focus on the card', async () => {
    const { user } = await open([task('a'), inReview()]);
    screen.getByRole('button', { name: 'Task r' }).focus();
    await user.keyboard('{Enter}');
    expect(await screen.findByText('Your call')).toBeInTheDocument();
    expect(document.querySelector('.panel-list')).not.toBeVisible();
    expect(screen.getByRole('button', { name: 'All tasks' })).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'All tasks' }));
    expect(page()).toBeNull();
    expect(screen.getByRole('button', { name: 'Task r' })).toHaveFocus();
  });

  it('goes back with Escape, but not from a field of its own that uses it', async () => {
    const { user } = await open([task('a', { description: 'Look at it.' })]);
    await press(user, 'Task a');
    await user.click(await screen.findByRole('button', { name: 'Change what is asked' }));
    await user.keyboard('{Escape}');
    expect(page()).not.toBeNull();
    screen.getByRole('button', { name: 'All tasks' }).focus();
    await user.keyboard('{Escape}');
    expect(page()).toBeNull();
  });

  it('comes back to the list after Approve, Send back and Delete', async () => {
    const { user } = await open([inReview('r'), inReview('s', { columnOrder: 1 }), task('a')]);
    await press(user, 'Task r');
    await user.click(within(await screen.findByText('Your call').then(() => page()!)).getByRole('button', { name: 'Approve' }));
    expect(page()).toBeNull();
    await waitFor(() => expect(toast()?.text).toBe('Approved.'));
    await press(user, 'Task s');
    await user.type(await screen.findByRole('textbox', { name: 'Tell Ada what to change' }), 'Shorter.');
    await user.click(screen.getByRole('button', { name: 'Send back' }));
    expect(page()).toBeNull();
    await waitFor(() => expect(toast()?.text).toBe('Sent back. Ada is on it again.'));
    expect(server.sent.find(({ what }) => what === 'POST s/reject')?.body.note).toBe('Shorter.');
    await press(user, 'Task a');
    await user.click(await screen.findByRole('button', { name: 'Delete this task' }));
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    expect(page()).toBeNull();
    expect(cards('To do')).toEqual([]);
    act(() => toast()?.undo?.());
    expect(cards('To do')).toEqual(['Task a']);
    expect(server.what()).not.toContain('DELETE a');
  });

  it('keeps what was typed over a look at another task', async () => {
    const { user } = await open([inReview(), task('a')]);
    await press(user, 'Task r');
    await user.type(await screen.findByRole('textbox', { name: 'Tell Ada what to change' }), 'Shorter.');
    await user.click(screen.getByRole('button', { name: 'All tasks' }));
    await press(user, 'Task a');
    await screen.findByText('Details');
    await user.click(screen.getByRole('button', { name: 'All tasks' }));
    await press(user, 'Task r');
    expect(await screen.findByRole('textbox', { name: 'Tell Ada what to change' })).toHaveValue('Shorter.');
  });

  it('says why a run failed while it is open, and offers another try', async () => {
    const { user } = await open([atWork()]);
    await press(user, 'Task w');
    expect(await screen.findByRole('button', { name: 'Stop' })).toBeInTheDocument();
    server.tasks = [{ ...atWork(), version: 2, status: 'todo', run: { ...running, status: 'error', error: 'The model did not answer.' } }];
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    // The board behind the page knows it first; the page reads the whole task again
    expect(await within(page()!).findByText('The model did not answer.')).toBeInTheDocument();
    await user.click(await within(page()!).findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(server.what()).toEqual(['POST w/execute']));
  });

  it('closes when somebody deletes the task, and says so', async () => {
    const { user } = await open([task('a'), task('b', { columnOrder: 1 })]);
    await press(user, 'Task a');
    await screen.findByText('Details');
    server.tasks = [task('b')];
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await waitFor(() => expect(page()).toBeNull());
    expect(toast()?.text).toBe('This task is gone from the board.');
  });

  it('forgets without a word a page that was open before a reload and is gone since', async () => {
    sessionStorage.setItem('nerve-panel-page:tasks', 'gone');
    await open([task('a')]);
    await waitFor(() => expect(page()).toBeNull());
    expect(tell).not.toHaveBeenCalled();
  });

  it('opens the chat of its run', async () => {
    const onOpenSession = vi.fn();
    const { user } = await open([inReview()], { onOpenSession });
    await press(user, 'Task r');
    await user.click(await screen.findByRole('button', { name: 'Open the chat' }));
    expect(onOpenSession).toHaveBeenCalledWith('agent:ada:subagent:1');
  });
});

describe('list and page side by side', () => {
  const beside = { wide: true };

  it('opens the one that needs you first, tints its card, and keeps it while it is read', async () => {
    const { user } = await open([task('a'), atWork(), inReview()], { panel: beside });
    expect(await screen.findByText('Your call')).toBeInTheDocument();
    expect(document.querySelector('[data-picked]')).toHaveAttribute('data-card', 'r');
    server.tasks = [inReview('new', { columnOrder: 0 }), { ...inReview(), columnOrder: 1 }, task('a')];
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await waitFor(() => expect(cards('Review')).toEqual(['Task new', 'Task r']));
    expect(document.querySelector('[data-picked]')).toHaveAttribute('data-card', 'r');
    await user.click(within(page()!).getByRole('button', { name: 'Approve' }));
    expect(document.querySelector('[data-picked]')).toHaveAttribute('data-card', 'new');
  });

  it('keeps its two halves when there is nothing to show', async () => {
    const { user } = await open([], { panel: beside });
    expect(page()).toHaveTextContent('Tasks open here');
    await user.click(screen.getByRole('button', { name: 'New task' }));
    await user.keyboard('First{Enter}');
    expect(await within(page()!).findByText('Details')).toBeInTheDocument();
  });
});

describe('when the board cannot be read', () => {
  const cut = { since: new Date(2026, 10, 23, 10, 24).getTime(), trying: false, tryNow: vi.fn() };

  it('says that a first load failed, and never that the board is empty', async () => {
    server = new TestServer([task('a')]);
    server.broken = 503;
    const { user } = await draw();
    expect(await screen.findByRole('alert')).toHaveTextContent('The tasks did not load');
    expect(screen.queryByRole('region')).toBeNull();
    server.broken = null;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(cards('To do')).toEqual(['Task a']));
  });

  it('keeps the tasks when a reload fails, with one line and Retry', async () => {
    const { user } = await open([task('a')]);
    server.broken = 500;
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(await screen.findByText(/^Could not refresh tasks\./)).toBeInTheDocument();
    expect(cards('To do')).toEqual(['Task a']);
    server.broken = null;
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByText(/Could not refresh/)).toBeNull());
  });

  it('keeps an empty board an empty board when a reload fails', async () => {
    await open([]);
    server.broken = 500;
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(await screen.findByText(/^Could not refresh tasks\./)).toBeInTheDocument();
    expect(lane('Review')).toBeInTheDocument();
  });

  it('dims what would change something without a connection, and keeps the words of a new task', async () => {
    const { user, change } = await open([inReview(), task('a')]);
    await user.click(screen.getByRole('button', { name: 'New task' }));
    await user.keyboard('Not lost');
    change({ lost: cut });
    expect(screen.getByRole('alert')).toHaveTextContent('Not connected since');
    for (const name of ['Approve', 'New task', 'Move Task a', 'Add']) expect(screen.getByRole('button', { name })).toHaveAttribute('aria-disabled', 'true');
    screen.getByRole('textbox', { name: 'What needs doing?' }).focus();
    await user.keyboard('{Enter}');
    expect(screen.getByText('Not connected, so the task was not added. Your words stay here.')).toBeInTheDocument();
    expect(server.sent).toEqual([]);
    // Neither a pointer nor a key picks a card up
    fireEvent.pointerDown(screen.getByRole('article', { name: 'Task a' }), { button: 0, isPrimary: true, clientX: 1, clientY: 1 });
    fireEvent.pointerMove(document, { clientX: 60, clientY: 60 });
    expect(document.querySelector('[data-hand]')).toBeNull();
    // A page still opens
    await user.keyboard('{Escape}');
    await press(user, 'Task a');
    expect(await screen.findByText('Details')).toBeInTheDocument();
  });
});
