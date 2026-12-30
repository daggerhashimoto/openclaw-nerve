import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GatewayRequestError } from '@/lib/gatewayRequestError';
import type { GatewayEvent } from '@/types';
import { LIST_BOARDS, LIST_CARDS, NERVE_BOARD, type WorkboardRead } from '../lib/workboard';
import { useWorkboard } from './useWorkboard';

vi.mock('@/contexts/GatewayContext', () => ({ useGatewayOptional: () => gateway }));

const revision = { epoch: 'store', revision: 2, boardId: 'default' };
const cursor = { id: 'last', position: 80, createdAt: 4 };
function board(id = 'default', active = 1, updatedAt = 1) {
  return { id, active, total: active, updatedAt };
}
function card(id: string, status = 'todo', boardId = 'default') {
  return {
    id, title: `Task ${id}`, priority: 'normal', status, createdAt: 1, updatedAt: 1,
    metadata: boardId === 'default' ? {} : { automation: { boardId } },
  };
}

function connect(read: WorkboardRead) {
  const listeners = new Set<(event: GatewayEvent) => void>();
  return {
    methods: new Set([LIST_BOARDS, LIST_CARDS]) as Set<string> | null,
    viewerEpoch: 1, connectionEpoch: 1, connectionState: 'connected', rpc: vi.fn(read),
    subscribe(fn: (event: GatewayEvent) => void) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    change(cardsRevision: number) {
      for (const fn of listeners) fn({ type: 'event', event: 'plugin.workboard.changed', payload: { epoch: 'store', cardsRevision } });
    },
  };
}
let gateway: ReturnType<typeof connect>;
async function advance(ms = 0) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

beforeEach(() => {
  vi.useFakeTimers();
  gateway = connect(async method => method === LIST_BOARDS ? { boards: [board()] } : { cards: [card('one')], revision });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('OpenClaw Tasks', () => {
  it('shows scanned rows through a Done-only page, the first open card immediately, then coalesces until completion', async () => {
    const second = Promise.withResolvers<unknown>();
    const fourth = Promise.withResolvers<unknown>();
    gateway = connect(async (method, query) => {
      if (method === LIST_BOARDS) return { boards: [{ ...board('default', 4), total: 5, archived: 1 }] };
      const after = query.after as typeof cursor | undefined;
      if (!after) return { cards: [card('finished', 'done'), { ...card('old'), metadata: { archivedAt: 10 } }], nextCursor: cursor };
      if (after.id === cursor.id) return second.promise;
      if (after.id === 'open') return { cards: [card('more')], nextCursor: { ...cursor, id: 'more' } };
      return fourth.promise;
    });
    const { result } = renderHook(() => useWorkboard());
    await advance();
    expect(result.current).toMatchObject({ loading: true, cards: [], doneCount: 1, progress: { read: 2, total: 5 } });
    second.resolve({ cards: [card('open', 'running')], nextCursor: { ...cursor, id: 'open' } });
    await advance();
    expect(result.current).toMatchObject({ loading: true, cards: [{ id: 'open' }], progress: { read: 3, total: 5 } });
    await advance(500);
    expect(result.current).toMatchObject({ unfinishedCount: 2, progress: { read: 4, total: 5 } });
    fourth.resolve({ cards: [card('final')] });
    await advance();
    expect(result.current).toMatchObject({ loading: false, unfinishedCount: 3, doneCount: 1 });
    expect(result.current.progress).toBeUndefined();
  });

  it('discards a count-drift preview and keeps the last complete result atomic if a later refresh fails', async () => {
    const firstEnd = Promise.withResolvers<unknown>();
    const nextEnd = Promise.withResolvers<unknown>();
    let pass = 0;
    gateway = connect(async (method, query) => {
      if (method === LIST_BOARDS) return { boards: [board('default', 2, ++pass)] };
      if (pass === 2) return { cards: [card('first'), card('second')] };
      if (!query.after) return { cards: [card('partial')], nextCursor: cursor };
      return pass === 1 ? firstEnd.promise : nextEnd.promise;
    });
    const { result } = renderHook(() => useWorkboard());
    await advance();
    expect(result.current.cards[0].id).toBe('partial');
    firstEnd.resolve({ cards: [] });
    await advance();
    expect(result.current).toMatchObject({ loading: false, cards: [] });
    expect(result.current.progress).toBeUndefined();
    expect(result.current.error).toBeTruthy();
    act(() => result.current.refresh());
    await advance();
    const complete = result.current.cards;
    expect(complete.map(c => c.id)).toEqual(['first', 'second']);
    act(() => result.current.refresh());
    await advance(600);
    expect(result.current.refreshing).toBe(true);
    expect(result.current.progress).toBeUndefined();
    expect(result.current.cards).toBe(complete);
    nextEnd.reject(new Error('Timeout'));
    await advance();
    expect(result.current.cards).toBe(complete);
    expect(result.current.error).toBeTruthy();
    expect(result.current.refreshing).toBe(false);
  });

  it.each(['hidden', 'inactive', 'local'])('cancels pending preview publication when %s', async reason => {
    const last = Promise.withResolvers<unknown>();
    gateway = connect(async (method, query) => {
      if (method === LIST_BOARDS) return { boards: [board('default', 3)] };
      const after = query.after as typeof cursor | undefined;
      if (!after) return { cards: [card('first')], nextCursor: cursor };
      if (after.id === cursor.id) return { cards: [card('queued')], nextCursor: { ...cursor, id: 'queued' } };
      return last.promise;
    });
    const { result, rerender } = renderHook((active: boolean) => useWorkboard(active), { initialProps: true });
    await advance();
    expect(result.current.cards.map(c => c.id)).toEqual(['first']);
    if (reason === 'hidden') {
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    } else if (reason === 'inactive') rerender(false);
    else act(() => result.current.setBoardId(NERVE_BOARD));
    await advance(600);
    expect(result.current.cards).toEqual([]);
    expect(result.current.progress).toBeUndefined();
    last.resolve({ cards: [card('stale')] });
    await advance();
    expect(result.current.cards).toEqual([]);
    expect(result.current.refreshing).toBe(false);
  });

  it('counts only the selected board and never mixes late pages into the new source', async () => {
    const tail = Promise.withResolvers<unknown>();
    const selectedTail = Promise.withResolvers<unknown>();
    gateway = connect(async (method, query) => {
      if (method === LIST_BOARDS) return { boards: [board('default', 2), board('other', 2)] };
      if (query.boardId === 'other') return query.after
        ? selectedTail.promise
        : { cards: [card('other-first', 'running', 'other')], nextCursor: cursor };
      if (query.after) return tail.promise;
      return { cards: [card('old')], nextCursor: cursor };
    });
    const { result } = renderHook(() => useWorkboard());
    await advance();
    expect(result.current.progress).toEqual({ read: 1, total: 4 });
    act(() => result.current.setBoardId('other'));
    await advance();
    tail.resolve({ cards: [card('late')] });
    await advance();
    expect(result.current.progress).toEqual({ read: 1, total: 2 });
    expect(result.current.cards.map(c => c.id)).toEqual(['other-first']);
    selectedTail.resolve({ cards: [card('other-last', 'review', 'other')] });
    await advance();
    expect(result.current.cards.map(c => c.id)).toEqual(['other-first', 'other-last']);
    expect(result.current.progress).toBeUndefined();
  });

  it('reads all pages, filters archives and session boards, and shares the source and Done selection across views', async () => {
    gateway = connect(async (method, query) => {
      if (method === LIST_BOARDS) return { boards: [
        { ...board('default', 2), total: 3, archived: 1 }, board('nerve'),
        { ...board('old'), archivedAt: 23 }, { ...board('sessions'), kind: 'sessions' },
      ] };
      if (query.boardId === 'nerve') return { cards: [card('extra', 'scheduled', 'nerve')] };
      if (query.after) return { cards: [card('seen', 'review'), card('finished', 'done')] };
      return { nextCursor: cursor, cards: [card('seen'), { ...card('gone'), metadata: { archivedAt: 30 } }] };
    });
    const first = renderHook(() => useWorkboard());
    const second = renderHook(() => useWorkboard());
    await advance();
    expect(first.result.current.boards.map(b => b.id)).toEqual(['default', 'nerve']);
    expect(first.result.current.cards.map(c => c.status)).toEqual(['review', 'scheduled']);
    expect(first.result.current).toMatchObject({ unfinishedCount: 2, doneCount: 1 });
    expect(gateway.rpc.mock.calls.filter(([method]) => method === LIST_CARDS)).toEqual([
      [LIST_CARDS, { boardId: 'default' }], [LIST_CARDS, { boardId: 'default', after: cursor }], [LIST_CARDS, { boardId: 'nerve' }],
    ]);
    act(() => { first.result.current.setShowDone(true); first.result.current.setBoardId('default'); });
    await advance();
    expect(second.result.current.cards.map(c => c.status)).toEqual(['review', 'done']);
    first.unmount();
    second.unmount();
    const next = renderHook(() => useWorkboard());
    await advance();
    expect(next.result.current).toMatchObject({ boardId: 'default', showDone: true });
    expect(gateway.rpc.mock.calls.filter(([method]) => method === LIST_CARDS)).toHaveLength(3);
  });

  it('coalesces changes, keeps unchanged boards cached and revalidates on reconnect', async () => {
    let updated = 1;
    gateway = connect(async (method, query) => {
      if (method === LIST_BOARDS) return { boards: [board('default', 1, updated), board('other')] };
      if (query.boardId === 'other') return { cards: [card('other', 'done', 'other')] };
      if (query.sinceRevision && updated === 3) return { unchanged: true, revision };
      return { cards: [card('work', updated === 1 ? 'running' : 'blocked')], revision };
    });
    const { result, rerender } = renderHook(() => useWorkboard());
    await advance();
    expect(result.current.cards[0].status).toBe('running');
    gateway.rpc.mockClear();
    updated = 2;
    gateway.change(3);
    gateway.change(4);
    await advance(1_100);
    expect(result.current.cards[0].status).toBe('blocked');
    expect(gateway.rpc.mock.calls).toEqual([[LIST_BOARDS, {}], [LIST_CARDS, { boardId: 'default', sinceRevision: revision }]]);
    gateway.rpc.mockClear();
    gateway.change(4);
    await advance(1_100);
    expect(gateway.rpc).not.toHaveBeenCalled();
    gateway.connectionState = 'reconnecting';
    rerender();
    expect(result.current).toMatchObject({ available: true, cards: [{ status: 'blocked' }] });
    updated = 3;
    gateway.connectionState = 'connected';
    gateway.connectionEpoch++;
    rerender();
    await advance();
    expect(gateway.rpc).toHaveBeenCalledWith(LIST_CARDS, { boardId: 'default', sinceRevision: revision });
    expect(result.current.cards[0].status).toBe('blocked');
  });

  it('stops paging on a local selection and forgets it and any old response for a different viewer', async () => {
    const { promise: page, resolve: finish } = Promise.withResolvers<unknown>();
    gateway = connect(async method => method === LIST_BOARDS ? { boards: [board()] }
      : gateway.viewerEpoch === 1 ? page : { cards: [card('new')] });
    const { result, rerender } = renderHook(() => useWorkboard());
    await advance();
    const first = result.current.scopeKey;
    act(() => { result.current.setBoardId(NERVE_BOARD); result.current.setShowDone(true); });
    gateway.rpc.mockClear();
    gateway.change(2);
    await advance(65_000);
    expect(result.current.boards[0].id).toBe('default');
    expect(gateway.rpc).not.toHaveBeenCalled();
    gateway.viewerEpoch++;
    rerender();
    await advance();
    finish({ cards: [card('old')], nextCursor: cursor });
    await advance();
    expect(result.current.scopeKey).not.toBe(first);
    expect(result.current).toMatchObject({ boardId: null, showDone: false, cards: [{ id: 'new' }] });
    expect(gateway.rpc.mock.calls.filter(([method]) => method === LIST_CARDS)).toHaveLength(1);
  });

  it('stays local without advertised methods and honors an explicit local request when the connection returns', async () => {
    gateway.methods = null;
    const { result, rerender } = renderHook(() => useWorkboard());
    expect(result.current.available).toBe(false);
    act(() => result.current.setBoardId(NERVE_BOARD));
    gateway.methods = new Set([LIST_CARDS, LIST_BOARDS]);
    rerender();
    await advance();
    expect(result.current).toMatchObject({ available: true, boardId: NERVE_BOARD, boards: [{ id: 'default' }] });
    expect(gateway.rpc.mock.calls).toEqual([[LIST_BOARDS, {}]]);
  });

  it('makes no requests for hidden or inactive surfaces and falls back to local on a refused read', async () => {
    gateway.rpc.mockRejectedValue(new GatewayRequestError('missing scope: operator.read', 'FORBIDDEN'));
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const { result, rerender } = renderHook((active: boolean) => useWorkboard(active), { initialProps: true });
    await advance(65_000);
    rerender(false);
    visibility.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    await advance(65_000);
    expect(gateway.rpc).not.toHaveBeenCalled();
    rerender(true);
    await advance(65_000);
    expect(gateway.rpc).toHaveBeenCalledTimes(1);
    expect(result.current).toMatchObject({ available: false, loading: false });
  });

  it('drops an archived selection even when its replacement board cannot load', async () => {
    let archived = false;
    gateway = connect(async method => {
      if (method === LIST_BOARDS) return { boards: archived ? [board('other')] : [board()] };
      if (archived) throw new Error('Timeout');
      return { cards: [card('removed')] };
    });
    const { result } = renderHook(() => useWorkboard());
    await advance();
    act(() => result.current.setBoardId('default'));
    await advance();
    expect(result.current.cards[0].id).toBe('removed');
    archived = true;
    gateway.change(3);
    await advance(1_100);
    expect(result.current).toMatchObject({ boardId: null, cards: [], refreshing: false });
    expect(result.current.error).toBeTruthy();
  });

  it('does not publish a partial board or request forever when a cursor repeats', async () => {
    gateway = connect(async method => method === LIST_BOARDS ? { boards: [board('default', 4)] }
      : { cards: [card('first')], nextCursor: cursor });
    const { result } = renderHook(() => useWorkboard());
    await advance();
    expect(result.current.cards).toEqual([]);
    expect(result.current.error).toBeTruthy();
    expect(gateway.rpc).toHaveBeenCalledTimes(3);
  });

  it('keeps its picker while a line is down only where the gateway offers Workboard', async () => {
    const { result, rerender } = renderHook(() => useWorkboard());
    await advance();
    expect(result.current.available).toBe(true);
    gateway = { ...gateway, connectionState: 'reconnecting', methods: null };
    rerender();
    expect(result.current.available).toBe(true);

    gateway = { ...connect(async () => ({})), methods: new Set(['chat.send']) };
    rerender();
    act(() => result.current.setBoardId(NERVE_BOARD));
    expect(result.current.available).toBe(false);
    gateway = { ...gateway, connectionState: 'reconnecting', methods: null };
    rerender();
    expect(result.current.available).toBe(false);
  });

  describe('while the line is down', () => {
    const drop = () => { gateway = { ...gateway, connectionState: 'reconnecting' }; };
    const restore = () => { gateway = { ...gateway, connectionState: 'connected', connectionEpoch: gateway.connectionEpoch + 1 }; };
    const cardReads = () => gateway.rpc.mock.calls.filter(([method]) => method === LIST_CARDS).map(([, query]) => query.boardId);
    beforeEach(() => {
      gateway = connect(async (method, query) => method === LIST_BOARDS ? { boards: [board(), board('other')] }
        : { cards: [card(`${query.boardId}-${gateway.connectionEpoch}`, 'todo', query.boardId as string)] });
    });

    it('switches between boards already read, then refreshes the chosen one on reconnect', async () => {
      const { result, rerender } = renderHook(() => useWorkboard());
      await advance();
      drop();
      rerender();
      gateway.rpc.mockClear();
      act(() => result.current.setBoardId('other'));
      expect(result.current).toMatchObject({ available: true, waiting: false, loading: false, boardId: 'other', cards: [{ id: 'other-1' }] });
      act(() => result.current.setBoardId(NERVE_BOARD));
      expect(result.current.available).toBe(true);
      act(() => result.current.setBoardId(null));
      expect(result.current.cards.map(c => c.id)).toEqual(['default-1', 'other-1']);
      act(() => result.current.setBoardId('other'));
      await advance(65_000);
      expect(gateway.rpc).not.toHaveBeenCalled();
      restore();
      rerender();
      await advance();
      expect(result.current).toMatchObject({ available: true, boardId: 'other', cards: [{ id: 'other-2' }] });
      expect(cardReads()).toEqual(['other']);
    });

    it('waits on a board that was never read, never shows part of All, and loads the choice on reconnect', async () => {
      const { result, rerender } = renderHook(() => useWorkboard());
      act(() => result.current.setBoardId('default'));
      await advance();
      expect(cardReads()).toEqual(['default']);
      drop();
      rerender();
      act(() => result.current.setBoardId(null));
      expect(result.current).toMatchObject({ available: true, waiting: true, loading: false, cards: [], error: null });
      act(() => result.current.setBoardId('other'));
      expect(result.current).toMatchObject({ available: true, waiting: true, loading: false, boardId: 'other', cards: [], error: null });
      restore();
      rerender();
      expect(result.current).toMatchObject({ waiting: false, loading: true });
      await advance();
      expect(result.current).toMatchObject({ waiting: false, loading: false, boardId: 'other', cards: [{ id: 'other-2' }] });
    });

    it('keeps the selection when the line drops before the first cards arrive', async () => {
      const lost = Promise.withResolvers<unknown>();
      const answer = gateway.rpc.getMockImplementation()!;
      gateway.rpc.mockImplementation((method, query) => method === LIST_CARDS && gateway.connectionEpoch === 1 ? lost.promise : answer(method, query));
      const { result, rerender } = renderHook(() => useWorkboard());
      act(() => result.current.setBoardId('other'));
      await advance();
      expect(result.current).toMatchObject({ loading: true, boardId: 'other' });
      // The socket refuses what is under way before React hears that it closed
      lost.reject(new Error('WebSocket disconnected'));
      await advance();
      drop();
      rerender();
      expect(result.current).toMatchObject({ available: true, waiting: true, loading: false, boardId: 'other', error: null });
      restore();
      rerender();
      await advance();
      expect(result.current).toMatchObject({ waiting: false, boardId: 'other', cards: [{ id: 'other-2' }], error: null });
    });

    it('shows what was read of a board chosen just before the drop was noticed', async () => {
      const { result, rerender } = renderHook(() => useWorkboard());
      await advance();
      gateway.rpc.mockReturnValue(new Promise(() => {}));
      act(() => result.current.setBoardId('other'));
      await advance();
      expect(result.current).toMatchObject({ loading: true, cards: [] });
      drop();
      rerender();
      expect(result.current).toMatchObject({ available: true, waiting: false, loading: false, boardId: 'other', cards: [{ id: 'other-1' }] });
    });

    it('drops a board chosen offline that is gone when the line returns', async () => {
      const { result, rerender } = renderHook(() => useWorkboard());
      await advance();
      drop();
      rerender();
      act(() => result.current.setBoardId('other'));
      gateway.rpc.mockImplementation(async method => method === LIST_BOARDS ? { boards: [board()] } : { cards: [card('left')] });
      restore();
      rerender();
      await advance();
      expect(result.current).toMatchObject({ boardId: null, boards: [{ id: 'default' }], cards: [{ id: 'left' }] });
    });

    it('stays local when the gateway came back without Workboard before this drop', async () => {
      const { result, rerender } = renderHook(() => useWorkboard());
      await advance();
      drop();
      rerender();
      restore();
      gateway.methods = new Set(['chat.send']);
      rerender();
      expect(result.current.available).toBe(false);
      drop();
      rerender();
      expect(result.current.available).toBe(false);
    });
  });
});
