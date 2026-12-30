import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QuestionPrompt } from '@/features/questions/questionModel';
import type { KanbanTask } from './types';
import { resetTaskDrafts } from './lib/taskDrafts';
import { TestServer } from './testServer';
import { makeTask, running } from './testTasks';

const world = vi.hoisted(() => ({ prompts: {} as Record<string, unknown>, steps: null as unknown, currentSession: 'agent:ada:main', methods: null as ReadonlySet<string> | null }));

const SESSIONS = ['agent:ada:main', 'agent:bo:main', 'agent:ada:subagent:1'].map((sessionKey) => ({ sessionKey, key: sessionKey, identityName: sessionKey.includes('ada') ? 'Ada' : 'Bo' }));
vi.mock('@/contexts/SessionContext', () => ({
  useSessionContext: () => ({ sessions: SESSIONS, agentStatus: {}, agentName: 'Agent', identityNames: { ada: 'Ada', bo: 'Bo' }, currentSession: world.currentSession }),
}));
vi.mock('@/contexts/GatewayContext', () => ({ useGateway: () => ({ methods: world.methods, connectionState: 'connected' }), useGatewayOptional: () => null }));
vi.mock('@/features/questions/QuestionsContext', () => ({
  useAskedQuestions: () => ({ prompts: world.prompts, known: world.prompts, historyRedactions: [], canResolve: true }),
  useQuestionsContext: () => ({ state: { prompts: world.prompts, drafts: {}, steps: {}, submitting: {}, errors: {}, notices: {} }, toggleOption: vi.fn(), setFreeText: vi.fn(), setStep: vi.fn(), submit: vi.fn(), skip: vi.fn(), dismissNotice: vi.fn() }),
}));
vi.mock('@/features/progress/useProgressCard', () => ({ useProgressCard: () => ({ card: world.steps ? { steps: world.steps } : null }) }));
vi.mock('@/features/markdown/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div data-testid="markdown">{content}</div> }));

import { KanbanPanel } from './KanbanPanel';

const task = (id: string, change: Partial<KanbanTask> = {}) => makeTask({ id, creationId: `c-${id}`, title: `Task ${id}`, ...change });
const inReview = (change: Partial<KanbanTask> = {}) => task('r', { status: 'review', assignee: 'agent:ada', description: 'Do it.', result: 'It is done.', resultAt: 5, run: { ...running, status: 'done' }, ...change });

let server: TestServer;

async function open(tasks: KanbanTask[], props: Parameters<typeof KanbanPanel>[0] = {}) {
  server = new TestServer(tasks);
  const user = userEvent.setup();
  const view = render(<KanbanPanel {...props} />);
  await waitFor(() => expect(document.querySelector('.board-lanes, .board-state')?.textContent).toBeTruthy());
  return { user, ...view };
}
const lane = (name: string) => screen.getByRole('region', { name });
const cards = (name: string) => within(lane(name)).queryAllByRole('article').map((card) => card.getAttribute('aria-label'));
const page = () => screen.getByRole('complementary');
const openTask = async (user: ReturnType<typeof userEvent.setup>, title: string) => {
  await user.click(within(screen.getByRole('article', { name: title })).getByRole('button', { name: title }));
  await waitFor(() => expect(within(page()).getByText('Details')).toBeInTheDocument());
};
const toast = (words: string | RegExp) => waitFor(() => expect(document.querySelector('.toast')).toHaveTextContent(words));

// The text of a page loads late: it is here before the first test, however busy the machine is
beforeAll(async () => { await import('@/features/markdown/MarkdownRenderer'); });

beforeEach(() => {
  Object.assign(world, { prompts: {}, steps: null, currentSession: 'agent:ada:main', methods: null });
  for (const name of ['hasPointerCapture', 'setPointerCapture', 'releasePointerCapture', 'scrollIntoView'] as const) {
    Object.defineProperty(Element.prototype, name, { configurable: true, value: vi.fn(() => false) });
  }
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => {
  vi.unstubAllGlobals();
  resetTaskDrafts();
  sessionStorage.clear();
});

describe('the board', () => {
  it('shows the lanes of the config in their order, with their counts', async () => {
    await open([task('a'), task('b', { columnOrder: 1 }), task('c', { status: 'done' })]);
    expect(screen.getAllByRole('region').map((one) => one.getAttribute('aria-label'))).toEqual(['Backlog', 'To do', 'In progress', 'Review', 'Done']);
    expect(cards('To do')).toEqual(['Task a', 'Task b']);
    expect(within(lane('To do')).getByText('2 tasks')).toBeInTheDocument();
  });

  it('shows an own column’s title exactly as typed, and names one without a title from its key', async () => {
    server = new TestServer([task('a', { status: 'blocked' })]);
    server.columns = [{ key: 'todo', title: 'To Do', visible: true }, { key: 'blocked', title: 'Waiting for GitHub', visible: true }, { key: 'qa-on-phones', title: ' ', visible: true }, { key: 'done', title: 'Done', visible: false }];
    render(<KanbanPanel />);
    expect(await screen.findByRole('region', { name: 'Waiting for GitHub' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Qa on phones' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Done' })).toBeNull();
  });

  it('shows 50 cards of a lane at a time, with its whole count', async () => {
    const { user } = await open(Array.from({ length: 51 }, (_, i) => task(`n${i}`, { columnOrder: i })));
    expect(cards('To do')).toHaveLength(50);
    expect(within(lane('To do')).getByText('51 tasks')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Show 1 more' }));
    expect(cards('To do')).toHaveLength(51);
  });

  it('opens the page of cards that a task from elsewhere is on, with a way back to earlier ones', async () => {
    const { user } = await open(Array.from({ length: 112 }, (_, i) => task(`n${i}`, { columnOrder: i })), { initialTaskId: 'n60' });
    await waitFor(() => expect(cards('To do')[0]).toBe('Task n50'));
    expect(cards('To do')).toHaveLength(50);
    await user.click(screen.getByRole('button', { name: 'Show 50 earlier' }));
    expect(cards('To do')[0]).toBe('Task n0');
    await user.click(screen.getByRole('button', { name: 'Show 12 more' }));
    expect(cards('To do')).toHaveLength(112);
  });

  it('says what the lanes are for on an empty board, and starts the first task', async () => {
    const { user } = await open([]);
    expect(within(lane('Review')).getByText('Finished work waits here for your OK.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Add the first task' }));
    expect(screen.getByRole('textbox', { name: 'What needs doing?' })).toHaveFocus();
  });

  it('says that nothing matches, not that the board is empty, and clears the filters', async () => {
    const { user } = await open([task('a')], { initialFilters: { q: 'zebra', priority: ['high'], assignee: '', labels: [] } });
    expect(await screen.findByText('No task matches')).toBeInTheDocument();
    expect(screen.getByRole('searchbox', { name: 'Search tasks' })).toHaveValue('zebra');
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    await waitFor(() => expect(cards('To do')).toEqual(['Task a']));
    expect(screen.getByRole('searchbox', { name: 'Search tasks' })).toHaveValue('');
  });

  it('keeps the lanes and cards of the last answer until a new search has its own', async () => {
    const { user } = await open([task('a'), task('b', { title: 'Other', columnOrder: 1 })]);
    let answer!: () => void;
    const real = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (String(url).includes('q=')) await new Promise<void>((done) => { answer = done; });
      return real(url, init);
    });
    await user.type(screen.getByRole('searchbox', { name: 'Search tasks' }), 'other');
    await waitFor(() => expect(answer).toBeDefined());
    expect(cards('To do')).toEqual(['Task a', 'Other']);
    await act(async () => answer());
    await waitFor(() => expect(cards('To do')).toEqual(['Other']));
  });

  it('says why it did not load, and tries again', async () => {
    server = new TestServer([task('a')]);
    server.broken = 500;
    render(<KanbanPanel />);
    expect(await screen.findByText('The tasks did not load')).toBeInTheDocument();
    server.broken = null;
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(cards('To do')).toEqual(['Task a']));
  });

  it('keeps the last tasks when a reload fails, with Retry', async () => {
    const { user } = await open([task('a')]);
    server.broken = 500;
    fireEvent(document, new Event('visibilitychange'));
    expect(await screen.findByText(/Showing the last available tasks\./)).toBeInTheDocument();
    expect(cards('To do')).toEqual(['Task a']);
    server.broken = null;
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByText(/Showing the last/)).toBeNull());
  });
});

describe('a new task', () => {
  it('starts as a card on top of To do, with the agent of the open chat picked', async () => {
    const { user } = await open([task('a')]);
    await user.click(screen.getByRole('button', { name: 'New task' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    const form = within(lane('To do')).getByRole('group', { name: 'New task' });
    expect(within(form).getByRole('button', { name: 'Ada' })).toHaveAttribute('aria-pressed', 'true');
    await user.click(within(form).getByRole('button', { name: 'High priority' }));
    await user.type(within(form).getByRole('textbox'), 'Write the docs{Enter}');
    await waitFor(() => expect(cards('To do')).toEqual(['Write the docs', 'Task a']));
    expect(server.sent[0]).toEqual({ what: 'POST', body: { title: 'Write the docs', assignee: 'agent:ada', priority: 'high', status: 'todo' } });
    expect(server.sent[1]).toMatchObject({ what: 'POST made-1/reorder', body: { targetStatus: 'todo', targetIndex: 0 } });
    expect(screen.queryByRole('group', { name: 'New task' })).toBeNull();
  });

  it('opens for a request that was there before the board, once per request', async () => {
    const consumed = vi.fn();
    const { user, rerender } = await open([task('a')], { createTaskRequest: 11, onCreateTaskRequestConsumed: consumed });
    expect(await screen.findByRole('group', { name: 'New task' })).toBeInTheDocument();
    expect(consumed).toHaveBeenCalledTimes(1);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('group', { name: 'New task' })).toBeNull();
    rerender(<KanbanPanel createTaskRequest={11} onCreateTaskRequestConsumed={consumed} />);
    expect(screen.queryByRole('group', { name: 'New task' })).toBeNull();
    rerender(<KanbanPanel createTaskRequest={null} onCreateTaskRequestConsumed={consumed} />);
    rerender(<KanbanPanel createTaskRequest={12} onCreateTaskRequestConsumed={consumed} />);
    expect(screen.getByRole('group', { name: 'New task' })).toBeInTheDocument();
    expect(consumed).toHaveBeenCalledTimes(2);
  });

  it('opens for the event of the command palette', async () => {
    await open([task('a')]);
    act(() => { window.dispatchEvent(new Event('nerve:open-create-task')); });
    expect(screen.getByRole('group', { name: 'New task' })).toBeInTheDocument();
  });
});

describe('the page of a task', () => {
  it('opens a task that no lane shows, and says so once', async () => {
    const consumed = vi.fn();
    server = new TestServer([task('far', { title: 'Far away' })]);
    render(<KanbanPanel initialTaskId="far" onInitialTaskConsumed={consumed} initialFilters={{ q: 'zebra', priority: [], assignee: '', labels: [] }} />);
    expect(await screen.findByRole('textbox', { name: 'Title' })).toHaveValue('Far away');
    expect(consumed).toHaveBeenCalledTimes(1);
  });

  it('closes on Escape, uses the key up, and gives the focus back to its card', async () => {
    const { user } = await open([task('a')]);
    screen.getByRole('button', { name: 'Task a' }).focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByRole('button', { name: 'All tasks' })).toHaveFocus());
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => { document.activeElement!.dispatchEvent(escape); });
    expect(escape.defaultPrevented).toBe(true);
    expect(screen.queryByRole('complementary')).toBeNull();
    expect(screen.getByRole('button', { name: 'Task a' })).toHaveFocus();
  });

  it('shows each part only when it applies', async () => {
    const { user } = await open([task('a', { assignee: 'agent:ada' }), inReview()]);
    await openTask(user, 'Task a');
    const parts = () => within(page()).getAllByRole('heading', { level: 3 }).map((one) => one.textContent);
    expect(parts()).toEqual(['Asked', 'Waits for', 'Details']);
    expect(within(page()).getByText('Nobody is on it yet.')).toBeInTheDocument();
    await openTask(user, 'Task r');
    await waitFor(() => expect(parts()).toEqual(['Asked', 'Result', 'Your call', 'Details']));
    expect(within(page()).getByText('Ada is waiting for your review.')).toBeInTheDocument();
  });

  it('starts the agent, then shows a clock and Stop; Stop puts the card on top of To do', async () => {
    const { user } = await open([task('a', { assignee: 'agent:ada' }), task('b', { columnOrder: 1 })]);
    await openTask(user, 'Task a');
    await user.click(within(page()).getByRole('button', { name: 'Start Ada' }));
    await toast('Ada started.');
    await waitFor(() => expect(within(page()).getByText('Ada is working on it.')).toBeInTheDocument());
    expect(within(page()).queryByRole('button', { name: 'Delete this task' })).toBeNull();
    expect(within(page()).getByText('Moving it stops Ada')).toBeInTheDocument();
    await user.click(within(page()).getByRole('button', { name: 'Stop' }));
    await toast('Moved to To do. Ada stopped.');
    expect(cards('To do')).toEqual(['Task a', 'Task b']);
    expect(server.what()).toEqual(['POST a/execute', 'POST a/reorder']);
  });

  it('approves, closes, and leaves the card on top of Done', async () => {
    const { user } = await open([inReview(), task('d', { status: 'done' })]);
    await openTask(user, 'Task r');
    await user.click(within(page()).getByRole('button', { name: 'Approve' }));
    expect(screen.queryByRole('complementary')).toBeNull();
    await toast('Approved.');
    expect(cards('Done')).toEqual(['Task r', 'Task d']);
  });

  it('asks for words before it sends back, then sends them and starts the agent again', async () => {
    const { user } = await open([inReview()]);
    await openTask(user, 'Task r');
    const box = within(page()).getByRole('textbox', { name: 'Tell Ada what to change' });
    const button = (name: string) => within(page()).getByRole('button', { name });
    expect(button('Approve')).toHaveAttribute('data-variant', 'main');
    await user.click(button('Send back'));
    expect(within(page()).getByText('Say what to change first.')).toBeInTheDocument();
    expect(box).toHaveFocus();
    expect(server.sent).toEqual([]);
    await user.type(box, 'Shorter.');
    expect(button('Approve')).toHaveAttribute('data-variant', 'outline');
    expect(button('Send back')).toHaveAttribute('data-variant', 'main');
    await user.click(button('Send back'));
    await toast('Sent back. Ada is on it again.');
    expect(server.sent).toMatchObject([{ what: 'POST r/reject', body: { note: 'Shorter.', version: 1, start: true } }]);
    await openTask(user, 'Task r');
    expect(within(page()).getByText('Shorter.')).toBeInTheDocument();
  });

  it('keeps what was typed under Your call for a look at another task, and when sending it failed', async () => {
    const { user } = await open([inReview(), task('a')]);
    await openTask(user, 'Task r');
    await user.type(within(page()).getByRole('textbox', { name: 'Tell Ada what to change' }), 'Shorter.');
    await openTask(user, 'Task a');
    await openTask(user, 'Task r');
    const box = () => within(page()).getByRole('textbox', { name: 'Tell Ada what to change' });
    await waitFor(() => expect(box()).toHaveValue('Shorter.'));
    server.answers.set('POST r/reject', new TypeError('Failed to fetch'));
    await user.click(within(page()).getByRole('button', { name: 'Send back' }));
    await toast('The task was not sent back. Nerve did not answer.');
    await openTask(user, 'Task r');
    await waitFor(() => expect(box()).toHaveValue('Shorter.'));
  });

  it('says why a run failed while its page is open, and offers another try', async () => {
    const { user } = await open([task('a', { status: 'in-progress', assignee: 'agent:ada', run: running, version: 2 })]);
    await openTask(user, 'Task a');
    server.tasks = [task('a', { assignee: 'agent:ada', version: 3, run: { ...running, status: 'error', error: 'The mail server did not answer.' } })];
    fireEvent(document, new Event('visibilitychange'));
    await waitFor(() => expect(within(page()).getByText('The mail server did not answer.')).toBeInTheDocument());
    await user.click(within(page()).getByRole('button', { name: 'Try again' }));
    await toast('Ada started again.');
  });

  it('reads a missing result again without starting a run', async () => {
    const { user } = await open([task('a', { assignee: 'agent:ada', run: { ...running, status: 'error', resultUnavailable: true } })]);
    await openTask(user, 'Task a');
    await user.click(within(page()).getByRole('button', { name: 'Read it again' }));
    await toast('The result is here. It waits for your review.');
    expect(server.what()).toEqual(['POST a/retry-result']);
    await waitFor(() => expect(within(page()).getByText('Your call')).toBeInTheDocument());
  });

  it('shows the question of the run', async () => {
    world.prompts = { q: { id: 'q', sessionKey: 'agent:ada:subagent:1', createdAtMs: 1, status: 'pending', questions: [{ questionId: 'x', header: '', question: 'Which form?', options: [] }] } satisfies Partial<QuestionPrompt> };
    const { user } = await open([task('a', { status: 'in-progress', assignee: 'agent:ada', run: running })]);
    await user.click(screen.getByRole('button', { name: 'Answer' }));
    expect(await within(page()).findByText('Ada asks you something.')).toBeInTheDocument();
    expect(within(page()).getAllByText('Which form?').length).toBeGreaterThan(0);
  });

  it('opens the listed chat of the run, and offers none when there is none', async () => {
    const onOpenRun = vi.fn();
    const { user } = await open([inReview(), task('a', { run: { ...running, childSessionKey: 'agent:x:subagent:9', sessionKey: 'gone', parentSessionKey: 'agent:x:main', status: 'aborted' } })], { onOpenRun });
    await openTask(user, 'Task r');
    await user.click(within(page()).getByRole('button', { name: 'Open the chat' }));
    expect(onOpenRun).toHaveBeenCalledWith('r', 'agent:ada:subagent:1', expect.objectContaining({ q: '' }));
    await openTask(user, 'Task a');
    expect(within(page()).queryByRole('button', { name: 'Open the chat' })).toBeNull();
  });
});

describe('changing a task on its page', () => {
  it('saves the title on Enter and leaves everything else alone', async () => {
    const { user } = await open([task('a')]);
    await openTask(user, 'Task a');
    const title = within(page()).getByRole('textbox', { name: 'Title' });
    await user.clear(title);
    await user.type(title, 'Another title{Enter}');
    await waitFor(() => expect(cards('To do')).toEqual(['Another title']));
    expect(server.sent).toEqual([{ what: 'PATCH a', body: { title: 'Another title', version: 1, creationId: 'c-a' } }]);
  });

  it('gives the title up on Escape and keeps the page open', async () => {
    const { user } = await open([task('a')]);
    await openTask(user, 'Task a');
    const title = within(page()).getByRole('textbox', { name: 'Title' });
    await user.type(title, ' more{Escape}');
    expect(title).toHaveValue('Task a');
    expect(page()).toBeInTheDocument();
    expect(server.sent).toEqual([]);
  });

  it('keeps what was typed when somebody named it meanwhile, and saves it when asked again', async () => {
    const { user } = await open([task('a')]);
    await openTask(user, 'Task a');
    const title = within(page()).getByRole('textbox', { name: 'Title' });
    await user.clear(title);
    await user.type(title, 'Mine');
    server.tasks = [task('a', { title: 'Theirs', version: 4 })];
    await user.keyboard('{Enter}');
    expect(await within(page()).findByText(/Somebody named it “Theirs” meanwhile/)).toBeInTheDocument();
    expect(title).toHaveValue('Mine');
    await user.click(title);
    await user.keyboard('{Enter}');
    await waitFor(() => expect(server.tasks[0].title).toBe('Mine'));
  });

  describe('when the page has read somebody else’s change before one’s own is saved', () => {
    const theirs = async (change: Partial<KanbanTask>) => {
      server.tasks = [task('a', { description: 'Old text.', labels: ['old'], version: 4, ...change })];
      const reads = vi.mocked(fetch).mock.calls.length;
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
      await waitFor(() => expect(vi.mocked(fetch).mock.calls.length).toBeGreaterThan(reads + 1));
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 20); }); });
    };

    it('does not save over the text, and does when it is asked again', async () => {
      const { user } = await open([task('a', { description: 'Old text.' })]);
      await openTask(user, 'Task a');
      await user.click(await within(page()).findByRole('button', { name: 'Change what is asked' }));
      const box = within(page()).getByRole('textbox', { name: 'What is asked' });
      await user.type(box, ' And mine.');
      await theirs({ description: 'Their text.' });
      await user.keyboard('{Enter}');
      expect(await within(page()).findByText(/Somebody changed this meanwhile/)).toBeInTheDocument();
      expect(within(page()).getByText('Their text.')).toBeInTheDocument();
      expect(server.tasks[0].description).toBe('Their text.');
      expect(server.sent).toEqual([]);
      await user.click(box);
      await user.keyboard('{Enter}');
      await waitFor(() => expect(server.tasks[0].description).toBe('Old text. And mine.'));
    });

    it('does not save over the title', async () => {
      const { user } = await open([task('a')]);
      await openTask(user, 'Task a');
      const title = within(page()).getByRole('textbox', { name: 'Title' });
      await user.clear(title);
      await user.type(title, 'Mine');
      await theirs({ title: 'Theirs' });
      await user.keyboard('{Enter}');
      expect(await within(page()).findByText(/Somebody named it “Theirs” meanwhile/)).toBeInTheDocument();
      expect(server.tasks[0].title).toBe('Theirs');
    });

    it('does not save over the labels, and shows theirs', async () => {
      const { user } = await open([task('a', { labels: ['old'] })]);
      await openTask(user, 'Task a');
      const labels = await within(page()).findByRole('textbox', { name: 'Labels, separated by commas' });
      await user.click(labels);
      await user.clear(labels);
      await user.type(labels, 'mine');
      await theirs({ labels: ['theirs'] });
      await user.keyboard('{Enter}');
      expect(await within(page()).findByText(/Somebody set the labels to “theirs” meanwhile/)).toBeInTheDocument();
      expect(labels).toHaveValue('mine');
      expect(server.tasks[0].labels).toEqual(['theirs']);
      await user.click(labels);
      await user.keyboard('{Enter}');
      await waitFor(() => expect(server.tasks[0].labels).toEqual(['mine']));
    });

    it('does not set a priority that was chosen beside another one', async () => {
      const { user } = await open([task('a')]);
      await openTask(user, 'Task a');
      await user.click(await within(page()).findByRole('button', { name: /^Priority/ }));
      const high = screen.getByRole('menuitemradio', { name: 'High' });
      await theirs({ priority: 'critical' });
      await user.click(high);
      expect(await within(page()).findByText(/Somebody changed the priority meanwhile/)).toBeInTheDocument();
      expect(server.tasks[0].priority).toBe('critical');
    });
  });

  it('changes what is asked in place, and keeps a draft for the next look', async () => {
    const { user } = await open([task('a', { description: 'Old text.' }), task('b', { columnOrder: 1 })]);
    await openTask(user, 'Task a');
    await user.click(within(page()).getByRole('button', { name: 'Change what is asked' }));
    const box = () => within(page()).getByRole('textbox', { name: 'What is asked' });
    expect(box()).toHaveFocus();
    await user.type(box(), ' And new.');
    await openTask(user, 'Task b');
    await openTask(user, 'Task a');
    await waitFor(() => expect(box()).toHaveValue('Old text. And new.'));
    await user.click(box());
    await user.keyboard('{Enter}');
    await waitFor(() => expect(server.tasks[0].description).toBe('Old text. And new.'));
    await waitFor(() => expect(within(page()).queryByRole('textbox', { name: 'What is asked' })).toBeNull());
  });

  it('keeps the keyboard on the page when the button that was pressed goes away', async () => {
    const { user } = await open([task('a', { assignee: 'agent:ada' })]);
    await openTask(user, 'Task a');
    within(page()).getByRole('button', { name: 'Start Ada' }).focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(within(page()).queryByRole('button', { name: 'Start Ada' })).toBeNull());
    expect(page().contains(document.activeElement)).toBe(true);
    await waitFor(() => expect(within(page()).getByRole('button', { name: 'Stop' })).toBeInTheDocument());
    // The same press must not stop it again
    expect(within(page()).getByRole('button', { name: 'Stop' })).not.toHaveFocus();
  });

  it('cannot change title and text once an agent is on it', async () => {
    const { user } = await open([task('a', { status: 'in-progress', assignee: 'agent:ada', run: running, description: 'Text.' })]);
    await openTask(user, 'Task a');
    expect(within(page()).queryByRole('textbox', { name: 'Title' })).toBeNull();
    expect(within(page()).queryByRole('button', { name: 'Change what is asked' })).toBeNull();
    expect(within(page()).queryByRole('combobox', { name: 'Assigned to' })).toBeNull();
  });

  it('moves the task by its column, as dragging does', async () => {
    const { user } = await open([task('a', { assignee: 'agent:ada' }), task('b', { status: 'in-progress' })]);
    await openTask(user, 'Task a');
    expect(within(page()).getByText('In progress starts Ada')).toBeInTheDocument();
    await user.click(within(page()).getByRole('button', { name: 'Column: To do' }));
    await user.click(await screen.findByRole('menuitemradio', { name: 'In progress' }));
    await toast('Ada started.');
    expect(cards('In progress')).toEqual(['Task a', 'Task b']);
  });

  it('assigns, and sends null for nobody', async () => {
    const { user } = await open([task('a', { assignee: 'agent:ada' })]);
    await openTask(user, 'Task a');
    await user.click(within(page()).getByRole('combobox', { name: 'Assigned to' }));
    await user.click(await screen.findByRole('option', { name: 'Bo' }));
    await waitFor(() => expect(server.tasks[0].assignee).toBe('agent:bo'));
    await user.click(within(page()).getByRole('combobox', { name: 'Assigned to' }));
    await user.click(await screen.findByRole('option', { name: 'Nobody' }));
    await waitFor(() => expect(server.sent.at(-1)?.body.assignee).toBeNull());
  });

  it('closes the list of people on Escape and leaves the page open', async () => {
    const { user } = await open([task('a')]);
    await openTask(user, 'Task a');
    await user.click(within(page()).getByRole('combobox', { name: 'Assigned to' }));
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(page()).toBeInTheDocument();
  });

  it('saves labels as a list', async () => {
    const { user } = await open([task('a', { labels: ['docs'] })]);
    await openTask(user, 'Task a');
    const labels = within(page()).getByRole('textbox', { name: 'Labels, separated by commas' });
    await user.clear(labels);
    await user.type(labels, 'api, , growth {Enter}');
    await waitFor(() => expect(server.tasks[0].labels).toEqual(['api', 'growth']));
  });
});

describe('links', () => {
  it('add and remove a task it waits for, and never start or stop a run', async () => {
    const { user } = await open([task('a'), task('b', { columnOrder: 1 }), task('d', { status: 'done' })]);
    await openTask(user, 'Task a');
    await user.click(within(page()).getByRole('button', { name: 'Add a task it waits for' }));
    await user.type(within(page()).getByRole('searchbox', { name: 'Find a task' }), 'task');
    expect(within(page()).queryByRole('button', { name: /Task d/ })).toBeNull();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(server.tasks[0].prerequisiteIds).toEqual(['b']));
    expect(server.sent[0].body).toMatchObject({ prerequisiteCreations: [{ id: 'b', creationId: 'c-b' }] });
    expect(await within(page()).findByText('Only a note. It never starts or stops a run.')).toBeInTheDocument();
    await openTask(user, 'Task b');
    expect(await within(page()).findByText('Holds up')).toBeInTheDocument();
    await openTask(user, 'Task a');
    await user.click(await within(page()).findByRole('button', { name: 'No longer waits for Task b' }));
    await waitFor(() => expect(server.tasks[0].prerequisiteIds).toEqual([]));
    expect(server.what().every((what) => what.startsWith('PATCH'))).toBe(true);
  });

  it('says when a linked task is gone, and stops at 50', async () => {
    const { user } = await open([task('a', { prerequisiteIds: ['ghost', ...Array.from({ length: 49 }, (_, i) => `g${i}`)] })]);
    await openTask(user, 'Task a');
    expect(within(page()).getAllByText('No longer on the board')).toHaveLength(50);
    expect(within(page()).getByText('A task can wait for 50 others at most.')).toBeInTheDocument();
    expect(within(page()).queryByRole('button', { name: 'Add another' })).toBeNull();
  });

  it('reads the whole board for them while a filter hides a part of it', async () => {
    const { user } = await open([task('a', { prerequisiteIds: ['b'] }), task('b', { title: 'Other one', columnOrder: 1 })], { initialFilters: { q: 'task a', priority: [], assignee: '', labels: [] } });
    await openTask(user, 'Task a');
    expect(await within(page()).findByText('Other one')).toBeInTheDocument();
  });
});

describe('deleting on the page', () => {
  it('asks in the bar, takes the card away, and Undo brings it back untouched', async () => {
    const { user } = await open([task('a', { prerequisiteIds: ['b'] }), task('b', { columnOrder: 1 })]);
    await openTask(user, 'Task a');
    await user.click(within(page()).getByRole('button', { name: 'Delete this task' }));
    expect(within(page()).getByText('Delete this task?')).toBeInTheDocument();
    expect(within(page()).getByRole('button', { name: 'Keep it' })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(within(page()).queryByText('Delete this task?')).toBeNull();
    await user.click(within(page()).getByRole('button', { name: 'Delete this task' }));
    await user.click(within(page()).getByRole('button', { name: 'Delete' }));
    expect(screen.queryByRole('complementary')).toBeNull();
    expect(cards('To do')).toEqual(['Task b']);
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(cards('To do')).toEqual(['Task a', 'Task b']);
    expect(server.sent).toEqual([]);
  });

  it('sends the delete when the view is left', async () => {
    const { user, unmount } = await open([task('a')]);
    await openTask(user, 'Task a');
    await user.click(within(page()).getByRole('button', { name: 'Delete this task' }));
    await user.click(within(page()).getByRole('button', { name: 'Delete' }));
    expect(server.sent).toEqual([]);
    unmount();
    expect(server.what()).toEqual(['DELETE a']);
  });
});
