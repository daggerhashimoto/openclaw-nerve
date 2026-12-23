import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { answerWindowMs, batchUndoWindowMs, createDeferredActions, LAST_MOMENT_MS, UNDO_WINDOW_MS, useDeferredActions, type ActionSender } from './deferredActions';
import type { OnTheWay } from './onTheWay';
import { postAction } from './useAttentionActions';
import type { AttentionItem } from './types';

function item(key: string, title = 'Rotate the API keys'): AttentionItem {
  return {
    key,
    source: 'tasks',
    sourceId: key,
    kind: 'review',
    section: 'decide',
    title,
    updatedAt: 0,
    priority: 'normal',
    freshness: 'live',
    open: null,
    detail: {},
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.UTC(2026, 10, 28, 9, 0));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('deferred actions', () => {
  it('an answer waits as long as Undo has, and not at all when its question is about to run out', async () => {
    const now = Date.now();
    expect(answerWindowMs(undefined, now)).toBe(UNDO_WINDOW_MS);
    expect(answerWindowMs(now + 5 * 60_000, now)).toBe(UNDO_WINDOW_MS);
    expect(answerWindowMs(now + LAST_MOMENT_MS - 1, now)).toBe(0);

    const send = vi.fn<ActionSender>(async () => {});
    const store = createDeferredActions({ send });
    store.commit(item('q1'), 'answer-question', undefined, { waitMs: 0 });
    expect(send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(store.pendingOf('q1')).toBeUndefined();
    expect(store.undo('q1')).toBeNull();
  });

  it('keeps for the list what the gateway said about it, else the words of the receipt', async () => {
    const store = createDeferredActions({ send: async ({ key }) => (key === 't1' ? { text: 'Started again as run 2' } : undefined) });
    store.commit(item('t1'), 'retry');
    store.commit(item('t2'), 'later', undefined, { receipt: 'Later until 18:00' });
    await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS);
    expect(store.handled().map(({ text }) => text).sort()).toEqual(['Later until 18:00', 'Started again as run 2']);
  });

  it('sends when the window closes, not before', async () => {
    const send = vi.fn<ActionSender>(async () => {});
    const onSent = vi.fn();
    const store = createDeferredActions({ send });
    store.setEvents({ onSent });

    const entry = store.commit(item('t1'), 'approve');
    expect(entry?.deadline).toBe(Date.now() + UNDO_WINDOW_MS);
    expect(store.pendingOf('t1')?.status).toBe('waiting');
    await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS - 1);
    expect(send).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ key: 't1' }), 'approve', undefined, { keepalive: false });
    expect(store.pendingOf('t1')).toBeUndefined();
    expect(store.sentOf('t1')?.action).toBe('approve');
    expect(onSent).toHaveBeenCalledTimes(1);
    expect(store.handled()).toEqual([expect.objectContaining({ key: 't1', outcome: 'done', title: 'Rotate the API keys' })]);
  });

  it('a second action on a waiting item is refused', () => {
    const store = createDeferredActions({ send: vi.fn(async () => {}) });
    expect(store.commit(item('t1'), 'approve')).not.toBeNull();
    expect(store.commit(item('t1'), 'request-changes', 'No')).toBeNull();
  });

  it('undo cancels the send; without a key it takes back the latest waiting action', async () => {
    const send = vi.fn<ActionSender>(async () => {});
    const store = createDeferredActions({ send });
    store.commit(item('t1'), 'approve');
    await vi.advanceTimersByTimeAsync(1000);
    store.commit(item('t2', 'Second'), 'retry');

    expect(store.undo()?.key).toBe('t2');
    expect(store.undo('t1')?.key).toBe('t1');
    expect(store.undo()).toBeNull();
    await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS * 2);
    expect(send).not.toHaveBeenCalled();
    expect(store.handled()).toEqual([]);
  });

  it('flush sends at once with keepalive, and only once', async () => {
    const send = vi.fn<ActionSender>(async () => {});
    const store = createDeferredActions({ send });
    store.commit(item('t1'), 'approve');
    store.commit(item('t2'), 'deny');

    store.flush({ keepalive: true });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls.every(([, , , options]) => options.keepalive)).toBe(true);
    // Sending: no Undo any more.
    expect(store.undo('t1')).toBeNull();
    store.flush({ keepalive: true });
    await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS * 2);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('a failed send keeps the error for the item and lists it as handled', async () => {
    const send = vi.fn<ActionSender>(async () => { throw new Error('Task is not in review'); });
    const onFailed = vi.fn();
    const store = createDeferredActions({ send });
    store.setEvents({ onFailed });

    store.commit(item('t1'), 'approve');
    await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS);
    expect(store.pendingOf('t1')).toBeUndefined();
    expect(store.errorOf('t1')).toBe('Could not approve: Task is not in review');
    expect(store.sentOf('t1')).toBeUndefined();
    expect(onFailed).toHaveBeenCalledWith(expect.objectContaining({ key: 't1' }), 'Could not approve: Task is not in review');
    expect(store.handled()[0]).toEqual(expect.objectContaining({ outcome: 'failed', error: 'Could not approve: Task is not in review' }));

    store.clearError('t1');
    expect(store.errorOf('t1')).toBeUndefined();
  });

  it('the hook flushes on pagehide, on a hidden page and when the board goes away', () => {
    const send = vi.fn<ActionSender>(async () => {});
    const { result, unmount } = renderHook(() => useDeferredActions(send));

    act(() => { result.current.commit(item('t1'), 'approve'); });
    window.dispatchEvent(new Event('pagehide'));
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ key: 't1' }), 'approve', undefined, { keepalive: true });

    act(() => { result.current.commit(item('t2'), 'approve'); });
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    visibility.mockRestore();
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ key: 't2' }), 'approve', undefined, { keepalive: true });

    act(() => { result.current.commit(item('t3'), 'approve'); });
    unmount();
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ key: 't3' }), 'approve', undefined, { keepalive: true });
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('sends what waits as soon as the board leaves the screen', () => {
    const send = vi.fn<ActionSender>(async () => {});
    const { result, rerender } = renderHook(({ active }) => useDeferredActions(send, active), { initialProps: { active: true } });
    act(() => { result.current.commit(item('t1'), 'approve'); });
    rerender({ active: true });
    expect(send).not.toHaveBeenCalled();
    rerender({ active: false });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('sends the answer as it stood at the press, and keeps it out of what is drawn', async () => {
    const send = vi.fn<ActionSender>(async () => {});
    const store = createDeferredActions({ send });
    const answer = { db: { selected: [], freeText: 'a private answer' } };
    const entry = store.commit(item('q1'), 'answer-question', undefined, { answer });
    expect(JSON.stringify(entry)).not.toContain('private');
    await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ key: 'q1' }), 'answer-question', undefined, expect.objectContaining({ answer }));
  });

  it('sends what is asked for now in the order it was made, and waits for all of it', async () => {
    const ends: (() => void)[] = [];
    const send = vi.fn<ActionSender>(() => new Promise((resolve) => { ends.push(resolve); }));
    const store = createDeferredActions({ send });
    store.commit(item('a'), 'allow-once');
    store.commit(item('b'), 'approve');
    store.commit(item('c'), 'approve');
    let end: string | null | undefined;
    void store.sendNow(['c', 'a']).then((why) => { end = why; });
    expect(send.mock.calls.map(([{ key }]) => key)).toEqual(['a', 'c']);
    ends[0]();
    await vi.advanceTimersByTimeAsync(0);
    expect(end).toBeUndefined();
    ends[1]();
    await vi.advanceTimersByTimeAsync(0);
    expect(end).toBeNull();
    expect(store.pendingOf('b')?.status).toBe('waiting');
    expect(await store.sendNow(['nothing'])).toBeNull();
  });

  it('says why one of them did not go through', async () => {
    const store = createDeferredActions({ send: async () => { throw new Error('refused'); } });
    store.commit(item('a'), 'allow-once');
    expect(await store.sendNow(['a'])).toBe('Could not allow: refused');
  });

  it('keeps what cannot go out, and sends it only when told to', async () => {
    const send = vi.fn<ActionSender>(async () => {});
    const store = createDeferredActions({ send });
    const onUnsent = vi.fn();
    const onFailed = vi.fn();
    store.setEvents({ onUnsent, onFailed });
    let up = false;
    store.setGate((action) => action === 'approve' || up);
    store.commit(item('a'), 'allow-once');
    store.commit(item('t'), 'approve');
    await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS);
    expect(send.mock.calls.map(([{ key }]) => key)).toEqual(['t']);
    expect(store.pendingOf('a')?.status).toBe('unsent');
    expect(onUnsent).toHaveBeenCalledTimes(1);
    expect(onFailed).not.toHaveBeenCalled();
    expect(store.handled()).toHaveLength(1);

    store.resend('a');
    expect(send).toHaveBeenCalledTimes(1);
    expect(await store.sendNow(['a'])).toBe('Could not allow: not connected');

    // Back on the line, nothing goes out by itself
    up = true;
    store.flush();
    await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS * 5);
    expect(send).toHaveBeenCalledTimes(1);
    store.resend('a');
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(2);
    expect(store.pendingOf('a')).toBeUndefined();
  });

  it('lets an unsent one be taken back, decided anew, or given up', async () => {
    const send = vi.fn<ActionSender>(async () => {});
    const store = createDeferredActions({ send });
    store.setGate(() => false);
    for (const key of ['a', 'b', 'c']) store.commit(item(key), 'allow-once');
    store.flush();
    expect(store.undo('a')?.key).toBe('a');
    expect(store.pendingOf('a')).toBeUndefined();

    store.setGate(() => true);
    expect(store.commit(item('b'), 'deny')?.status).toBe('waiting');
    await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS);
    expect(send.mock.calls.map(([, action]) => action)).toEqual(['deny']);

    store.giveUp('c', 'it had ended');
    expect(store.failures()).toMatchObject([{ key: 'c', action: 'allow-once', error: 'Could not allow: it had ended' }]);
    expect(store.handled()[0]).toMatchObject({ key: 'c', outcome: 'failed' });
  });

  it('tells the rest of the app what is on its way, and no longer when it failed or was not sent', async () => {
    const publish = vi.fn();
    const last = () => publish.mock.lastCall?.[0] as OnTheWay;
    const send = vi.fn<ActionSender>(async (one) => {
      if (one.key === 't1') return { task: { version: 8, status: 'done' } };
      if (one.key === 'cmd') throw new Error('refused');
    });
    const store = createDeferredActions({ send, publish });
    store.commit(item('t1'), 'approve');
    store.commit({ ...item('cmd'), kind: 'approval' }, 'allow-once');
    store.commit({ ...item('q'), kind: 'ask' }, 'answer-question');
    store.commit(item('p'), 'approve-proposal');
    store.commit(item('t2'), 'later', undefined, {});
    expect([...last().questions, ...last().commands, ...last().proposals]).toEqual(['q', 'cmd', 'p']);
    expect([...last().tasks]).toEqual([['t1', { to: 'done', how: 'moves' }]]);

    store.undo('p');
    expect(last().proposals.size).toBe(0);
    store.setGate((action) => action !== 'answer-question');
    await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS);
    // The question was not sent and the command was refused: both ask again. The task stays put until the rows have caught up
    expect(last().questions.size + last().commands.size).toBe(0);
    expect(last().tasks.get('t1')).toEqual({ to: 'done', how: 'moves', version: 8 });
  });

  it('postAction passes keepalive to fetch only when asked', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await postAction(item('t1'), 'approve', undefined, undefined, { keepalive: true });
    await postAction(item('t1'), 'approve');
    const inits = (fetchMock.mock.calls as unknown as [string, RequestInit][]).map(([, init]) => init);
    expect(inits[0]).toEqual(expect.objectContaining({ method: 'POST', keepalive: true }));
    expect(inits[1]).not.toHaveProperty('keepalive');
  });
});

describe('deferred actions: Later and groups', () => {
  it('a Later carries its choice to the sender and its own receipt words', async () => {
    const send = vi.fn<ActionSender>(async () => {});
    const store = createDeferredActions({ send });
    const later = { key: 't1', wake: 'time' as const, until: Date.now() + 3_600_000 };
    store.commit(item('t1'), 'later', undefined, { later, receipt: 'Later until 10:00' });
    expect(store.pendingOf('t1')?.receipt).toBe('Later until 10:00');
    await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ key: 't1' }), 'later', undefined, { keepalive: false, later });
    expect(store.handled()[0]).toMatchObject({ outcome: 'done', text: 'Later until 10:00' });
  });

  it('a group is one entry with one receipt, its items wait in it, and each is sent when the window closes', async () => {
    const send = vi.fn<ActionSender>(async () => {});
    const onSent = vi.fn();
    const store = createDeferredActions({ send });
    store.setEvents({ onSent });
    const members = [item('a', 'A'), item('b', 'B'), item('c', 'C')];
    store.commit(item('fold:linus:review', '3 from Linus'), 'approve', undefined, { batch: { members, who: 'Linus' }, receipt: 'Approved 3 from Linus' });

    expect(store.pendingOf('b')?.key).toBe('fold:linus:review');
    // An item already in a group cannot be committed again on its own.
    expect(store.commit(item('b'), 'approve')).toBeNull();
    // A group's window is longer than one action's: 6s and 2s per item, so 12s for three.
    expect(store.pendingOf('a')?.deadline).toBe(Date.now() + 12_000);
    await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS);
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(12_000 - UNDO_WINDOW_MS);
    expect(send.mock.calls.map(([sent]) => sent.key)).toEqual(['a', 'b', 'c']);
    expect(store.pendingOf('a')).toBeUndefined();
    expect(['a', 'b', 'c'].map((key) => store.sentOf(key)?.action)).toEqual(['approve', 'approve', 'approve']);
    expect(store.handled()).toEqual([expect.objectContaining({ outcome: 'done', text: 'Approved 3 from Linus' })]);
    expect(onSent).toHaveBeenCalledWith(expect.objectContaining({ key: 'fold:linus:review' }), members);
  });

  it('a failure in a group restores that one item with its error; Undo takes the whole group back', async () => {
    const send = vi.fn<ActionSender>(async (sent) => {
      if (sent.key === 'b') throw new Error('Task changed');
    });
    const onFailed = vi.fn();
    const store = createDeferredActions({ send });
    store.setEvents({ onFailed });
    const members = [item('a', 'A'), item('b', 'B'), item('c', 'C')];
    store.commit(item('fold', '3 from Linus'), 'approve', undefined, { batch: { members, who: 'Linus' } });
    await vi.advanceTimersByTimeAsync(batchUndoWindowMs(3));
    expect(store.errorOf('b')).toBe('Could not approve: Task changed');
    expect(store.sentOf('b')).toBeUndefined();
    expect(store.sentOf('a')).toBeDefined();
    expect(onFailed).toHaveBeenCalledWith(expect.objectContaining({ key: 'b' }), 'Could not approve: Task changed');
    expect(store.handled().map((receipt) => receipt.text ?? receipt.title)).toEqual(['B', 'Approved 2 from Linus']);

    store.commit(item('fold2', '2 from Kim'), 'approve', undefined, { batch: { members: [item('x'), item('y')], who: 'Kim' } });
    expect(store.undo('fold2')?.key).toBe('fold2');
    expect(store.pendingOf('x')).toBeUndefined();
    await vi.advanceTimersByTimeAsync(batchUndoWindowMs(2));
    expect(send.mock.calls.map(([sent]) => sent.key)).not.toContain('x');
  });

  it('grows the window 2s per item in a group, up to 20s; one action keeps 6s', () => {
    expect(batchUndoWindowMs(3)).toBe(12_000);
    expect(batchUndoWindowMs(6)).toBe(18_000);
    expect(batchUndoWindowMs(7)).toBe(20_000);
    expect(batchUndoWindowMs(40)).toBe(20_000);
    const store = createDeferredActions({ send: vi.fn<ActionSender>(async () => {}) });
    expect(store.commit(item('solo'), 'approve')?.deadline).toBe(Date.now() + UNDO_WINDOW_MS);
    const many = Array.from({ length: 9 }, (_, index) => item(`m${index}`));
    expect(store.commit(item('fold9'), 'approve', undefined, { batch: { members: many, who: 'Linus' } })?.deadline).toBe(Date.now() + 20_000);
  });
});
