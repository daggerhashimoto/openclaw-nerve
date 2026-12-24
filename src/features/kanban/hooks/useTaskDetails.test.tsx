import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeTask } from '../testTasks';
import { TaskRequestError, taskRequests, type UpdateTaskPayload } from '../lib/taskRequests';
import type { KanbanTask } from '../types';
import { useTaskDetails } from './useTaskDetails';
import { useTaskEdit } from './useTaskEdit';

const row = (change: Partial<KanbanTask> = {}) => makeTask({ summary: true, ...change });
const full = (change: Partial<KanbanTask> = {}) => makeTask({ description: 'In full.', ...change });

afterEach(() => { vi.restoreAllMocks(); });

function setUp(first: { id: string | null; row?: KanbanTask; returned?: KanbanTask }) {
  return renderHook((props: typeof first) => useTaskDetails(props.id, props.row, props.returned), { initialProps: first });
}

describe('useTaskDetails', () => {
  it('reads the task in full and never fills in from a summary', async () => {
    vi.spyOn(taskRequests, 'read').mockResolvedValue(full());
    const { result } = setUp({ id: 'one', row: row() });
    expect(result.current.task).toBeNull();
    await waitFor(() => expect(result.current.task?.description).toBe('In full.'));
  });

  it('reads a task that no row shows', async () => {
    vi.spyOn(taskRequests, 'read').mockResolvedValue(full({ version: 3 }));
    const { result } = setUp({ id: 'one' });
    await waitFor(() => expect(result.current.task?.version).toBe(3));
  });

  it('keeps the last copy while a newer one loads', async () => {
    const read = vi.spyOn(taskRequests, 'read').mockResolvedValueOnce(full());
    const { result, rerender } = setUp({ id: 'one', row: row() });
    await waitFor(() => expect(result.current.task).not.toBeNull());
    let answer!: (task: KanbanTask) => void;
    read.mockImplementationOnce(() => new Promise((done) => { answer = done; }));
    rerender({ id: 'one', row: row({ version: 2 }) });
    expect(result.current.task?.version).toBe(1);
    await act(async () => answer(full({ version: 2, description: 'Newer.' })));
    expect(result.current.task?.description).toBe('Newer.');
  });

  it('ignores an answer for the task that was open before', async () => {
    const answers: Record<string, (task: KanbanTask) => void> = {};
    vi.spyOn(taskRequests, 'read').mockImplementation((id) => new Promise((done) => { answers[id] = done; }));
    const { result, rerender } = setUp({ id: 'one' });
    rerender({ id: 'two' });
    await act(async () => answers.two(full({ id: 'two', title: 'Second' })));
    await act(async () => answers.one(full({ title: 'First' })));
    expect(result.current.task?.title).toBe('Second');
  });

  it('says why a task did not load, and tries again', async () => {
    const read = vi.spyOn(taskRequests, 'read').mockRejectedValueOnce(new TaskRequestError(404));
    const { result } = setUp({ id: 'one' });
    await waitFor(() => expect(result.current.error).toBe('Task no longer exists'));
    read.mockResolvedValueOnce(full());
    act(() => result.current.retry());
    await waitFor(() => expect(result.current.task).not.toBeNull());
    expect(result.current.error).toBeNull();
  });

  it('knows a new task that took the id of the open one', async () => {
    const read = vi.spyOn(taskRequests, 'read').mockResolvedValueOnce(full({ version: 6 }));
    const { result, rerender } = setUp({ id: 'one', row: row({ version: 6 }) });
    await waitFor(() => expect(result.current.task).not.toBeNull());
    read.mockResolvedValueOnce(full({ creationId: 'c-two', title: 'Another one' }));
    rerender({ id: 'one', row: row({ creationId: 'c-two' }) });
    expect(result.current.replaced).toBe(true);
    await waitFor(() => expect(result.current.task?.title).toBe('Another one'));
    expect(result.current.replaced).toBe(false);
  });

  it('takes what a move returned, unless it is older than what it has', async () => {
    vi.spyOn(taskRequests, 'read').mockResolvedValue(full({ version: 3 }));
    const { result, rerender } = setUp({ id: 'one' });
    await waitFor(() => expect(result.current.task).not.toBeNull());
    rerender({ id: 'one', returned: full({ version: 2, status: 'done' }) });
    expect(result.current.task?.status).toBe('todo');
    rerender({ id: 'one', returned: full({ version: 4, status: 'in-progress' }) });
    expect(result.current.task?.status).toBe('in-progress');
    act(() => result.current.keep(full({ version: 3 })));
    expect(result.current.task?.version).toBe(4);
  });
});

describe('useTaskEdit', () => {
  const conflict = (latest: KanbanTask) => new TaskRequestError(409, { error: 'version_conflict', latest });

  function edit(update: (id: string, payload: UpdateTaskPayload) => Promise<KanbanTask>) {
    const keep = vi.fn();
    const { result } = renderHook(() => useTaskEdit(update, keep));
    return { save: result.current, keep };
  }

  it('sends one thing with the version and the creation of the task', async () => {
    const update = vi.fn(() => Promise.resolve(full({ version: 2 })));
    const { save, keep } = edit(update);
    expect(await save(full(), () => ({ title: 'New' }))).toMatchObject({ result: 'saved', task: { version: 2 } });
    expect(update).toHaveBeenCalledWith('one', { title: 'New', version: 1, creationId: 'c-one' });
    expect(keep).toHaveBeenCalled();
  });

  it('saves the next edit against the version the last one returned', async () => {
    const update = vi.fn((_id: string, payload: UpdateTaskPayload) => Promise.resolve(full({ version: payload.version + 1 })));
    const { save } = edit(update);
    await Promise.all([save(full(), () => ({ title: 'A' })), save(full(), () => ({ priority: 'high' }))]);
    expect(update.mock.calls.map(([, payload]) => payload.version)).toEqual([1, 2]);
  });

  it('goes on top of a change somebody else made to something else', async () => {
    const update = vi.fn<(id: string, payload: UpdateTaskPayload) => Promise<KanbanTask>>()
      .mockRejectedValueOnce(conflict(full({ version: 8, priority: 'high' })))
      .mockResolvedValueOnce(full({ version: 9 }));
    const { save, keep } = edit(update);
    expect((await save(full(), () => ({ title: 'Mine' }), (latest) => latest.title !== full().title)).result).toBe('saved');
    expect(update.mock.lastCall?.[1]).toMatchObject({ title: 'Mine', version: 8 });
    expect(keep).toHaveBeenCalledWith(expect.objectContaining({ version: 8 }));
  });

  it('writes nothing over the same thing, and saves it when it is asked again', async () => {
    const theirs = full({ version: 8, title: 'Theirs' });
    const update = vi.fn<(id: string, payload: UpdateTaskPayload) => Promise<KanbanTask>>().mockRejectedValueOnce(conflict(theirs)).mockResolvedValueOnce(full({ version: 9 }));
    const { save } = edit(update);
    expect(await save(full(), () => ({ title: 'Mine' }), (latest) => latest.title !== 'Check the signup form')).toEqual({ result: 'clash', latest: theirs });
    expect(update).toHaveBeenCalledTimes(1);
    expect((await save(theirs, () => ({ title: 'Mine' }), (latest) => latest.title !== 'Theirs')).result).toBe('saved');
  });

  it('replays only its own link on what the links are now', async () => {
    const update = vi.fn<(id: string, payload: UpdateTaskPayload) => Promise<KanbanTask>>()
      .mockRejectedValueOnce(conflict(full({ version: 2, prerequisiteIds: ['theirs'] })))
      .mockResolvedValueOnce(full({ version: 3 }));
    const { save } = edit(update);
    await save(full(), (latest) => ({ prerequisiteIds: [...(latest.prerequisiteIds ?? []), 'mine'] }));
    expect(update.mock.lastCall?.[1].prerequisiteIds).toEqual(['theirs', 'mine']);
  });

  it('never writes into the task that replaced this one', async () => {
    const update = vi.fn(() => Promise.reject(conflict(full({ creationId: 'c-two', version: 1 }))));
    const { save, keep } = edit(update);
    expect(await save(full(), () => ({ title: 'Mine' }))).toMatchObject({ result: 'failed', words: expect.stringContaining('replaced') });
    expect(update).toHaveBeenCalledTimes(1);
    expect(keep).not.toHaveBeenCalled();
  });
});
