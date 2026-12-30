import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentIdentityProvider } from '@/features/identity/agentIdentity';
import { KanbanPanel } from './KanbanPanel';
import { TasksTab } from './TasksTab';
import { GatewayRequestError } from '@/lib/gatewayRequestError';
import { LIST_BOARDS, LIST_CARDS, MOVE_CARD, UPDATE_CARD, type WorkboardCard } from './lib/workboard';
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
      ...item, metadata: { automation: { boardId: item.boardId }, links: item.links },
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

/** The gateway keeps one card, the way it does: a change comes back as the whole card with a new time. */
function takeChanges(answer?: (method: string) => Promise<unknown>) {
  gateway.methods = new Set([LIST_BOARDS, LIST_CARDS, MOVE_CARD, UPDATE_CARD]);
  const read = gateway.rpc.getMockImplementation()!;
  const wrote = vi.fn();
  gateway.rpc.mockImplementation(async (method, params) => {
    if (method !== MOVE_CARD && method !== UPDATE_CARD) return read(method, params);
    wrote(method, params);
    if (answer) return answer(method);
    const { id, status, patch } = params as { id: string; status?: WorkboardCard['status']; patch?: { agentId: string | null } };
    const old = cards.find((item) => item.id === id)!;
    const next = { ...old, ...(status && { status }), ...(patch && { agentId: patch.agentId ?? undefined }), updatedAt: old.updatedAt + 1 };
    cards = cards.map((item) => (item === old ? next : item));
    return { card: { ...next, metadata: { automation: { boardId: next.boardId } } } };
  });
  return { wrote, restore: () => gateway.rpc.mockImplementation(read) };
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

  describe('as a graph', () => {
    const showGraph = async () => {
      const user = userEvent.setup();
      render(<KanbanPanel />);
      await user.click(await screen.findByRole('button', { name: 'Show as a graph' }));
      return user;
    };

    it('draws linked tasks, traces the chain of one, and follows the search and Done', async () => {
      cards = [
        card('root', { title: 'Ship the feature', agentId: 'ops', links: [{ type: 'child', targetCardId: 'leaf' }] }),
        card('leaf', { title: 'Write the tests', status: 'todo', links: [{ type: 'parent', targetCardId: 'root' }] }),
        card('side', { title: 'Unrelated chore', status: 'todo', links: [{ type: 'blocks', targetCardId: 'old' }] }),
        card('old', { title: 'Finished chore', status: 'done' }),
        card('alone'),
      ];
      const user = await showGraph();
      const graph = screen.getByRole('group', { name: 'Task graph' });
      expect(graph.querySelectorAll('.workboard-dag-edge')).toHaveLength(1);
      expect(screen.getByText(/2 linked tasks, 2 without links not shown/)).toBeVisible();
      expect(screen.queryByRole('region')).toBeNull();
      await user.click(screen.getByRole('button', { name: 'Show completed' }));
      expect(screen.getByText(/4 linked tasks, 1 without/)).toBeVisible();
      const root = screen.getByRole('button', { name: /Ship the feature/ });
      expect(root).toHaveTextContent('Running · Ada');
      await user.click(root);
      expect(root).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByRole('button', { name: /Unrelated chore/ })).toHaveAttribute('data-dim');
      expect(screen.getByRole('button', { name: /Write the tests/ })).not.toHaveAttribute('data-dim');
      await user.type(screen.getByRole('searchbox'), 'chore');
      expect(screen.queryByRole('button', { name: /Ship the feature/ })).toBeNull();
      expect(screen.getByRole('button', { name: /Unrelated chore/ })).not.toHaveAttribute('data-dim');
      await user.keyboard('{Escape}');
      await user.click(screen.getByRole('button', { name: 'Show as a graph' }));
      expect(screen.getByText('Inspect alone')).toBeVisible();
    });

    it('only draws a link it guessed, and writes nothing', async () => {
      cards = [card('one', { title: 'Plan: step 1' }), card('two', { title: 'Plan: step 2', status: 'triage' })];
      gateway.methods.add(MOVE_CARD).add(UPDATE_CARD);
      gateway.rpc.mockClear();
      await showGraph();
      expect(screen.getByRole('group', { name: 'Task graph' }).querySelectorAll('.workboard-dag-edge[data-hint]')).toHaveLength(1);
      expect(screen.getByText(/1 link guessed from the text dotted/)).toBeVisible();
      expect(new Set(gateway.rpc.mock.calls.map(([method]) => method))).toEqual(new Set([LIST_BOARDS, LIST_CARDS]));
    });

    it('says what the lines show, and the chain of a picked task', async () => {
      cards = [
        card('root', { title: 'Plan: step 1', links: [{ type: 'child', targetCardId: 'far' }] }),
        card('leaf', { title: 'Plan: step 2', links: [{ type: 'blocks', targetCardId: 'end' }] }),
        card('end', { title: 'Ship it' }),
        card('far', { title: 'Tell the others' }),
      ];
      const user = await showGraph();
      const task = (name: RegExp) => screen.getByRole('button', { name });
      expect(task(/step 1/)).toHaveAccessibleDescription('Followed by 2 tasks: Tell the others, Plan: step 2 (guessed).');
      expect(task(/step 2/)).toHaveAccessibleDescription('Waits for 1 task: Plan: step 1 (guessed). Followed by 1 task: Ship it.');
      expect(task(/Ship it/)).toHaveAccessibleDescription('Waits for 1 task: Plan: step 2.');
      await user.click(task(/Ship it/));
      const said = screen.getByText('Chain of Ship it. Waits for 2 tasks: Plan: step 2, Plan: step 1 (guessed).');
      expect(said).toHaveAttribute('role', 'status');
      await user.click(task(/Ship it/));
      expect(said).toBeEmptyDOMElement();
    });

    it('keeps cards of one id on two boards apart, in their links, text and trace', async () => {
      cards = [
        card('a', { title: 'Inbox start', links: [{ type: 'blocks', targetCardId: 'b' }] }),
        card('b', { title: 'Inbox end' }),
        card('a', { boardId: 'nerve', title: 'Release: step 1' }),
        card('b', { boardId: 'nerve', title: 'Release: step 2' }),
        card('c', { boardId: 'nerve', title: 'Release notes' }),
      ];
      const user = await showGraph();
      expect(screen.getByText(/4 linked tasks, 1 without links not shown, 1 link guessed/)).toBeVisible();
      const task = (name: string) => screen.getByRole('button', { name: new RegExp(name) });
      expect(task('Inbox end')).toHaveAccessibleDescription('Waits for 1 task: Inbox start.');
      expect(task('Release: step 2')).toHaveAccessibleDescription('Waits for 1 task: Release: step 1 (guessed).');
      await user.click(task('Inbox start'));
      expect(task('Inbox start')).toHaveAttribute('aria-pressed', 'true');
      expect(task('Inbox end')).not.toHaveAttribute('data-dim');
      expect(task('Release: step 1')).toHaveAttribute('aria-pressed', 'false');
      expect(task('Release: step 1')).toHaveAttribute('data-dim');
      expect(task('Release: step 2')).toHaveAttribute('data-dim');
    });

    it('grows with the text size, lines and all', async () => {
      cards = [card('one', { links: [{ type: 'blocks', targetCardId: 'two' }] }), card('two')];
      await showGraph();
      const { style } = screen.getByRole('button', { name: /Inspect one/ });
      for (const side of ['left', 'top', 'width', 'height'] as const) expect(style[side]).toMatch(/^calc\(\d+ \* var\(--u\)\)$/);
      const canvas = document.querySelector<HTMLElement>('.workboard-dag-canvas')!;
      const [, , width, height] = canvas.querySelector('svg')!.getAttribute('viewBox')!.split(' ');
      expect(canvas.style.width).toBe(`calc(${width} * var(--u))`);
      expect(canvas.style.height).toBe(`calc(${height} * var(--u))`);
    });

    it('waits for the last page, and says so on a board without links', async () => {
      const { resolve } = holdLastPage(card('first'));
      await showGraph();
      expect(screen.getByText('The graph shows once all tasks are read.')).toBeVisible();
      await act(async () => resolve({ cards: [card('last')] }));
      expect(await screen.findByText(/No linked tasks here/)).toBeVisible();
    });
  });

  describe('with a gateway that takes changes', () => {
    let gate: ReturnType<typeof takeChanges>;
    const open = async (name: RegExp) => {
      const user = userEvent.setup();
      render(<KanbanPanel />);
      await user.click(await screen.findByRole('button', { name }));
      return user;
    };
    const field = (name: string) => screen.getByRole('combobox', { name });
    afterEach(() => gate.restore());

    it('moves a card and gives it another agent or none, on the page of the task', async () => {
      gate = takeChanges();
      const user = await open(/Inspect one/);
      expect(screen.queryByText(/Read-only/)).toBeNull();
      await user.selectOptions(field('Status'), 'Review');
      expect(gate.wrote).toHaveBeenLastCalledWith(MOVE_CARD, { id: 'one', expectedUpdatedAt: 2, status: 'review' });
      expect(field('Status')).toHaveDisplayValue('Review');
      expect(field('Status')).toHaveFocus();
      await user.selectOptions(field('Agent'), 'Ada');
      expect(gate.wrote).toHaveBeenLastCalledWith(UPDATE_CARD, { id: 'one', expectedUpdatedAt: 3, patch: { agentId: 'ops' } });
      expect(field('Agent')).toHaveDisplayValue('Ada');
      await user.selectOptions(field('Agent'), 'Unassigned');
      expect(gate.wrote).toHaveBeenLastCalledWith(UPDATE_CARD, expect.objectContaining({ patch: { agentId: null } }));
      await user.keyboard('{Escape}');
      expect(screen.getByRole('region', { name: 'Review' })).toHaveTextContent('Inspect one');
      expect(fetch).not.toHaveBeenCalled();
    });

    it('keeps the page of a task moved to Done, which the list no longer shows', async () => {
      gate = takeChanges();
      const user = await open(/Inspect one/);
      await user.selectOptions(field('Status'), 'Done');
      expect(field('Status')).toHaveDisplayValue('Done');
      await user.keyboard('{Escape}');
      expect(screen.queryByText('Inspect one')).toBeNull();
      expect(source()).toHaveFocus();
    });

    it('puts the status back when the gateway refuses, and says why', async () => {
      gate = takeChanges(async () => { throw new GatewayRequestError('card dependencies are not done.', 'workboard_error'); });
      const user = await open(/Inspect two/);
      await user.selectOptions(field('Status'), 'Ready');
      expect(await screen.findByRole('alert')).toHaveTextContent('Inspect two: card dependencies are not done.');
      expect(field('Status')).toHaveDisplayValue('Blocked');
      await user.keyboard('{Escape}');
      expect(screen.getByRole('alert')).toHaveTextContent('Inspect two');
    });

    it('shows the card as somebody else left it instead of writing over their change', async () => {
      const theirs = { ...card('one', { status: 'review', updatedAt: 9 }), metadata: {} };
      gate = takeChanges(async () => { throw new GatewayRequestError('card changed', 'workboard_conflict', { type: 'workboard_card_conflict', card: theirs }); });
      const user = await open(/Inspect one/);
      await user.selectOptions(field('Status'), 'Done');
      expect(await screen.findByRole('alert')).toHaveTextContent('changed in the meantime');
      expect(field('Status')).toHaveDisplayValue('Review');
    });

    it('takes one change at a time', async () => {
      const answer = Promise.withResolvers<unknown>();
      gate = takeChanges(() => answer.promise);
      const user = await open(/Inspect one/);
      await user.selectOptions(field('Status'), 'Review');
      expect(screen.getByText('Saving…')).toBeVisible();
      await user.selectOptions(field('Status'), 'Done');
      expect(gate.wrote).toHaveBeenCalledOnce();
      await act(async () => answer.reject(new Error('Timeout')));
      expect(screen.getByRole('alert')).toHaveTextContent('The gateway did not answer.');
      expect(field('Status')).toHaveDisplayValue('Running');
    });
  });
});
