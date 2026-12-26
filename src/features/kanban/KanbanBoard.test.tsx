import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KanbanTask } from './types';
import { TestServer } from './testServer';
import { makeTask, running } from './testTasks';

vi.mock('@/contexts/SessionContext', () => ({
  useSessionContext: () => ({ sessions: [], agentStatus: {}, agentName: 'Agent', identityNames: { ada: 'Ada' }, currentSession: 'agent:ada:main' }),
}));
vi.mock('@/contexts/GatewayContext', () => ({ useGateway: () => ({ methods: null, connectionState: 'connected' }), useGatewayOptional: () => null }));
vi.mock('@/features/questions/QuestionsContext', () => ({ useQuestionsContext: () => null, useAskedQuestions: () => null }));
vi.mock('@/features/progress/useProgressCard', () => ({ useProgressCard: () => ({ card: null }) }));

import { KanbanPanel } from './KanbanPanel';

const LANE = 200;
const HEAD = 48;
const HEIGHT = 100;
const GAP = 10;

/** Lanes of 200 side by side, a head of 48, cards of 100 with 10 between them. The board starts at 0, 0. */
function layOut(this: HTMLElement): DOMRect {
  const lanes = Array.from(document.querySelectorAll<HTMLElement>('[data-lane]'));
  const at = lanes.indexOf(this.closest<HTMLElement>('[data-lane]')!);
  if (this.dataset.card !== undefined) {
    const place = Array.from(lanes[at].querySelectorAll('[data-card]')).indexOf(this);
    return new DOMRect(at * LANE + GAP, HEAD + GAP + place * (HEIGHT + GAP), LANE - 2 * GAP, HEIGHT);
  }
  if (this.dataset.list !== undefined) return new DOMRect(at * LANE, HEAD, LANE, 700);
  if (this.dataset.lane !== undefined) return new DOMRect(at * LANE, 0, LANE, 800);
  return new DOMRect(0, 0, lanes.length * LANE, 800);
}

let server: TestServer;
const task = (id: string, change: Partial<KanbanTask> = {}) => makeTask({ id, creationId: `c-${id}`, title: `Task ${id}`, ...change });
const cards = (name: string) => within(screen.getByRole('region', { name })).queryAllByRole('article').map((card) => card.getAttribute('aria-label'));
const card = (name: string) => screen.getByRole('article', { name });
const inHand = () => document.querySelector('[data-hand]')?.getAttribute('aria-label') ?? null;
const said = () => document.querySelector('[aria-live="assertive"]')?.textContent;
/** The middle of a place in a lane. */
const spot = (lane: number, place: number) => ({ clientX: lane * LANE + 100, clientY: HEAD + GAP + place * (HEIGHT + GAP) + 20 });

async function open(tasks: KanbanTask[]) {
  server = new TestServer(tasks);
  render(<KanbanPanel />);
  await waitFor(() => expect(screen.queryAllByRole('article')).toHaveLength(tasks.length));
}

function press(target: Element, at: { clientX: number; clientY: number }, pointerType = 'mouse', button = 0) {
  fireEvent.pointerDown(target, { ...at, pointerId: 1, isPrimary: true, button, pointerType });
}
function move(at: { clientX: number; clientY: number }) {
  fireEvent.pointerMove(document, { ...at, pointerId: 1, isPrimary: true });
}
const letGo = () => fireEvent.pointerUp(document, { pointerId: 1, isPrimary: true });
/** Lets a card go and waits until it has landed. */
const drop = async () => {
  letGo();
  await waitFor(() => expect(inHand()).toBeNull());
};

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(layOut);
  for (const [name, value] of [['offsetWidth', 5 * LANE], ['offsetHeight', 800], ['clientHeight', 800], ['clientWidth', 5 * LANE], ['scrollHeight', 800], ['scrollWidth', 5 * LANE]] as const) {
    vi.spyOn(HTMLElement.prototype, name, 'get').mockReturnValue(value);
  }
  const style = window.getComputedStyle.bind(window);
  vi.spyOn(window, 'getComputedStyle').mockImplementation((element) => {
    const real = style(element);
    return new Proxy(real, { get: (target, key) => (key === 'rowGap' || key === 'paddingLeft' || key === 'paddingRight' || key === 'paddingTop' ? `${GAP}px` : key === 'fontSize' ? '15px' : Reflect.get(target, key, target)) });
  });
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('by mouse', () => {
  it('picks a card up anywhere on it after 5 pixels, and drops it where it is held', async () => {
    await open([task('a', { assignee: 'agent:ada' }), task('x', { status: 'in-progress' }), task('y', { status: 'in-progress', columnOrder: 1 })]);
    press(within(card('Task a')).getByRole('button', { name: 'Task a' }), spot(1, 0));
    move({ clientX: spot(1, 0).clientX + 4, clientY: spot(1, 0).clientY });
    expect(inHand()).toBeNull();
    move({ clientX: spot(1, 0).clientX + 9, clientY: spot(1, 0).clientY });
    expect(inHand()).toBe('Task a');
    move(spot(2, 1));
    await waitFor(() => expect(card('Task a')).toHaveTextContent('Dropping here starts Ada'));
    expect(card('Task a')).toHaveAttribute('data-edge', 'live');
    expect(document.querySelector('[data-over]')).toHaveAttribute('data-lane', 'in-progress');
    await drop();
    await waitFor(() => expect(server.what()).toEqual(['POST a/execute', 'POST a/reorder']));
    expect(cards('In progress')).toEqual(['Task x', 'Task a', 'Task y']);
    expect(server.sent[1].body).toEqual({ version: 2, targetStatus: 'in-progress', targetIndex: 1 });
  });

  it('makes room with the other cards and leaves nothing behind', async () => {
    await open([task('a'), task('x', { status: 'review' }), task('y', { status: 'review', columnOrder: 1 })]);
    press(card('Task a'), spot(1, 0));
    move(spot(2, 0));
    move(spot(3, 1));
    await waitFor(() => expect(card('Task y').style.transform).toBe('translateY(110px)'));
    expect(card('Task x').style.transform).toBe('');
    await drop();
    expect(document.querySelectorAll('[data-card][style*="translate"]')).toHaveLength(0);
    expect(document.querySelector('[data-carrying]')).toBeNull();
  });

  it('does not lift from a button, nor with another mouse button', async () => {
    await open([task('r', { status: 'review' })]);
    press(screen.getByRole('button', { name: 'Approve' }), spot(3, 0));
    move(spot(1, 0));
    letGo();
    press(card('Task r'), spot(3, 0), 'mouse', 2);
    move(spot(1, 0));
    letGo();
    expect(inHand()).toBeNull();
    expect(server.sent).toEqual([]);
  });

  it('puts the card back on Escape and beside the board, and sends nothing', async () => {
    await open([task('a')]);
    press(card('Task a'), spot(1, 0));
    move(spot(4, 0));
    const grip = screen.getByRole('button', { name: 'Move Task a' });
    expect(grip).toHaveFocus();
    // Used here, so it stops no reply and closes nothing
    expect(grip.closest('[data-owns-escape]')).not.toBeNull();
    fireEvent.keyDown(document, { code: 'Escape', key: 'Escape' });
    await waitFor(() => expect(said()).toBe('Put back.'));

    press(card('Task a'), spot(1, 0));
    move(spot(4, 0));
    move({ clientX: 5 * LANE + 60, clientY: 100 });
    await drop();
    expect(cards('To do')).toEqual(['Task a']);
    expect(server.sent).toEqual([]);
  });

  it('stops the agent with the move out of In progress, without an Undo', async () => {
    await open([task('a', { status: 'in-progress', assignee: 'agent:ada', run: running })]);
    press(card('Task a'), spot(2, 0));
    move(spot(1, 0));
    await waitFor(() => expect(card('Task a')).toHaveTextContent('Dropping here stops Ada'));
    await drop();
    await waitFor(() => expect(document.querySelector('.toast')).toHaveTextContent('Moved to To do. Ada stopped.'));
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    expect(server.tasks[0].run?.status).toBe('aborted');
  });
});

describe('by touch', () => {
  it('carries only by the grip, so a finger on the card still scrolls', async () => {
    await open([task('a')]);
    press(card('Task a'), spot(1, 0), 'touch');
    move(spot(4, 0));
    expect(inHand()).toBeNull();
    letGo();
    press(screen.getByRole('button', { name: 'Move Task a' }), spot(1, 0), 'touch');
    move(spot(4, 0));
    expect(inHand()).toBe('Task a');
    await drop();
    await waitFor(() => expect(cards('Done')).toEqual(['Task a']));
  });
});

describe('by keyboard', () => {
  it('reads every step out, drops with Space, and keeps the focus on the grip', async () => {
    await open([task('a', { assignee: 'agent:ada' }), task('b', { columnOrder: 1 }), task('x', { status: 'in-progress' })]);
    const user = userEvent.setup();
    const grip = () => screen.getByRole('button', { name: 'Move Task a' });
    expect(grip()).toHaveAccessibleDescription(/Press Space to pick the card up/);
    grip().focus();
    await user.keyboard(' ');
    expect(said()).toBe('Picked up. To do, 1 of 2');
    // dnd-kit listens for the next keys a moment later
    await act(async () => { await new Promise((done) => { setTimeout(done, 0); }); });
    await user.keyboard('{ArrowDown}');
    expect(said()).toBe('To do, 2 of 2');
    await user.keyboard('{ArrowRight}');
    expect(said()).toBe('In progress, 2 of 2. Dropping here starts Ada');
    await user.keyboard('{ArrowUp}');
    expect(said()).toBe('In progress, 1 of 2. Dropping here starts Ada');
    await user.keyboard(' ');
    await waitFor(() => expect(said()).toBe('Dropped in In progress, 1 of 2.'));
    await waitFor(() => expect(cards('In progress')).toEqual(['Task a', 'Task x']));
    await waitFor(() => expect(document.querySelector('.toast')).toHaveTextContent('Ada started.'));
    expect(grip()).toHaveFocus();
  });

  it.each(['{Escape}', '{Tab}'])('puts the card back on %s', async (key) => {
    await open([task('a')]);
    const user = userEvent.setup();
    screen.getByRole('button', { name: 'Move Task a' }).focus();
    await user.keyboard('{Enter}');
    await act(async () => { await new Promise((done) => { setTimeout(done, 0); }); });
    await user.keyboard(`{ArrowRight}${key}`);
    await waitFor(() => expect(said()).toBe('Put back.'));
    expect(screen.getByRole('button', { name: 'Move Task a' })).toHaveFocus();
    expect(server.sent).toEqual([]);
  });

  it('opens a card with Enter on its title instead of picking it up', async () => {
    await open([task('a')]);
    const user = userEvent.setup();
    screen.getByRole('button', { name: 'Task a' }).focus();
    await user.keyboard('{Enter}');
    expect(inHand()).toBeNull();
    expect(await screen.findByRole('complementary')).toBeInTheDocument();
  });
});

describe('the row of lane names', () => {
  it('goes to a lane', async () => {
    await open([task('a')]);
    const scroll = vi.mocked(Element.prototype.scrollIntoView);
    scroll.mockClear();
    const names = screen.getByRole('navigation', { name: 'Go to a lane' });
    expect(within(names).getAllByRole('button').map((one) => one.textContent)).toEqual(['Backlog 0', 'To do 1', 'In progress 0', 'Review 0', 'Done 0']);
    fireEvent.click(within(names).getByRole('button', { name: /Review/ }));
    expect(scroll.mock.contexts).toContain(screen.getByRole('region', { name: 'Review' }));
  });
});
