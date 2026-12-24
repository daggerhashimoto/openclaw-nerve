/** Tasks and requests for the tests of this folder. */
import { vi } from 'vitest';
import type { TaskRequests } from './lib/taskRequests';
import type { ShownTask } from './lib/taskState';

export function makeTask(change: Partial<ShownTask> = {}): ShownTask {
  return {
    id: 'one',
    creationId: 'c-one',
    title: 'Check the signup form',
    status: 'todo',
    priority: 'normal',
    createdBy: 'operator',
    createdAt: 1,
    updatedAt: 1,
    version: 1,
    labels: [],
    columnOrder: 0,
    feedback: [],
    ...change,
  };
}

export const running = { sessionKey: 'kanban-root:one', childSessionKey: 'agent:ada:subagent:1', parentSessionKey: 'agent:ada:main', startedAt: 1, status: 'running' as const };

/** Requests that answer with the task they were sent for, one version on. Replace what a test needs. */
export function makeRequests(task: ShownTask, change: Partial<TaskRequests> = {}) {
  const next = (over: Partial<ShownTask>) => {
    const version = state.version + 1;
    Object.assign(state, over, { version });
    return Promise.resolve({ ...state });
  };
  const state = { ...task };
  return {
    read: vi.fn<TaskRequests['read']>(() => Promise.resolve({ ...state })),
    create: vi.fn<TaskRequests['create']>((payload) => Promise.resolve(makeTask({ id: 'new', ...payload } as Partial<ShownTask>))),
    update: vi.fn<TaskRequests['update']>((_id, change) => next(change as Partial<ShownTask>)),
    reorder: vi.fn<TaskRequests['reorder']>((_id, to) => next({
      status: to.targetStatus,
      ...(state.run?.status === 'running' && to.targetStatus !== 'in-progress' ? { run: { ...state.run, status: 'aborted' as const } } : {}),
    })),
    execute: vi.fn<TaskRequests['execute']>(() => next({ status: 'in-progress', run: running, result: undefined })),
    retryResult: vi.fn<TaskRequests['retryResult']>(() => next({ status: 'review', result: 'Done.' })),
    approve: vi.fn<TaskRequests['approve']>(() => next({ status: 'done' })),
    reject: vi.fn<TaskRequests['reject']>(() => next({ status: 'todo', run: undefined })),
    remove: vi.fn<TaskRequests['remove']>(() => Promise.resolve()),
    ...change,
  };
}
