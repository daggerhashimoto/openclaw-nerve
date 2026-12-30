import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentIdentityProvider } from '@/features/identity/agentIdentity';
import { KanbanPanel } from './KanbanPanel';
import { TasksTab } from './TasksTab';
import { LIST_BOARDS, LIST_CARDS, type WorkboardCard } from './lib/workboard';
import { TestServer } from './testServer';
import { makeTask } from './testTasks';

vi.mock('@/contexts/SessionContext', () => ({
  useSessionContext: () => ({ sessions: [], agentStatus: {}, identityNames: { ops: 'Ada' }, currentSession: 'agent:ops:main' }),
}));
vi.mock('@/contexts/GatewayContext', () => ({ useGateway: () => gateway, useGatewayOptional: () => gateway }));
vi.mock('@/features/questions/QuestionsContext', () => ({ useQuestionsContext: () => null, useAskedQuestions: () => null }));
vi.mock('@/features/progress/useProgressCard', () => ({ useProgressCard: () => ({ card: null }) }));
vi.mock('@/features/markdown/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));

function card(id: string, change: Partial<WorkboardCard> = {}): WorkboardCard {
  return { id, boardId: 'default', title: `Inspect ${id}`, priority: 'normal', status: 'running', labels: [], createdAt: 1, updatedAt: 2, ...change };
}

let cards: WorkboardCard[];
const gateway = {
  viewerEpoch: 0, connectionEpoch: 1, connectionState: 'connected', methods: new Set([LIST_BOARDS, LIST_CARDS]),
  subscribe: () => () => {},
  rpc: vi.fn(async (method: string, params: { boardId?: string }): Promise<unknown> => {
    if (method === LIST_BOARDS) {
      const boards = [{ id: 'default', name: 'Inbox' }, { id: 'nerve', name: 'Release' }].map((board) => {
        const active = cards.filter((item) => item.boardId === board.id).length;
        return { ...board, active, total: active, updatedAt: 2 };
      });
      return { boards };
    }
    if (method !== LIST_CARDS) throw new Error(`Unexpected method ${method}`);
    return { cards: cards.filter((item) => item.boardId === params.boardId).map((item) => ({
      ...item, metadata: { automation: { boardId: item.boardId } },
    })) };
  }),
};

beforeEach(() => {
  gateway.viewerEpoch++;
  gateway.connectionState = 'connected';
  gateway.methods = new Set([LIST_BOARDS, LIST_CARDS]);
  cards = [card('one'), card('two', { boardId: 'nerve', status: 'blocked' })];
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  new TestServer([makeTask({ title: 'Local task' })]);
});
afterEach(() => {
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

const source = () => screen.getByRole('combobox', { name: 'Task source' });

function holdLastPage(first: WorkboardCard) {
  const page = Promise.withResolvers<unknown>();
  gateway.rpc
    .mockResolvedValueOnce({ boards: [{ id: 'default', name: 'Inbox', active: 2, total: 3 }] })
    .mockResolvedValueOnce({
      cards: [first, { ...card('old'), metadata: { archivedAt: 1 } }],
      nextCursor: { id: 'old', position: 2, createdAt: 1 },
    })
    .mockReturnValueOnce(page.promise);
  return page;
}

describe('OpenClaw Workboard', () => {
  it('keeps duplicate IDs on separate boards distinct, uses the agent avatar and returns keyboard focus without touching Nerve', async () => {
    const user = userEvent.setup();
    cards = [card('one', { status: 'review' }), card('two', { status: 'blocked' }),
      card('one', { boardId: 'nerve', title: 'Deploy', agentId: 'ops', notes: '<b>Plain notes</b>' }), card('three', { status: 'done' })];
    render(<AgentIdentityProvider value={{ ops: { avatarUrl: '/avatar/ops' } }}><KanbanPanel /></AgentIdentityProvider>);
    const deploy = await screen.findByRole('button', { name: /Deploy/ });
    expect(screen.getAllByRole('region').map((lane) => lane.getAttribute('aria-label'))).toEqual(['Running', 'Blocked', 'Review']);
    expect(deploy).toHaveTextContent('Ada · Release');
    expect(deploy.querySelector('img')).toHaveAttribute('src', '/avatar/ops');
    deploy.focus();
    await user.keyboard('{Enter}');
    const details = within(screen.getByRole('complementary', { name: 'Deploy' }));
    expect(details.getByText('<b>Plain notes</b>')).toBeVisible();
    expect(details.getByRole('button', { name: 'Back to tasks' })).toHaveFocus();
    expect(details.queryByRole('textbox')).toBeNull();
    await user.keyboard('{Escape}');
    expect(deploy).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Show completed' }));
    expect(screen.getByRole('region', { name: 'Done' })).toHaveTextContent('Inspect three');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps filters usable and counts provisional until the last page arrives', async () => {
    const user = userEvent.setup();
    const { resolve } = holdLastPage(card('closed', { status: 'done' }));
    render(<KanbanPanel />);
    expect(await screen.findByText(/Read 2 of 3/)).toHaveTextContent('0 open so far');
    expect(screen.queryByText(/All tasks are done|No tasks on this board/)).toBeNull();
    expect(source()).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Show completed' }));
    expect(screen.getByText('Inspect closed')).toBeVisible();
    const search = screen.getByRole('searchbox');
    await user.type(search, 'later');
    expect(screen.queryByText('No matching tasks.')).toBeNull();
    await act(async () => resolve({ cards: [card('later')] }));
    expect(await screen.findByText('Inspect later')).toBeVisible();
    expect(search).toHaveFocus();
    expect(screen.getByRole('status')).toHaveTextContent('1 open');
    expect(screen.queryByText(/so far/)).toBeNull();
  });

  it('reveals Retry if a later page fails while a partial card is open', async () => {
    const { reject } = holdLastPage(card('first'));
    render(<KanbanPanel />);
    await userEvent.setup().click(await screen.findByRole('button', { name: /Inspect first/ }));
    expect(screen.getByRole('complementary')).toBeVisible();
    await act(async () => reject(new Error('Page failed')));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load Workboard');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled();
    expect(screen.queryByRole('complementary')).toBeNull();
    expect(screen.queryByText(/so far/)).toBeNull();
  });

  it('searches past the drawn page, and a new query starts at the first page', async () => {
    const user = userEvent.setup();
    cards = Array.from({ length: 62 }, (_, index) => card(String(index)));
    render(<KanbanPanel />);
    const lane = within(await screen.findByRole('region', { name: 'Running' }));
    expect(lane.queryByText('Inspect 61')).toBeNull();
    await user.click(lane.getByRole('button', { name: 'Show 12 more' }));
    expect(lane.getByRole('button', { name: /Inspect 50/ })).toHaveFocus();
    const search = screen.getByRole('searchbox', { name: 'Search tasks' });
    await user.type(search, '61');
    expect(screen.getByText('Inspect 61')).toBeVisible();
    await user.keyboard('{Escape}');
    expect(screen.queryByText('Inspect 61')).toBeNull();
    await user.type(search, '61');
    expect(screen.getByText('Inspect 61')).toBeVisible();
  });

  it('keeps the chosen board from the side tab, but not a previous viewer’s board, search or details', async () => {
    const user = userEvent.setup();
    const openBoard = vi.fn();
    const view = render(<TasksTab onOpenBoard={openBoard} />);
    await user.selectOptions(source(), await screen.findByRole('option', { name: 'Release' }));
    await user.click(screen.getByRole('button', { name: 'Open board' }));
    expect(openBoard).toHaveBeenCalledOnce();
    view.rerender(<KanbanPanel />);
    expect(source()).toHaveDisplayValue('Release');
    await user.type(screen.getByRole('searchbox'), 'two');
    await user.click(await screen.findByRole('button', { name: /Inspect two/ }));
    gateway.viewerEpoch++;
    cards = [card('new')];
    view.rerender(<KanbanPanel />);
    expect(source()).toHaveDisplayValue('All boards');
    expect(screen.getByRole('searchbox')).toHaveValue('');
    expect(screen.queryByRole('complementary')).toBeNull();
    expect(await screen.findByText('Inspect new')).toBeVisible();
  });

  it('retains a path to local tasks after a Workboard read fails', async () => {
    gateway.rpc.mockRejectedValueOnce(new Error('Gateway unavailable'));
    const user = userEvent.setup();
    render(<KanbanPanel />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load Workboard');
    await user.selectOptions(source(), screen.getByRole('option', { name: 'Nerve' }));
    expect(await screen.findByRole('button', { name: 'Local task' })).toBeVisible();
    await user.selectOptions(source(), screen.getByRole('option', { name: 'All boards' }));
    expect(await screen.findByText('Inspect one')).toBeVisible();
  });

  it.each(['panel', 'board'])('keeps a Workboard picked while the line is down in the %s, and shows it on reconnect', async (place) => {
    const user = userEvent.setup();
    const shown = () => (place === 'panel' ? <TasksTab /> : <KanbanPanel />);
    const view = render(shown());
    await user.selectOptions(source(), await screen.findByRole('option', { name: 'Inbox' }));
    expect(await screen.findByText('Inspect one')).toBeVisible();
    gateway.connectionState = 'reconnecting';
    view.rerender(shown());
    await user.selectOptions(source(), screen.getByRole('option', { name: 'All boards' }));
    await user.selectOptions(source(), screen.getByRole('option', { name: 'Release' }));
    expect(source()).toHaveDisplayValue('Release');
    expect(screen.queryByText('Local task')).toBeNull();
    await user.click(screen.getByText(/OpenClaw Workboard · Read-only/));
    cards = [card('one'), card('two', { boardId: 'nerve', title: 'Ship it' })];
    gateway.connectionState = 'connected';
    gateway.connectionEpoch++;
    view.rerender(shown());
    expect(await screen.findByText('Ship it')).toBeVisible();
    expect(source()).toHaveDisplayValue('Release');
  });

  it('says it waits for the line, not that a board nobody read is empty, and closes a partial card', async () => {
    const user = userEvent.setup();
    holdLastPage(card('first'));
    const view = render(<KanbanPanel />);
    await user.click(await screen.findByRole('button', { name: /Inspect first/ }));
    gateway.connectionState = 'reconnecting';
    view.rerender(<KanbanPanel />);
    expect(screen.queryByRole('complementary')).toBeNull();
    expect(source()).toHaveDisplayValue('All boards');
    expect(screen.getByText(/Not connected/)).toBeVisible();
    expect(screen.queryByText(/No tasks on this board|Loading/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Refresh Workboard' })).toBeDisabled();
    gateway.connectionState = 'connected';
    gateway.connectionEpoch++;
    view.rerender(<KanbanPanel />);
    expect(await screen.findByText('Inspect one')).toBeVisible();
    expect(screen.queryByText(/Not connected/)).toBeNull();
  });

  it('opens an explicit local link, then honors a new task event even after switching back to Workboard', async () => {
    const user = userEvent.setup();
    const view = render(<KanbanPanel initialTaskId="one" />);
    expect(await screen.findByRole('textbox', { name: 'Title' })).toHaveValue('Local task');
    view.rerender(<KanbanPanel />);
    await user.click(screen.getByRole('button', { name: 'All tasks' }));
    await user.selectOptions(source(), screen.getByRole('option', { name: 'All boards' }));
    await screen.findByText('Inspect one');
    act(() => { window.dispatchEvent(new Event('nerve:open-create-task')); });
    expect(await screen.findByRole('textbox', { name: 'What needs doing?' })).toHaveFocus();
    expect(source()).toHaveDisplayValue('Nerve');
    await user.keyboard('{Escape}');
  });

  it('does not replace a local draft when the gateway begins advertising Workboard', async () => {
    gateway.methods.clear();
    const user = userEvent.setup();
    const view = render(<KanbanPanel />);
    await user.click(await screen.findByRole('button', { name: 'New task' }));
    const field = await screen.findByRole('textbox', { name: 'What needs doing?' });
    await user.type(field, 'Keep this');
    gateway.methods = new Set([LIST_BOARDS, LIST_CARDS]);
    view.rerender(<KanbanPanel />);
    expect(source()).toHaveDisplayValue('Nerve');
    expect(field).toHaveFocus();
    expect(field).toHaveValue('Keep this');
    await user.keyboard('{Escape}');
  });
});
