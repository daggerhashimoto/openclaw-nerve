import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeTask } from '../testTasks';
import { TaskRequestError, taskRequests } from './taskRequests';
import { readTaskDraft, resetTaskDrafts, writeTaskDraft } from './taskDrafts';

afterEach(() => {
  vi.unstubAllGlobals();
  resetTaskDrafts();
  sessionStorage.clear();
});

function answer(status: number, body: unknown) {
  const sent = vi.fn((url: string, init?: RequestInit) => {
    void url;
    void init;
    return Promise.resolve(new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));
  });
  vi.stubGlobal('fetch', sent);
  return sent;
}

describe('the requests of a task', () => {
  it('go to the task by its id', async () => {
    const sent = answer(200, makeTask({ version: 2 }));
    await taskRequests.reorder('a/b', { version: 1, targetStatus: 'done', targetIndex: 0 });
    expect(sent.mock.lastCall?.[0]).toBe('/api/kanban/tasks/a%2Fb/reorder');
    expect(JSON.parse(String(sent.mock.lastCall?.[1]?.body))).toEqual({ version: 1, targetStatus: 'done', targetIndex: 0 });
  });

  it('send the version that was reviewed with a rejection', async () => {
    const sent = answer(200, makeTask());
    await taskRequests.reject('one', { version: 7, note: 'Not yet.' });
    expect(JSON.parse(String(sent.mock.lastCall?.[1]?.body))).toEqual({ version: 7, note: 'Not yet.' });
  });

  it('say what the server said when it refuses', async () => {
    answer(409, { error: 'version_conflict', details: 'This task changed.', latest: makeTask({ version: 9 }) });
    const err = await taskRequests.approve('one', { version: 1 }).catch((reason: unknown) => reason);
    expect(err).toBeInstanceOf(TaskRequestError);
    expect(err).toMatchObject({ status: 409, code: 'version_conflict', message: 'This task changed.', latest: { version: 9 } });
  });

  it('report the HTTP status, not a JSON parse error, for an answer that is not JSON', async () => {
    answer(502, '<html>Bad gateway</html>');
    await expect(taskRequests.retryResult('one', { version: 1, sessionKey: 'k' })).rejects.toThrow('HTTP 502');
  });

  it('delete even while the page closes', async () => {
    const sent = answer(200, { ok: true });
    await taskRequests.remove('one', 3);
    expect(sent.mock.lastCall?.[0]).toBe('/api/kanban/tasks/one?version=3');
    expect(sent.mock.lastCall?.[1]).toMatchObject({ method: 'DELETE', keepalive: true });
  });
});

describe('what was typed on a page', () => {
  it('is there again, also after a reload, until it is given up', () => {
    writeTaskDraft(makeTask(), { call: 'Shorter, please.' });
    writeTaskDraft(makeTask(), { asked: { text: 'New', base: 'Old' } });
    resetTaskDrafts();
    expect(readTaskDraft(makeTask())).toEqual({ call: 'Shorter, please.', asked: { text: 'New', base: 'Old' } });
    writeTaskDraft(makeTask(), { call: '', asked: undefined });
    expect(readTaskDraft(makeTask())).toEqual({});
    expect(sessionStorage).toHaveLength(0);
  });

  it('belongs to one task, not to the next one with its id', () => {
    writeTaskDraft(makeTask(), { call: 'Mine.' });
    expect(readTaskDraft(makeTask({ creationId: 'c-two' }))).toEqual({});
  });
});
