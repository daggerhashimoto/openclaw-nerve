import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NOTHING_ON_THE_WAY, publishOnTheWay } from '@/features/attention/onTheWay';
import type { ToastMessage } from '@/hooks/useToast';
import { makeTask, running } from '../testTasks';
import { laneOf } from '../lib/boardRows';
import { TaskRequestError, taskRequests } from '../lib/taskRequests';
import type { ShownTask } from '../lib/taskState';
import type { FetchTasksOutcome } from './useBoardPoll';
import { useTaskMoves } from './useTaskMoves';

const LANES: Record<string, string> = { backlog: 'Backlog', todo: 'To do', 'in-progress': 'In progress', review: 'Review', done: 'Done' };

const task = (id: string, change: Partial<ShownTask> = {}) => makeTask({ id, creationId: `c-${id}`, title: id, ...change });

/** A server of its own: it checks versions, and numbers lanes as the real one does. */
function startServer(start: ShownTask[]) {
  const server = { rows: start, outcome: 'ok' as FetchTasksOutcome };
  const change = (id: string, version: number, over: Partial<ShownTask>, index?: number) => {
    const found = server.rows.find((row) => row.id === id);
    if (!found) return Promise.reject(new TaskRequestError(404, { error: 'not_found' }));
    if (found.version !== version) return Promise.reject(new TaskRequestError(409, { error: 'version_conflict', latest: found }));
    const next = { ...found, ...over, version: version + 1 };
    const others = laneOf(server.rows, next.status).filter((row) => row.id !== id);
    others.splice(index ?? others.length, 0, next);
    server.rows = server.rows.map((row) => (row.id === id ? next : row)).map((row) => {
      const at = others.findIndex((one) => one.id === row.id);
      return at === -1 ? row : { ...row, columnOrder: at };
    });
    return Promise.resolve(server.rows.find((row) => row.id === id)!);
  };
  vi.spyOn(taskRequests, 'reorder').mockImplementation((id, { version, targetStatus, targetIndex }) => change(id, version, {
    status: targetStatus,
    ...(server.rows.find((row) => row.id === id)?.run?.status === 'running' && targetStatus !== 'in-progress' ? { run: { ...running, status: 'aborted' } } : {}),
  }, targetIndex));
  vi.spyOn(taskRequests, 'execute').mockImplementation((id, { version }) => change(id, version, { status: 'in-progress', run: running }));
  vi.spyOn(taskRequests, 'approve').mockImplementation((id, { version }) => change(id, version, { status: 'done' }));
  vi.spyOn(taskRequests, 'reject').mockImplementation((id, { version }) => change(id, version, { status: 'todo', run: undefined }));
  vi.spyOn(taskRequests, 'remove').mockImplementation((id, version) => {
    const found = server.rows.find((row) => row.id === id);
    if (found && found.version !== version) return Promise.reject(new TaskRequestError(409, { error: 'version_conflict', latest: found }));
    server.rows = server.rows.filter((row) => row.id !== id);
    return Promise.resolve();
  });
  return server;
}

function setUp(rows: ShownTask[], options: { filtered?: boolean; canStart?: boolean } = {}) {
  const server = startServer(rows);
  const toasts: ToastMessage[] = [];
  let show: (rows: ShownTask[]) => void = () => undefined;
  const fetchTasks = vi.fn(() => {
    if (server.outcome === 'ok') show(server.rows);
    return Promise.resolve(server.outcome);
  });
  const hook = renderHook(({ shown }) => useTaskMoves({
    rows: shown, filtered: false, canStart: true, ...options, fetchTasks, laneTitle: (status) => LANES[status], nameOf: () => 'Ada', tell: (toast) => { toasts.push(toast); },
  }), { initialProps: { shown: rows } });
  show = (next) => hook.rerender({ shown: next });
  return {
    server, toasts, fetchTasks, show,
    moves: () => hook.result.current,
    lane: (status: string) => laneOf(hook.result.current.rows, status).map((row) => row.id).join(' '),
    card: (id: string) => hook.result.current.rows.find((row) => row.id === id)!,
    unmount: hook.unmount,
  };
}

const said = (toasts: ToastMessage[]) => toasts.map((toast) => toast.text);
const settle = () => act(async () => { await new Promise((done) => { setTimeout(done, 0); }); });

beforeEach(() => { vi.useRealTimers(); });
afterEach(() => { vi.restoreAllMocks(); });

describe('useTaskMoves', () => {
  it('shows the card in its new place at once, and the toast when the server has it', async () => {
    const board = setUp([task('a'), task('b', { columnOrder: 1 }), task('c', { status: 'done' })]);
    act(() => board.moves().move(board.card('a'), 'done', 1));
    expect([board.lane('todo'), board.lane('done')]).toEqual(['b', 'c a']);
    expect(board.toasts).toEqual([]);
    await settle();
    expect(said(board.toasts)).toEqual(['Moved to Done.']);
    expect(board.lane('done')).toBe('c a');
    expect(board.card('a').pending).toBeUndefined();
  });

  it('starts an agent’s card where it was dropped, and it stays there after the board was read again', async () => {
    const board = setUp([task('a', { assignee: 'agent:ada' }), task('b', { status: 'in-progress' }), task('c', { status: 'in-progress', columnOrder: 1 })]);
    act(() => board.moves().move(board.card('a'), 'in-progress', 1));
    expect(board.card('a').pending).toBe('starts');
    await settle();
    expect(said(board.toasts)).toEqual(['Ada started.']);
    expect(board.lane('in-progress')).toBe('b a c');
    expect(board.server.rows.find((row) => row.id === 'a')).toMatchObject({ status: 'in-progress', columnOrder: 1, run: { status: 'running' } });
  });

  it('Undo after a start stops the agent and puts the card back in its old place', async () => {
    const board = setUp([task('x'), task('a', { assignee: 'agent:ada', columnOrder: 1 }), task('y', { columnOrder: 2 })]);
    act(() => board.moves().move(board.card('a'), 'in-progress', 0));
    await settle();
    act(() => board.toasts[0].undo!());
    expect(board.lane('todo')).toBe('x a y');
    await settle();
    expect(said(board.toasts)).toEqual(['Ada started.', 'Ada stopped. The card is back in To do.']);
    expect(board.toasts[1].undo).toBeUndefined();
    expect(board.server.rows.find((row) => row.id === 'a')).toMatchObject({ status: 'todo', columnOrder: 1, run: { status: 'aborted' } });
  });

  it('sends a second move of the same card with the version the first one returned', async () => {
    const board = setUp([task('a')]);
    act(() => board.moves().move(board.card('a'), 'backlog', 0));
    act(() => board.moves().move(board.card('a'), 'done', 0));
    expect(board.lane('done')).toBe('a');
    await settle();
    expect(vi.mocked(taskRequests.reorder).mock.calls.map(([, to]) => [to.version, to.targetStatus])).toEqual([[1, 'backlog'], [2, 'done']]);
    expect(board.lane('done')).toBe('a');
  });

  it('puts the card where the server has it when somebody else was faster, and says so', async () => {
    const board = setUp([task('a')]);
    board.server.rows = [task('a', { status: 'review', version: 5 })];
    act(() => board.moves().move(board.card('a'), 'done', 0));
    expect(board.lane('done')).toBe('a');
    await settle();
    expect(said(board.toasts)).toEqual(['Task was modified by someone else (board refreshed)']);
    expect([board.lane('done'), board.lane('review')]).toEqual(['', 'a']);
  });

  it('says it differently when the board could not be read again, or a newer read was faster', async () => {
    for (const [outcome, words] of [['failed', 'but refreshing the board failed'], ['superseded', '(refreshing board)']] as const) {
      const board = setUp([task('a')]);
      board.server.rows = [task('a', { version: 5 })];
      board.server.outcome = outcome;
      act(() => board.moves().move(board.card('a'), 'done', 0));
      await settle();
      expect(said(board.toasts)[0]).toContain(words);
    }
  });

  it('puts the card back and gives the reason when the agent cannot start', async () => {
    const board = setUp([task('a', { assignee: 'agent:ada' }), task('b', { columnOrder: 1 })]);
    vi.mocked(taskRequests.execute).mockRejectedValue(new TaskRequestError(409, { error: 'invalid_execution_target', details: 'No such agent' }));
    act(() => board.moves().move(board.card('a'), 'in-progress', 0));
    await settle();
    expect(said(board.toasts)).toEqual(['Ada could not start. No such agent.']);
    expect(board.lane('todo')).toBe('a b');
  });

  it('promises no start any more once the gateway has refused one for good', async () => {
    const board = setUp([task('a', { assignee: 'agent:ada' }), task('b', { assignee: 'agent:ada', columnOrder: 1 })]);
    vi.mocked(taskRequests.execute).mockRejectedValue(new TaskRequestError(501, { error: 'not here' }));
    expect(board.moves().dropWords(board.card('b'), 'in-progress')).toBe('Dropping here starts Ada');
    act(() => board.moves().move(board.card('a'), 'in-progress', 0));
    await settle();
    expect(board.lane('in-progress')).toBe('a');
    expect(board.moves().dropWords(board.card('b'), 'in-progress')).toBe('This gateway cannot start agents from here');
  });

  it('sends the visible neighbour while a filter hides cards, also on the way back', async () => {
    const board = setUp([task('a'), task('b', { columnOrder: 7 }), task('c', { status: 'done', columnOrder: 4 })], { filtered: true });
    act(() => board.moves().move(board.card('a'), 'done', 0));
    await settle();
    expect(vi.mocked(taskRequests.reorder).mock.lastCall?.[1].anchor).toEqual({ id: 'c', side: 'before' });
    act(() => board.toasts[0].undo!());
    await settle();
    expect(vi.mocked(taskRequests.reorder).mock.lastCall?.[1].anchor).toEqual({ id: 'b', side: 'before' });
  });

  it('approves onto the top of Done and undoes it back into Review', async () => {
    const board = setUp([task('a', { status: 'review' }), task('b', { status: 'done' })]);
    act(() => board.moves().approve(board.card('a')));
    expect(board.lane('done')).toBe('a b');
    await settle();
    expect(said(board.toasts)).toEqual(['Approved.']);
    act(() => board.toasts[0].undo!());
    await settle();
    expect(board.lane('review')).toBe('a');
  });

  it('says whether a note reached the task', async () => {
    const board = setUp([task('a', { status: 'review', assignee: 'agent:ada' })]);
    let sent: Promise<boolean>;
    act(() => { sent = board.moves().sendBack(board.card('a'), 'Shorter.'); });
    expect(board.card('a')).toMatchObject({ status: 'in-progress', pending: 'starts' });
    await settle();
    expect(await sent!).toBe(true);
    expect(said(board.toasts)).toEqual(['Sent back. Ada is on it again.']);

    board.server.rows = [task('b', { status: 'review', version: 8 })];
    board.show([task('b', { status: 'review' })]);
    act(() => { sent = board.moves().sendBack(board.card('b'), 'Shorter.'); });
    await settle();
    expect(await sent!).toBe(false);
  });

  it('hands out what a move returned, for the page of a task that the rows leave out', async () => {
    const hidden = task('a', { assignee: 'agent:ada' });
    const board = setUp([hidden]);
    board.show([]);
    act(() => board.moves().start(hidden));
    expect(board.moves().underWay('a')).toMatchObject({ how: 'starts' });
    await settle();
    expect(board.moves().returned.get('a')).toMatchObject({ status: 'in-progress', version: 2 });
    expect(board.moves().underWay('a')).toBeUndefined();
  });
});

describe('deleting', () => {
  it('takes the card away at once and sends nothing while it can be undone', async () => {
    const board = setUp([task('a'), task('b', { columnOrder: 1 })]);
    act(() => board.moves().remove(board.card('a')));
    expect(board.lane('todo')).toBe('b');
    expect(said(board.toasts)).toEqual(['Task deleted.']);
    act(() => board.toasts[0].undo!());
    expect(board.lane('todo')).toBe('a b');
    act(() => board.toasts[0].onGone?.());
    expect(taskRequests.remove).not.toHaveBeenCalled();
  });

  it('sends it when the time is over, once', async () => {
    const board = setUp([task('a')]);
    act(() => board.moves().remove(board.card('a')));
    await act(async () => { board.toasts[0].onGone!(); board.toasts[0].onGone!(); });
    expect(taskRequests.remove).toHaveBeenCalledTimes(1);
    expect(board.lane('todo')).toBe('');
  });

  it('sends what still waits when the page is hidden or closed, and takes Undo back', async () => {
    const board = setUp([task('a')]);
    act(() => board.moves().remove(board.card('a')));
    await act(async () => { window.dispatchEvent(new Event('pagehide')); });
    expect(taskRequests.remove).toHaveBeenCalledWith('a', 1);
    expect(board.toasts.at(-1)).toEqual({ text: 'Task deleted.' });
  });

  it('leaves a task that somebody started meanwhile, and says so', async () => {
    const board = setUp([task('a')]);
    act(() => board.moves().remove(board.card('a')));
    const started = task('a', { status: 'in-progress', version: 2, run: running });
    board.server.rows = [started];
    await act(async () => { board.show([started]); });
    expect(board.lane('in-progress')).toBe('');
    await act(async () => { board.toasts[0].onGone!(); });
    await waitFor(() => expect(said(board.toasts).at(-1)).toBe('“a” was changed by someone else meanwhile, so it was not deleted.'));
    expect(board.lane('in-progress')).toBe('a');
  });

  it('brings the card back when the server would not', async () => {
    const board = setUp([task('a')]);
    vi.mocked(taskRequests.remove).mockRejectedValue(new TypeError('Failed to fetch'));
    act(() => board.moves().remove(board.card('a')));
    await act(async () => { board.toasts[0].onGone!(); });
    await waitFor(() => expect(said(board.toasts).at(-1)).toBe('The task was not deleted. Nerve did not answer.'));
    expect(board.lane('todo')).toBe('a');
  });
});

describe('what was decided on the Desk', () => {
  afterEach(() => act(() => publishOnTheWay(NOTHING_ON_THE_WAY)));
  const decide = (id: string, decision: { to: string; how: 'moves' | 'starts' | 'stops'; version?: number }) =>
    act(async () => publishOnTheWay({ ...NOTHING_ON_THE_WAY, tasks: new Map([[id, decision]]) }));

  it('stands on the board while it is on its way, and goes back when it was not sent', async () => {
    const board = setUp([task('a', { status: 'review' })]);
    await decide('a', { to: 'done', how: 'moves' });
    expect(board.lane('review')).toBe('');
    expect(board.lane('done')).toBe('a');
    expect(board.moves().underWay('a')).toMatchObject({ to: { status: 'done' }, how: 'moves' });
    expect(board.fetchTasks).not.toHaveBeenCalled();
    act(() => publishOnTheWay(NOTHING_ON_THE_WAY));
    expect(board.lane('review')).toBe('a');
  });

  it('has the board read again once the server has it, and then leaves the row alone', async () => {
    const board = setUp([task('a', { status: 'review' })]);
    board.server.rows = [task('a', { status: 'done', version: 2 })];
    await decide('a', { to: 'done', how: 'moves', version: 2 });
    expect(board.fetchTasks).toHaveBeenCalledTimes(1);
    expect(board.card('a')).toMatchObject({ status: 'done', version: 2 });
    expect(board.card('a').pending).toBeUndefined();
    await act(async () => board.show([task('a', { status: 'backlog', version: 3 })]));
    expect(board.lane('backlog')).toBe('a');
  });
});
