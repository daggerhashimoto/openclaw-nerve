import { describe, expect, it, vi } from 'vitest';
import { makeRequests, makeTask, running } from '../testTasks';
import { TaskRequestError, type TaskRequests } from './taskRequests';
import {
  approveTask, conflictWords, dropWords, effectOf, moveTask, MoveRefused, readResultAgain, sendBack, startTask, undoMove, type MoveContext,
} from './moves';
import type { ShownTask } from './taskState';

const LANES: Record<string, string> = { backlog: 'Backlog', todo: 'To do', 'in-progress': 'In progress', review: 'Review', done: 'Done', blocked: 'Waiting for GitHub' };

function setUp(task: ShownTask, { requests: change, ...more }: Partial<Omit<MoveContext, 'requests'>> & { requests?: Partial<TaskRequests> } = {}) {
  const requests = makeRequests(task, change);
  const context: MoveContext = {
    requests, task, version: task.version, from: { status: task.status, index: 2 }, name: 'Ada', canStart: true, laneTitle: (status) => LANES[status], ...more,
  };
  return { requests, context };
}

const ada = (change: Partial<ShownTask> = {}) => makeTask({ assignee: 'agent:ada', version: 4, ...change });
const refused = async (work: Promise<unknown>) => {
  const err = await work.then(() => null, (reason: unknown) => reason);
  expect(err).toBeInstanceOf(MoveRefused);
  return err as MoveRefused;
};
const conflict = (latest?: ShownTask) => new TaskRequestError(409, { error: 'version_conflict', latest });

describe('what a move does', () => {
  it.each([
    ['an agent’s card into In progress', ada(), 'in-progress', 'starts'],
    ['the same from Done', ada({ status: 'done' }), 'in-progress', 'starts'],
    ['your own card into In progress', makeTask({ assignee: 'operator' }), 'in-progress', null],
    ['nobody’s card into In progress', makeTask(), 'in-progress', null],
    ['a card someone works on, out of it', ada({ status: 'in-progress', run: running }), 'review', 'stops'],
    ['a card that was only just started', ada({ status: 'in-progress', pending: 'starts' }), 'todo', 'stops'],
    ['a card nobody works on, out of it', ada({ status: 'in-progress' }), 'todo', null],
    ['a card within its lane', ada({ status: 'in-progress', run: running }), 'in-progress', null],
    ['a card between two other lanes', ada(), 'done', null],
    ['a card whose last result is missing', ada({ run: { ...running, status: 'error', resultUnavailable: true } }), 'in-progress', 'unread'],
  ])('%s', (_name, task, status, effect) => {
    expect(effectOf(task, status)).toBe(effect);
  });

  it('only moves the card where the gateway starts no agents', () => {
    expect(effectOf(ada(), 'in-progress', false)).toBe('cannot-start');
    expect(effectOf(ada({ status: 'in-progress', run: running }), 'todo', false)).toBe('stops');
  });

  it('says it on the label under the card', () => {
    expect(dropWords('starts', 'Ada')).toBe('Dropping here starts Ada');
    expect(dropWords('starts', 'Ada', true)).toBe('Dropping here starts Ada again');
    expect(dropWords('stops', 'Ada')).toBe('Dropping here stops Ada');
    expect(dropWords('cannot-start', 'Ada')).toBe('This gateway cannot start agents from here');
    expect(dropWords(null, 'Ada')).toBeNull();
  });
});

describe('moving a card', () => {
  it('is one reorder where nobody works, and can be undone', async () => {
    const { requests, context } = setUp(ada());
    const moved = await moveTask(context, { status: 'backlog', index: 1 });
    expect(requests.reorder.mock.calls).toEqual([['one', { version: 4, targetStatus: 'backlog', targetIndex: 1 }]]);
    expect(requests.execute).not.toHaveBeenCalled();
    expect(moved).toMatchObject({ said: 'Moved to Backlog.', undo: { id: 'one', to: { status: 'todo', index: 2 } } });
    expect(moved.undo?.stops).toBeUndefined();
  });

  it('names an own column by its title', async () => {
    const { context } = setUp(ada());
    expect((await moveTask(context, { status: 'blocked', index: 0 })).said).toBe('Moved to Waiting for GitHub.');
  });

  it('says nothing about a move within a lane', async () => {
    const { requests, context } = setUp(ada());
    expect(await moveTask(context, { status: 'todo', index: 0 })).toMatchObject({ said: '' });
    expect((await moveTask(context, { status: 'todo', index: 0 })).undo).toBeUndefined();
    expect(requests.reorder).toHaveBeenCalledTimes(2);
  });

  it('sends the neighbour along while a filter hides cards', async () => {
    const { requests, context } = setUp(ada());
    await moveTask(context, { status: 'done', index: 1, anchor: { id: 'two', side: 'before' } });
    expect(requests.reorder).toHaveBeenCalledWith('one', { version: 4, targetStatus: 'done', targetIndex: 1, anchor: { id: 'two', side: 'before' } });
  });

  it('moves your own card and nobody’s into In progress without starting anyone', async () => {
    for (const assignee of ['operator', undefined] as const) {
      const { requests, context } = setUp(makeTask({ assignee }));
      expect((await moveTask(context, { status: 'in-progress', index: 0 })).said).toBe('Moved to In progress.');
      expect(requests.execute).not.toHaveBeenCalled();
      expect(requests.reorder).toHaveBeenCalledTimes(1);
    }
  });

  it('stops the agent with the move out of In progress, and offers no way back', async () => {
    const { requests, context } = setUp(ada({ status: 'in-progress', run: running }));
    const moved = await moveTask(context, { status: 'todo', index: 0 });
    expect(requests.reorder).toHaveBeenCalledTimes(1);
    expect(moved.said).toBe('Moved to To do. Ada stopped.');
    expect(moved.undo).toBeUndefined();
  });

  it('leaves a card whose result is missing where it is, without a request', async () => {
    const { requests, context } = setUp(ada({ run: { ...running, status: 'error', resultUnavailable: true } }));
    expect((await refused(moveTask(context, { status: 'in-progress', index: 0 }))).message).toContain('Read it again');
    expect(requests.reorder).not.toHaveBeenCalled();
    expect(requests.execute).not.toHaveBeenCalled();
  });
});

describe('starting an agent', () => {
  it('starts a waiting card with its version and creation, then puts it where it was dropped with the version that came back', async () => {
    const { requests, context } = setUp(ada());
    const started = await moveTask(context, { status: 'in-progress', index: 1 });
    expect(requests.execute).toHaveBeenCalledWith('one', { version: 4, creationId: 'c-one' });
    expect(requests.reorder.mock.calls).toEqual([['one', { version: 5, targetStatus: 'in-progress', targetIndex: 1 }]]);
    expect(requests.execute.mock.invocationCallOrder[0]).toBeLessThan(requests.reorder.mock.invocationCallOrder[0]);
    expect(started).toMatchObject({ said: 'Ada started.', undo: { stops: 'Ada', to: { status: 'todo', index: 2 } }, task: { version: 6 } });
  });

  it('says that an older task has no creation', async () => {
    const { requests, context } = setUp(ada({ creationId: undefined }));
    await startTask(context, null);
    expect(requests.execute).toHaveBeenCalledWith('one', { version: 4, creationId: null });
  });

  it('leaves a card that is started by its button at the end, where the server puts it', async () => {
    const { requests, context } = setUp(ada());
    await startTask(context, null);
    expect(requests.reorder).not.toHaveBeenCalled();
  });

  it('takes a card from any other lane over the top of To do, and says "again" when it had worked on it', async () => {
    const { requests, context } = setUp(ada({ status: 'review', run: { ...running, status: 'done' } }));
    const started = await moveTask(context, { status: 'in-progress', index: 0 });
    expect(requests.reorder.mock.calls.map(([, to]) => to)).toEqual([
      { version: 4, targetStatus: 'todo', targetIndex: 0 },
      { version: 6, targetStatus: 'in-progress', targetIndex: 0 },
    ]);
    expect(requests.execute).toHaveBeenCalledWith('one', { version: 5, creationId: 'c-one' });
    expect(started.said).toBe('Ada started again.');
  });

  it('puts the card back and gives the reason when the agent cannot start', async () => {
    const execute = vi.fn(() => Promise.reject(new TaskRequestError(409, { error: 'invalid_execution_target', details: 'Parent agent session not found: agent:ada:main' })));
    const { requests, context } = setUp(ada({ status: 'review' }), { requests: { execute } });
    expect((await refused(moveTask(context, { status: 'in-progress', index: 0 }))).message)
      .toBe('Ada could not start. Parent agent session not found: agent:ada:main.');
    // It had only gone to To do to be started
    expect(requests.reorder.mock.lastCall).toEqual(['one', { version: 5, targetStatus: 'review', targetIndex: 2 }]);
  });

  it('only moves the card when the gateway turns out to start no agents', async () => {
    const execute = vi.fn(() => Promise.reject(new TaskRequestError(501, { error: 'not here' })));
    const { requests, context } = setUp(ada(), { requests: { execute } });
    const moved = await moveTask(context, { status: 'in-progress', index: 1 });
    expect(requests.reorder).toHaveBeenCalledWith('one', { version: 4, targetStatus: 'in-progress', targetIndex: 1 });
    expect(moved).toMatchObject({ said: 'Moved to In progress. This gateway cannot start agents from here.', unsupported: true });
    expect(moved.undo?.stops).toBeUndefined();
  });

  it('says why when the start failed before the card was in its place', async () => {
    const failed = ada({ version: 9, run: { ...running, status: 'error', error: 'Spawn failed: no model' } });
    const { context } = setUp(ada(), { requests: { reorder: vi.fn(() => Promise.reject(conflict(failed))) } });
    const err = await refused(moveTask(context, { status: 'in-progress', index: 0 }));
    expect(err.message).toBe('Ada could not start. Spawn failed: no model.');
    expect(err.stale).toBe(true);
  });

  it('counts as started when only its place could not be set', async () => {
    const { context } = setUp(ada(), { requests: { reorder: vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))) } });
    expect((await moveTask(context, { status: 'in-progress', index: 0 })).said).toBe('Ada started.');
  });
});

describe('undo', () => {
  const title = (status: string) => LANES[status];

  it('moves a card back', async () => {
    const requests = makeRequests(ada({ status: 'backlog' }));
    expect((await undoMove(requests, { id: 'one', to: { status: 'todo', index: 2 } }, 5, title)).said).toBe('');
    expect(requests.reorder.mock.calls).toEqual([['one', { version: 5, targetStatus: 'todo', targetIndex: 2 }]]);
  });

  it('stops the agent by moving the card back, and says so', async () => {
    const requests = makeRequests(ada({ status: 'in-progress', run: running }));
    const back = await undoMove(requests, { id: 'one', to: { status: 'todo', index: 2 }, stops: 'Ada' }, 6, title);
    expect(back).toMatchObject({ said: 'Ada stopped. The card is back in To do.', task: { run: { status: 'aborted' } } });
  });

  it('brings back the result that the start had cleared', async () => {
    const { requests, context } = setUp(ada({ status: 'review', resultAt: 77, run: { ...running, status: 'done' } }), {
      requests: { read: vi.fn(() => Promise.resolve(ada({ result: 'It works.', resultAt: 77 }))) },
    });
    const started = await moveTask(context, { status: 'in-progress', index: 0 });
    expect(started.undo?.result).toEqual({ text: 'It works.', at: 77 });
    await undoMove(requests, started.undo!, started.task.version, title);
    expect(requests.update).toHaveBeenCalledWith('one', expect.objectContaining({ result: 'It works.', resultAt: 77 }));
  });

  it('leaves In progress once for a card that was started where it lay, or its agent would go on', async () => {
    const requests = makeRequests(ada({ status: 'in-progress', run: running }));
    const back = await undoMove(requests, { id: 'one', to: { status: 'in-progress', index: 1 }, stops: 'Ada' }, 4, title);
    expect(requests.reorder.mock.calls.map(([, to]) => to.targetStatus)).toEqual(['todo', 'in-progress']);
    expect(back.task.run?.status).toBe('aborted');
  });

  it('goes by the index when its old neighbour has left', async () => {
    const reorder = vi.fn<TaskRequests['reorder']>()
      .mockRejectedValueOnce(new TaskRequestError(409, { error: 'anchor_changed' }))
      .mockResolvedValueOnce(ada({ version: 6 }));
    await undoMove(makeRequests(ada(), { reorder }), { id: 'one', to: { status: 'todo', index: 2, anchor: { id: 'two', side: 'after' } } }, 5, title);
    expect(reorder.mock.lastCall).toEqual(['one', { version: 5, targetStatus: 'todo', targetIndex: 2 }]);
  });

  it('says when the agent was done before', async () => {
    const reorder = vi.fn(() => Promise.reject(conflict(ada({ status: 'review', run: { ...running, status: 'done' } }))));
    const err = await refused(undoMove(makeRequests(ada(), { reorder }), { id: 'one', to: { status: 'todo', index: 0 }, stops: 'Ada' }, 5, title));
    expect(err.message).toBe('Ada is no longer working on it, so nothing was undone.');
  });
});

describe('approve, send back and read again', () => {
  const review = () => ada({ status: 'review', run: { ...running, status: 'done' } });

  it('approves the version that was seen and puts the card on top of Done', async () => {
    const { requests, context } = setUp(review());
    const approved = await approveTask(context);
    expect(requests.approve).toHaveBeenCalledWith('one', { version: 4 });
    expect(requests.reorder).toHaveBeenCalledWith('one', { version: 5, targetStatus: 'done', targetIndex: 0 });
    expect(approved).toMatchObject({ said: 'Approved.', undo: { to: { status: 'review', index: 2 } } });
  });

  it('stays approved when its place could not be set', async () => {
    const { context } = setUp(review(), { requests: { reorder: vi.fn(() => Promise.reject(conflict())) } });
    expect(await approveTask(context)).toMatchObject({ said: 'Approved.', task: { version: 5 } });
  });

  it('sends the note back and starts the agent again', async () => {
    const { requests, context } = setUp(review());
    const sent = await sendBack(context, 'Use the other form.', true);
    // One request, so that a window that closes right after cannot leave the note without a start
    expect(requests.reject).toHaveBeenCalledWith('one', { version: 4, note: 'Use the other form.', start: true });
    expect(requests.execute).not.toHaveBeenCalled();
    expect(sent.said).toBe('Sent back. Ada is on it again.');
    expect(sent.undo).toBeUndefined();
  });

  it('says that the note is with the task when the agent could not start', async () => {
    const back = (error: string, details: string) => {
      const reject = vi.fn(() => Promise.resolve({ ...review(), status: 'todo', version: 6, startError: { error, details } }));
      return sendBack(setUp(review(), { requests: { reject } }).context, 'Again.', true);
    };
    const refused = await back('invalid_execution_target', 'No such agent');
    expect(refused).toMatchObject({ said: 'Sent back, but Ada could not start. No such agent.', task: { version: 6 } });
    expect(refused.task).not.toHaveProperty('startError');
    expect(await back('unsupported', 'This gateway cannot start agents from here.')).toMatchObject({ unsupported: true });
  });

  it('starts nobody for a task that no agent did', async () => {
    const { requests, context } = setUp(makeTask({ status: 'review', assignee: 'operator' }));
    expect((await sendBack(context, 'Again.', false)).said).toBe('Sent back.');
    expect(requests.reject).toHaveBeenCalledWith('one', { version: context.version, note: 'Again.' });
    expect(requests.execute).not.toHaveBeenCalled();
  });

  it('reads the old run’s answer and never starts a new one', async () => {
    const { requests, context } = setUp(ada({ run: { ...running, status: 'error', resultUnavailable: true } }));
    await readResultAgain(context);
    expect(requests.retryResult).toHaveBeenCalledWith('one', { version: 4, sessionKey: 'kanban-root:one' });
    expect(requests.execute).not.toHaveBeenCalled();
  });

  it('says when that answer still cannot be read', async () => {
    const retryResult = vi.fn(() => Promise.reject(new TaskRequestError(503, { error: 'result_unavailable' })));
    const { context } = setUp(ada(), { requests: { retryResult } });
    expect((await refused(readResultAgain(context))).message).toBe('The result still cannot be read. Try again later.');
  });
});

describe('a refusal', () => {
  it('by another version is told once the board was read again', async () => {
    const { context } = setUp(ada(), { requests: { reorder: vi.fn(() => Promise.reject(conflict())) } });
    expect(await refused(moveTask(context, { status: 'done', index: 0 }))).toMatchObject({ stale: true, message: '' });
    expect(conflictWords('ok')).toBe('Task was modified by someone else (board refreshed)');
    expect(conflictWords('superseded')).toBe('Task was modified by someone else (refreshing board)');
    expect(conflictWords('failed')).toBe('Task was modified by someone else, but refreshing the board failed');
  });

  it('by a neighbour that moved says so', async () => {
    const { context } = setUp(ada(), { requests: { reorder: vi.fn(() => Promise.reject(new TaskRequestError(409, { error: 'anchor_changed' }))) } });
    expect(await refused(moveTask(context, { status: 'done', index: 0 }))).toMatchObject({ stale: true, message: expect.stringContaining('beside it moved') });
  });

  it('without an answer is no conflict', async () => {
    const { context } = setUp(ada(), { requests: { reorder: vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))) } });
    expect(await refused(moveTask(context, { status: 'done', index: 0 }))).toMatchObject({ stale: false, message: 'The task was not moved. Nerve did not answer.' });
  });
});
