import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AttentionItem, AttentionKind } from './types';
import { actionsFor, postAction, useItemActions, type ActionId } from './useAttentionActions';

function item(kind: AttentionKind, overrides: Partial<AttentionItem> = {}): AttentionItem {
  const source = kind.startsWith('cron') ? 'crons' : kind === 'proposal' ? 'proposals' : kind.startsWith('session') ? 'sessions' : 'tasks';
  return {
    key: `${source}:x:${kind}`,
    source,
    sourceId: 'id/1',
    kind,
    section: 'decide',
    title: 'Item',
    updatedAt: 0,
    priority: 'normal',
    freshness: 'live',
    open: { type: 'task', id: 'id/1' },
    detail: {},
    ...overrides,
  };
}

function respond(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => respond(200, { ok: true }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function lastCall() {
  const [url, init] = fetchMock.mock.calls[fetchMock.mock.calls.length - 1];
  return {
    url,
    method: init?.method,
    body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
    contentType: (init?.headers as Record<string, string> | undefined)?.['Content-Type'],
  };
}

describe('approval actions', () => {
  it('an approval that ran out during its time for Undo never reaches the gateway', async () => {
    const rpc = vi.fn();
    const expired = item('approval', { source: 'approvals', deadline: Date.now() - 1 });
    await expect(postAction(expired, 'allow-once', undefined, rpc)).rejects.toThrow('time ran out before it was sent');
    expect(rpc).not.toHaveBeenCalled();
  });

  it('offers Allow, Deny and, when the gateway allows it, Allow always, with kanban on or off', () => {
    const approval = item('approval', { source: 'approvals', detail: { decisions: ['allow-once', 'allow-always', 'deny'] } });
    expect(actionsFor(approval, false)).toEqual({ primary: 'allow-once', secondary: 'deny', more: ['allow-always'] });
    const once = item('approval', { source: 'approvals', detail: { decisions: ['allow-once', 'deny'] } });
    expect(actionsFor(once, true)).toEqual({ primary: 'allow-once', secondary: 'deny', more: [] });
  });

  it('resolves over the socket with the gateway decision, never over HTTP', async () => {
    const rpc = vi.fn(async () => ({}));
    const approval = item('approval', { source: 'approvals', sourceId: 'ap_1' });
    await postAction(approval, 'allow-once', undefined, rpc);
    await postAction(approval, 'allow-always', undefined, rpc);
    await postAction(approval, 'deny', undefined, rpc);
    expect(rpc.mock.calls).toEqual([
      ['exec.approval.resolve', { id: 'ap_1', decision: 'allow-once' }],
      ['exec.approval.resolve', { id: 'ap_1', decision: 'allow-always' }],
      ['exec.approval.resolve', { id: 'ap_1', decision: 'deny' }],
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('waits for the socket before a decision can be sent', () => {
    const approval = item('approval', { source: 'approvals', detail: { decisions: ['allow-once', 'deny'] } });
    const { result } = renderHook(() => useItemActions(approval, { kanbanEnabled: true, onDone: vi.fn(), connected: false }));
    expect(result.current.isLocked('allow-once')).toBe(true);
  });
});

describe('actionsFor', () => {
  it('maps each kind to its actions', () => {
    expect(actionsFor(item('review'), true)).toEqual({ primary: 'approve', secondary: 'request-changes' });
    expect(actionsFor(item('proposal'), true)).toEqual({ primary: 'approve-proposal', secondary: 'reject-proposal' });
    expect(actionsFor(item('task-failed'), true)).toEqual({ primary: 'retry', secondary: null });
    expect(actionsFor(item('task-running'), true)).toEqual({ primary: 'stop', secondary: null });
    expect(actionsFor(item('gone-quiet'), true)).toEqual({ primary: 'stop', secondary: null });
    expect(actionsFor(item('cron-failed'), true)).toEqual({ primary: 'run-cron', secondary: 'pause-cron' });
    for (const kind of ['session-failed', 'session-running', 'task-finished', 'cron-recovered'] as const) {
      expect(actionsFor(item(kind), true)).toEqual({ primary: null, secondary: null });
    }
  });

  it('offers no task or proposal actions with kanban off, but keeps cron actions', () => {
    for (const kind of ['review', 'proposal', 'task-failed', 'task-running', 'gone-quiet'] as const) {
      expect(actionsFor(item(kind), false)).toEqual({ primary: null, secondary: null });
    }
    expect(actionsFor(item('cron-failed'), false)).toEqual({ primary: 'run-cron', secondary: 'pause-cron' });
  });
});

describe('postAction', () => {
  const cases: Array<[AttentionKind, ActionId, string | undefined, string, unknown]> = [
    ['review', 'approve', undefined, '/api/kanban/tasks/id%2F1/approve', {}],
    ['review', 'request-changes', '  Add a test  ', '/api/kanban/tasks/id%2F1/reject', { note: 'Add a test', start: true }],
    ['proposal', 'approve-proposal', undefined, '/api/kanban/proposals/id%2F1/approve', undefined],
    ['proposal', 'reject-proposal', undefined, '/api/kanban/proposals/id%2F1/reject', {}],
    ['task-failed', 'retry', undefined, '/api/kanban/tasks/id%2F1/execute', {}],
    ['task-running', 'stop', undefined, '/api/kanban/tasks/id%2F1/abort', {}],
    ['cron-failed', 'run-cron', undefined, '/api/crons/id%2F1/run', undefined],
    ['cron-failed', 'pause-cron', undefined, '/api/crons/id%2F1/toggle', { enabled: false }],
  ];

  it.each(cases)('%s %s posts to the right endpoint with the right body', async (kind, action, note, url, body) => {
    await postAction(item(kind), action, note);
    const call = lastCall();
    expect(call.url).toBe(url);
    expect(call.method).toBe('POST');
    expect(call.body).toEqual(body);
    if (body !== undefined) expect(call.contentType).toBe('application/json');
  });

  it('Approve sends the task version the card showed, with the note', async () => {
    await postAction(item('review', { detail: { version: 4 } }), 'approve', ' Fine ');
    expect(lastCall().body).toEqual({ note: 'Fine', version: 4 });
  });

  it('Request changes without a note never reaches the server', async () => {
    await expect(postAction(item('review'), 'request-changes', '   ')).rejects.toThrow(/note/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws the kanban error text: details, then error, then the status', async () => {
    fetchMock.mockResolvedValueOnce(respond(400, { error: 'invalid_transition', details: 'Task is not in review' }));
    await expect(postAction(item('review'), 'approve')).rejects.toThrow('Task is not in review');
    fetchMock.mockResolvedValueOnce(respond(409, { error: 'already_resolved' }));
    await expect(postAction(item('proposal'), 'approve-proposal')).rejects.toThrow('already_resolved');
    fetchMock.mockResolvedValueOnce(new Response('oops', { status: 500 }));
    await expect(postAction(item('task-failed'), 'retry')).rejects.toThrow('HTTP 500');
  });

  it('treats a cron answer without ok as a failure', async () => {
    fetchMock.mockResolvedValueOnce(respond(502, { ok: false, error: 'gateway down' }));
    await expect(postAction(item('cron-failed'), 'run-cron')).rejects.toThrow('gateway down');
    fetchMock.mockResolvedValueOnce(respond(200, { ok: false }));
    await expect(postAction(item('cron-failed'), 'pause-cron')).rejects.toThrow('HTTP 200');
  });
});

describe('useItemActions', () => {
  it('recovers unavailable results without launching the task again', async () => {
    const failed = item('task-failed', { detail: { version: 7, resultRunKey: 'run-1' } });
    const { result } = renderHook(() => useItemActions(failed, { kanbanEnabled: true, onDone: vi.fn() }));
    expect(result.current.labelOf('retry')).toBe('Retry result');
    await act(async () => result.current.run('retry'));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(lastCall()).toMatchObject({
      url: '/api/kanban/tasks/id%2F1/retry-result', body: { sessionKey: 'run-1', version: 7 },
    });
    expect(result.current.labelOf('retry')).toBe('Result recovered');
  });

  it('runs, calls onDone and stays locked after a success', async () => {
    const onDone = vi.fn();
    const { result } = renderHook(() => useItemActions(item('task-failed'), { kanbanEnabled: true, onDone }));
    expect(result.current.labelOf('retry')).toBe('Retry');

    await act(async () => {
      await result.current.run('retry');
    });

    expect(onDone).toHaveBeenCalledTimes(1);
    expect(result.current.locked).toBe(true);
    expect(result.current.labelOf('retry')).toBe('Started');

    await act(async () => {
      await result.current.run('retry');
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the error and unlocks after a failure, without onDone', async () => {
    fetchMock.mockResolvedValueOnce(respond(409, { error: 'duplicate_execution', details: 'Task is already being executed' }));
    const onDone = vi.fn();
    const { result } = renderHook(() => useItemActions(item('task-failed'), { kanbanEnabled: true, onDone }));

    await act(async () => {
      await result.current.run('retry');
    });

    expect(onDone).not.toHaveBeenCalled();
    expect(result.current.error).toBe('Could not retry: Task is already being executed');
    expect(result.current.locked).toBe(false);
    expect(result.current.labelOf('retry')).toBe('Retry');
  });

  it('Stop asks to confirm and Request changes opens its note instead of running', () => {
    const config = { kanbanEnabled: true, onDone: vi.fn() };
    const running = renderHook(() => useItemActions(item('task-running'), config));
    act(() => running.result.current.begin('stop'));
    expect(running.result.current.confirming).toBe(true);

    const review = renderHook(() => useItemActions(item('review'), config));
    act(() => review.result.current.begin('request-changes'));
    expect(review.result.current.noteOpen).toBe(true);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('starts clean when another item takes its place, so a Stop confirmed for one run never reaches the next', async () => {
    const config = { kanbanEnabled: true, onDone: vi.fn() };
    // The keys buildAttention gives two runs of one task
    const runA = item('task-running', { key: 'tasks:t1:task-running:1795990000000' });
    const runB = item('task-running', { key: 'tasks:t1:task-running:1795993600000' });
    const { result, rerender } = renderHook(({ current }) => useItemActions(current, config), { initialProps: { current: runA } });
    act(() => result.current.begin('stop'));
    expect(result.current.confirming).toBe(true);

    // The agent's line moves on to run B while A's confirm is open
    rerender({ current: runB });
    expect(result.current.confirming).toBe(false);

    // A Stop on the same run keeps its confirm step across renders
    act(() => result.current.begin('stop'));
    rerender({ current: { ...runB } });
    expect(result.current.confirming).toBe(true);
  });

  it('has no actions without a config', () => {
    const { result } = renderHook(() => useItemActions(item('review'), undefined));
    expect(result.current.actions).toEqual({ primary: null, secondary: null });
  });
});
