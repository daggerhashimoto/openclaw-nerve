/**
 * Reading a room's history back in pages: the first page and the ones before it, the
 * states at the top, and what a read of the newest entries (a reconnect, a recovery,
 * a refresh) does to pages already loaded.
 */
import { describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { ChatMessage } from '@/types';
import type { ChatMsg } from '@/features/chat/types';
import { isUnsentPrompt, keepUnsentMessages, processChatMessages, transcriptRowId } from '@/features/chat/operations';
import { readChatHistory } from '@/features/chat/operations/historyPaging';
import { SimGateway } from '@/test/sim/gatewaySim';
import { embeddedTranscript, longTranscript, mixedTranscript } from '@/test/fixtures/historyTranscripts';
import { FIRST_PAGE_LIMIT, FIRST_PAGE_MAX_BYTES, HISTORY_LIMIT, MAX_JOIN_PAGES, OLDER_PAGE_LIMIT, markLiveFinal, mergeFinalMessages, useChatMessages } from './useChatMessages';

const ROOM = 'agent:main:main';

/** A gateway that pages, holding `entries` as its transcript. A page holds at most `budget` bytes. */
function pagedGateway(entries: ChatMessage[], budget = 12_000) {
  const gateway = new SimGateway(1, [], { defaultMaxBytes: budget });
  gateway.transcript.push(...(structuredClone(entries) as never[]));
  return gateway;
}

/** Let the gateway take, answer and deliver everything asked of it, and the client ask what its answers lead to. */
async function pump(gateway: SimGateway) {
  await act(async () => {
    for (let round = 0; round < 40; round++) {
      let worked = false;
      while (gateway.canHandle || gateway.canAnswer || gateway.canDeliver) {
        worked = true;
        if (gateway.canHandle) gateway.handleOne();
        else if (gateway.canAnswer) gateway.answerOne();
        else gateway.deliverNext();
        await Promise.resolve();
      }
      // Let what the client does with an answer run: it may ask for more
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (!worked && !(gateway.canHandle || gateway.canAnswer || gateway.canDeliver)) break;
    }
  });
}

function setup(gateway: SimGateway, room = ROOM) {
  const currentSessionRef = { current: room };
  const hook = renderHook(() => useChatMessages({ rpc: gateway.rpc, currentSessionRef }));
  const open = async (next = room, startup = false) => {
    act(() => {
      currentSessionRef.current = next;
      hook.result.current.resetMessageState(next);
    });
    let load!: Promise<void>;
    act(() => { load = hook.result.current.loadHistory(next, { startup }); });
    await pump(gateway);
    await load;
  };
  const all = () => hook.result.current.getAllMessages();
  const older = () => hook.result.current.older;
  /** Scroll back until the start is loaded (or `pages` more pages were asked for). */
  const scrollBack = async (pages = 100) => {
    for (let i = 0; i < pages && hook.result.current.hasMore; i++) {
      act(() => { hook.result.current.loadMore(); });
      await pump(gateway);
    }
  };
  return { hook, currentSessionRef, open, all, older, scrollBack };
}

/** Rows as the transcript gives them: ids that come from it stay, generated ones do not matter. */
const shape = (rows: ChatMsg[]) => rows.map((row) => ({ ...row, msgId: transcriptRowId(row) ?? '(generated)' }));
/** What a fresh load of these entries shows on screen */
const rowsOf = (entries: ChatMessage[]) => shape(keepUnsentMessages([], processChatMessages(entries, { sessionKey: ROOM })));

describe('reading older pages', () => {
  const entries = longTranscript(5);

  it('starts with a small page before cursor support is known and reaches every older row once', async () => {
    const gateway = pagedGateway(entries, 512_000);
    const { open, scrollBack, all } = setup(gateway);
    await open(ROOM, true);
    expect(gateway.historyRequests[0]).toEqual({ sessionKey: ROOM, limit: 12 });
    expect(gateway.historyRequests[1]).toMatchObject({ limit: 50, maxBytes: FIRST_PAGE_MAX_BYTES * 2 });
    await scrollBack();
    expect(shape(all())).toEqual(rowsOf(entries));
    expect(gateway.historyRequests.every(request => request.limit !== HISTORY_LIMIT)).toBe(true);
  });

  it.each([false, true])('reports a heartbeat just beyond the startup page (linked result on first page: %s)', async linked => {
    const timestamp = Date.parse('2026-11-24T19:05:00Z');
    const newest: ChatMessage[] = Array.from({ length: 12 }, (_, i) => ({
      role: 'user', content: 'Prompt', __openclaw: { id: `p-${i}` },
    }));
    if (linked) newest[0] = {
      role: 'toolResult', toolCallId: 'hb', timestamp: timestamp + 1000,
      content: [{ type: 'text', text: 'accepted' }], __openclaw: { id: 'result' },
    };
    const gateway = pagedGateway([{
      role: 'assistant', timestamp, __openclaw: { id: 'call' },
      content: [{ type: 'toolCall', id: 'hb', name: 'heartbeat_respond', arguments: {} }],
    }, ...newest]);
    const onLatestHeartbeat = vi.fn();
    const hook = renderHook(() => useChatMessages({ rpc: gateway.rpc, currentSessionRef: { current: ROOM }, onLatestHeartbeat }));
    act(() => {
      hook.result.current.resetMessageState(ROOM);
      void hook.result.current.loadHistory(ROOM, { startup: true });
    });
    await pump(gateway);
    expect(gateway.historyRequests).toHaveLength(2);
    expect(onLatestHeartbeat).toHaveBeenLastCalledWith(linked ? timestamp + 1000 : timestamp);
  });

  it('matches a heartbeat result to its call across two older pages', async () => {
    const time = Date.parse('2026-11-24T19:05:00Z');
    const rpc = vi.fn()
      .mockResolvedValueOnce({ messages: [{ role: 'user', content: 'Hello', __openclaw: { id: 'newest' } }], olderCursor: 'p2', hasMore: true })
      .mockResolvedValueOnce({ messages: [{
        role: 'toolResult', toolCallId: 'hb', timestamp: time + 1000,
        content: [{ type: 'text', text: 'accepted' }], __openclaw: { id: 'result' },
      }], olderCursor: 'p3' })
      .mockResolvedValueOnce({ messages: [{
        role: 'assistant', timestamp: time, __openclaw: { id: 'call' },
        content: [{ type: 'toolCall', id: 'hb', name: 'heartbeat_respond', arguments: {} }],
      }] });
    const onLatestHeartbeat = vi.fn();
    const hook = renderHook(() => useChatMessages({ rpc, currentSessionRef: { current: ROOM }, onLatestHeartbeat }));
    await act(async () => {
      hook.result.current.resetMessageState(ROOM);
      await hook.result.current.loadHistory(ROOM, { startup: true });
    });
    await act(async () => { hook.result.current.readOlder(); });
    expect(rpc).toHaveBeenCalledTimes(3);
    expect(onLatestHeartbeat).toHaveBeenLastCalledWith(time + 1000);
  });

  it('stops startup read-ahead when a refresh already supplied older rows, and scrolls from the new cursor', async () => {
    const entry = (id: string) => ({ role: 'user', content: id, __openclaw: { id } });
    let finish!: (value: unknown) => void;
    const page = new Promise(resolve => { finish = resolve; });
    const rpc = vi.fn()
      .mockResolvedValueOnce({ messages: [entry('new')], hasMore: true, olderCursor: 'initial' })
      .mockReturnValueOnce(page)
      .mockResolvedValueOnce({ messages: [entry('middle'), entry('new')], hasMore: true, olderCursor: 'refreshed' })
      .mockResolvedValueOnce({ messages: [entry('old')] });
    const hook = renderHook(() => useChatMessages({ rpc, currentSessionRef: { current: ROOM } }));
    await act(async () => {
      hook.result.current.resetMessageState(ROOM);
      await hook.result.current.loadHistory(ROOM, { startup: true });
      const refreshed = await readChatHistory({ rpc, sessionKey: ROOM, limit: 100 });
      hook.result.current.stageRead(ROOM, refreshed).apply({ merge: true });
      finish({ messages: [entry('middle')], olderCursor: 'stale' });
    });
    expect(rpc).toHaveBeenCalledTimes(3);
    expect(hook.result.current.older.state).toBe('idle');
    expect(hook.result.current.hasMore).toBe(true);
    await act(async () => { hook.result.current.loadMore(); });
    expect(rpc).toHaveBeenLastCalledWith('chat.history', { sessionKey: ROOM, cursor: 'refreshed', limit: OLDER_PAGE_LIMIT });
    expect(hook.result.current.messages.map(row => row.rawText)).toEqual(['old', 'middle', 'new']);
  });

  it('keeps the loader up when only hidden entries arrived before the next page', async () => {
    let finish!: (answer: unknown) => void;
    const older = new Promise(resolve => { finish = resolve; });
    const rpc = vi.fn(async (_method: string, params?: Record<string, unknown>) => params?.cursor ? older : ({
      messages: [{ role: 'assistant', content: 'NO_REPLY', __openclaw: { id: 'hidden' } }],
      olderCursor: 'earlier',
      hasMore: true,
    }));
    const hook = renderHook(() => useChatMessages({ rpc, currentSessionRef: { current: ROOM } }));
    let load!: Promise<void>;
    await act(async () => {
      hook.result.current.resetMessageState(ROOM);
      load = hook.result.current.loadHistory(ROOM, { startup: true });
    });
    expect(hook.result.current.older.state).toBe('loading');
    expect(hook.result.current.historyLoaded).toBe(false);
    await act(async () => {
      finish({ messages: [{ role: 'user', content: 'Earlier prompt', __openclaw: { id: 'visible' } }] });
      await load;
    });
    expect(hook.result.current.historyLoaded).toBe(true);
    expect(hook.result.current.messages.map(row => row.rawText)).toEqual(['Earlier prompt']);
  });

  it('follows a short startup read with a full window on a gateway without cursors', async () => {
    const rpc = vi.fn(async (_method: string, params?: Record<string, unknown>) => ({
      messages: entries.slice(-Number(params?.limit)),
      hasMore: true,
    }));
    const hook = renderHook(() => useChatMessages({ rpc, currentSessionRef: { current: ROOM } }));
    act(() => { hook.result.current.resetMessageState(ROOM); });
    await act(async () => { await hook.result.current.loadHistory(ROOM, { startup: true }); });
    expect(rpc.mock.calls.map(([, params]) => params?.limit)).toEqual([12, HISTORY_LIMIT]);
    expect(shape(hook.result.current.getAllMessages())).toEqual(rowsOf(entries.slice(-HISTORY_LIMIT)));
  });

  it('opens with the first page alone, reads the next page ahead, and asks for no full read', async () => {
    const gateway = pagedGateway(entries, 20_000);
    const { hook, open, all } = setup(gateway);
    await open();

    expect(gateway.historyRequests[0]).toEqual({ sessionKey: ROOM, limit: FIRST_PAGE_LIMIT });
    expect(gateway.historyRequests[1]).toMatchObject({ sessionKey: ROOM, limit: OLDER_PAGE_LIMIT });
    expect(typeof gateway.historyRequests[1].cursor).toBe('string');
    expect(gateway.historyRequests.some((request) => request.limit === HISTORY_LIMIT)).toBe(false);
    expect(hook.result.current.historyLoaded).toBe(true);
    expect(hook.result.current.hasMore).toBe(true);
    expect(all().length).toBeGreaterThan(hook.result.current.messages.length);
  });

  it('scrolls back to the start of the conversation: every row once, the rows of one read of everything', async () => {
    const gateway = pagedGateway(entries);
    const { hook, open, all, older, scrollBack } = setup(gateway);
    await open();
    await scrollBack();

    expect(hook.result.current.hasMore).toBe(false);
    expect(older()).toMatchObject({ state: 'idle', start: true, reloaded: false });
    expect(shape(all())).toEqual(rowsOf(entries));
    const ids = all().map(transcriptRowId);
    expect(new Set(ids).size).toBe(ids.length);
    // Pages after the first: each asks with the cursor the one before it gave, and the last has none to give
    const pages = gateway.historyRequests.filter((request) => request.cursor);
    expect(pages.length).toBeGreaterThan(2);
    expect(new Set(pages.map((request) => request.cursor)).size).toBe(pages.length);
  });

  it('shows rows 30 at a time from the ones read, and reads the next page ahead only when few are left hidden', async () => {
    // Pages of about 100 entries: plenty of rows are read ahead
    const roomy = pagedGateway(entries, 200_000);
    const wide = setup(roomy);
    await wide.open();
    expect(wide.hook.result.current.messages).toHaveLength(50);
    const requestsBefore = roomy.historyRequests.length;
    act(() => { wide.hook.result.current.loadMore(); });
    expect(wide.hook.result.current.messages).toHaveLength(80);
    expect(wide.all().length - 80).toBeGreaterThanOrEqual(60);
    expect(roomy.historyRequests).toHaveLength(requestsBefore);

    // Few rows left hidden: the next page is asked for before the reader reaches it
    const gateway = pagedGateway(entries, 30_000);
    const narrow = setup(gateway);
    await narrow.open();
    const before = gateway.historyRequests.length;
    act(() => { narrow.hook.result.current.loadMore(); });
    expect(narrow.all().length - narrow.hook.result.current.messages.length).toBeLessThan(60);
    await pump(gateway);
    expect(gateway.historyRequests.length).toBeGreaterThan(before);
  });

  it('keeps going through pages that bring no row, while a cursor is given', async () => {
    const tail = mixedTranscript();
    const rpc = vi.fn(async (_method: string, params?: Record<string, unknown>) => {
      if (!params?.cursor) return { messages: tail.slice(-30), olderCursor: 'c1', hasMore: true, sessionId: 's' };
      if (params.cursor === 'c1') return { messages: [], olderCursor: 'c2', sessionId: 's' };
      if (params.cursor === 'c2') return { messages: [], olderCursor: 'c3', sessionId: 's' };
      return { messages: tail.slice(0, -30), sessionId: 's' };
    });
    const currentSessionRef = { current: ROOM };
    const hook = renderHook(() => useChatMessages({ rpc, currentSessionRef }));
    act(() => { hook.result.current.resetMessageState(ROOM); });
    await act(async () => { await hook.result.current.loadHistory(ROOM); });
    await act(async () => { await Promise.resolve(); });

    // The read-ahead went through both empty pages to the one with entries, and found the start
    expect(rpc.mock.calls.filter(([, params]) => (params as { cursor?: string } | undefined)?.cursor).map(([, params]) => (params as { cursor: string }).cursor))
      .toEqual(['c1', 'c2', 'c3']);
    expect(hook.result.current.older).toMatchObject({ state: 'idle', start: true });
    expect(shape(hook.result.current.getAllMessages())).toEqual(rowsOf(tail));
  });

  it('keeps buffered legacy messages searchable without offering a nonexistent gateway page', async () => {
    const messages = Array.from({ length: HISTORY_LIMIT }, (_, i) => ({
      role: 'user', content: 'Note ' + i, timestamp: 1700000000000 + i * 1000,
    }));
    const rpc = vi.fn(async () => ({ messages, hasMore: true }));
    const hook = renderHook(() => useChatMessages({ rpc, currentSessionRef: { current: ROOM } }));
    act(() => { hook.result.current.resetMessageState(ROOM); });
    await act(async () => { await hook.result.current.loadHistory(ROOM); });
    expect(hook.result.current.hasMore).toBe(true);
    expect(hook.result.current.rowsAbove.length).toBeGreaterThan(0);
    expect(hook.result.current.older.canRead).toBe(false);
    expect(hook.result.current.readOlder()).toBe(false);
  });

  it('shows no start marker, and reads no page, for a gateway that gives no cursor', async () => {
    const tail = mixedTranscript();
    const rpc = vi.fn(async () => ({ messages: tail.slice(-20), hasMore: true }));
    const currentSessionRef = { current: ROOM };
    const hook = renderHook(() => useChatMessages({ rpc, currentSessionRef }));
    act(() => { hook.result.current.resetMessageState(ROOM); });
    await act(async () => { await hook.result.current.loadHistory(ROOM); });

    // As before: the short first read, then the full one
    expect(rpc.mock.calls.map(([, params]) => (params as { limit: number }).limit)).toEqual([FIRST_PAGE_LIMIT, HISTORY_LIMIT]);
    expect(hook.result.current.older.start).toBe(false);
    act(() => { hook.result.current.loadMore(); });
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it('marks the start of a conversation a first read holds whole', async () => {
    const gateway = pagedGateway(mixedTranscript(), 10_000_000);
    const { hook, open, older } = setup(gateway);
    await open();
    expect(older().start).toBe(true);
    expect(hook.result.current.hasMore).toBe(hook.result.current.getAllMessages().length > 50);
    expect(gateway.historyRequests).toHaveLength(1);
  });

  it('bounds speculative traffic and rejoins retained pages without downloading a full window', async () => {
    const gateway = pagedGateway(entries, 512_000);
    const { open, all, scrollBack } = setup(gateway);
    await open();
    expect(gateway.historyRequests[1]).toMatchObject({ maxBytes: FIRST_PAGE_MAX_BYTES * 2 });
    await open('agent:other:main');
    const before = gateway.historyRequests.length;
    await open();
    expect(gateway.historyRequests[before]).toMatchObject({ limit: FIRST_PAGE_LIMIT, maxBytes: FIRST_PAGE_MAX_BYTES });
    await scrollBack();
    expect(shape(all())).toEqual(rowsOf(entries));
  });

  it('refreshes a cached screen without retained pages before requesting older entries', async () => {
    const gateway = pagedGateway(entries, 512_000);
    const { open, scrollBack, all } = setup(gateway);
    await open();
    // Only three rooms keep all pages. The first still has its screen when reopened.
    for (const key of ['two', 'three', 'four', 'five']) await open('agent:' + key + ':main');
    const before = gateway.historyRequests.length;
    await open();
    expect(gateway.historyRequests[before]).toMatchObject({ limit: FIRST_PAGE_LIMIT, maxBytes: FIRST_PAGE_MAX_BYTES });
    expect(gateway.historyRequests[before + 1]).toMatchObject({ limit: 50 });
    await scrollBack();
    expect(shape(all())).toEqual(rowsOf(entries));
  });

  it('keeps identical replies from distinct background turns before their prompts arrive', async () => {
    const gateway = pagedGateway(entries, 512_000);
    const { hook, currentSessionRef, open, all } = setup(gateway);
    await open();
    await open('agent:other:main');
    const now = Date.now();
    act(() => {
      for (const [i, run] of ['r1', 'r2'].entries()) {
        const rows = processChatMessages([{ role: 'assistant', content: 'Done', timestamp: now + i * 1000 }]);
        hook.result.current.rememberBackgroundReply(ROOM, run, rows);
      }
      currentSessionRef.current = ROOM;
      hook.result.current.resetMessageState(ROOM);
    });
    expect(all().slice(-2).map(row => row.liveFinal?.runId)).toEqual(['r1', 'r2']);
  });

  it('keeps older pages and the visible window when a reply finishes while away', async () => {
    const gateway = pagedGateway(entries, 512_000);
    const { hook, currentSessionRef, open, scrollBack, all } = setup(gateway);
    await open();
    await scrollBack();
    const count = all().length;
    const first = hook.result.current.messages[0].msgId;
    await open('agent:other:main');
    const rows = processChatMessages([{ role: 'assistant', content: 'All done', timestamp: Date.now() }]);
    act(() => {
      hook.result.current.rememberBackgroundReply(ROOM, 'done', rows);
      currentSessionRef.current = ROOM;
      hook.result.current.resetMessageState(ROOM);
    });
    expect(all()).toHaveLength(count + 1);
    expect(hook.result.current.messages.at(-1)?.rawText).toBe('All done');
    expect(hook.result.current.messages[0].msgId).toBe(first);
  });

  it('asks the first page of a later room for a smaller byte budget once the gateway has given a cursor', async () => {
    const gateway = pagedGateway(entries);
    const { open } = setup(gateway);
    await open();
    expect(gateway.historyRequests[0]).not.toHaveProperty('maxBytes');
    await open('agent:other:main');
    const firstOfSecond = gateway.historyRequests.filter((request) => request.limit === FIRST_PAGE_LIMIT).at(-1);
    expect(firstOfSecond).toMatchObject({ limit: FIRST_PAGE_LIMIT, maxBytes: FIRST_PAGE_MAX_BYTES });
  });
});

describe('when reading a page goes wrong', () => {
  const entries = longTranscript(4);

  it('says so at the top, keeps the cursor, and reads the page again on Retry', async () => {
    const gateway = pagedGateway(entries);
    gateway.failNextPages = 1;
    const { hook, open, all, older } = setup(gateway);
    await open();

    expect(older()).toMatchObject({ state: 'error', error: 'history page unavailable' });
    expect(hook.result.current.hasMore).toBe(true);
    const rowsBefore = all().length;
    await act(async () => { hook.result.current.retryOlder(); });
    await pump(gateway);
    expect(older()).toMatchObject({ state: 'idle', error: null });
    expect(all().length).toBeGreaterThan(rowsBefore);
    // No notice about it was put at the bottom of the transcript
    expect(all().some((row) => row.rawText.includes('unavailable'))).toBe(false);
  });

  it('does not read again as the reader scrolls after a failure, only on Retry, and still shows the rows it has', async () => {
    const gateway = pagedGateway(entries, 200_000);
    gateway.failNextPages = 1;
    const { hook, open, older, all } = setup(gateway);
    await open();
    expect(older().state).toBe('error');
    expect(older().hidden).toBe(true);

    const asked = gateway.historyRequests.length;
    act(() => { hook.result.current.loadMore(); hook.result.current.loadMore(); });
    await pump(gateway);
    expect(gateway.historyRequests).toHaveLength(asked);
    expect(hook.result.current.messages.length).toBeGreaterThan(50);
    expect(older().state).toBe('error');

    await act(async () => { hook.result.current.retryOlder(); });
    await pump(gateway);
    expect(gateway.historyRequests.length).toBeGreaterThan(asked);
    expect(older().state).toBe('idle');
    expect(all().length).toBeGreaterThan(hook.result.current.messages.length - 1);
  });

  it('says whether rows that were read are hidden above the window', async () => {
    const gateway = pagedGateway(entries, 200_000);
    const { hook, open, older } = setup(gateway);
    await open();
    expect(older().hidden).toBe(true);
    for (let i = 0; i < 60 && older().hidden; i++) { act(() => { hook.result.current.loadMore(); }); await pump(gateway); }
    // Everything read is shown; only a page can add more
    expect(older().hidden).toBe(hook.result.current.getAllMessages().length > hook.result.current.messages.length);
  });

  it('stops saying a page is being read when a read replaces the transcript it was read for', async () => {
    // The first page is read, and the page before it is out (the gateway has not answered it)
    const rpc = vi.fn(async (_method: string, params?: Record<string, unknown>) => (
      params?.cursor
        ? new Promise(() => {})
        : { messages: structuredClone(entries.slice(-30)), olderCursor: 'c1', hasMore: true, sessionId: 'session-1' }
    ));
    const currentSessionRef = { current: ROOM };
    const hook = renderHook(() => useChatMessages({ rpc, currentSessionRef }));
    act(() => { hook.result.current.resetMessageState(ROOM); });
    await act(async () => { await hook.result.current.loadHistory(ROOM); });
    await act(async () => { await Promise.resolve(); });
    expect(hook.result.current.older.state).toBe('loading');

    const other = {
      raw: structuredClone(entries.slice(-6)) as ChatMessage[],
      complete: true,
      olderCursor: null,
      sessionId: 'another-session',
      windowReset: false,
      run: { active: null, run: null },
      heartbeatAt: null,
    };
    act(() => { hook.result.current.stageRead(ROOM, other).apply({ force: true }); });
    expect(hook.result.current.older.state).toBe('idle');
  });

  it('reads one page at a time: the reader nearing the top again asks for nothing while a page is out', async () => {
    // The first page is answered; the page before it is asked for and left unanswered
    const cursorReads: Array<Record<string, unknown>> = [];
    const rpc = vi.fn((_method: string, params?: Record<string, unknown>) => {
      if (params?.cursor) {
        cursorReads.push(params);
        return new Promise(() => {});
      }
      return Promise.resolve({ messages: structuredClone(entries.slice(-30)), olderCursor: 'c1', hasMore: true, sessionId: 'session-1' });
    });
    const hook = renderHook(() => useChatMessages({ rpc, currentSessionRef: { current: ROOM } }));
    act(() => { hook.result.current.resetMessageState(ROOM); });
    await act(async () => { await hook.result.current.loadHistory(ROOM); });
    // Opening read the first page ahead: one cursor read, out
    expect(cursorReads).toHaveLength(1);
    expect(hook.result.current.older.state).toBe('loading');

    act(() => { hook.result.current.loadMore(); hook.result.current.loadMore(); hook.result.current.loadMore(); });
    act(() => { hook.result.current.loadMore(); });
    await act(async () => { await Promise.resolve(); });
    expect(cursorReads).toHaveLength(1);
    expect(cursorReads[0]).toMatchObject({ cursor: 'c1', limit: OLDER_PAGE_LIMIT });
  });

  it('drops a page that lands after the room changed', async () => {
    const a = pagedGateway(entries);
    const b = pagedGateway(mixedTranscript(), 10_000_000);
    const rpc = (method: string, params: Record<string, unknown> = {}) => (params.sessionKey === 'room-b' ? b.rpc(method, params) : a.rpc(method, params));
    const currentSessionRef = { current: 'room-a' };
    const hook = renderHook(() => useChatMessages({ rpc, currentSessionRef }));
    const open = async (room: string) => {
      act(() => { currentSessionRef.current = room; hook.result.current.resetMessageState(room); });
      act(() => { void hook.result.current.loadHistory(room); });
      await pump(a);
      await pump(b);
    };
    await open('room-a');
    await act(async () => { while (a.canHandle || a.canAnswer || a.canDeliver) { if (a.canHandle) a.handleOne(); else if (a.canAnswer) a.answerOne(); else a.deliverNext(); await Promise.resolve(); } });
    // A page of room a is asked for and not answered yet
    act(() => { hook.result.current.loadMore(); hook.result.current.loadMore(); hook.result.current.loadMore(); });
    expect(a.canHandle).toBe(true);
    expect(hook.result.current.older.state).toBe('loading');

    await open('room-b');
    const bRows = shape(hook.result.current.getAllMessages());
    expect(bRows).toEqual(rowsOf(mixedTranscript()));
    // Room a's page answers now
    await pump(a);
    expect(shape(hook.result.current.getAllMessages())).toEqual(bRows);
    expect(hook.result.current.older.state).toBe('idle');
  });

  it('reads the newest end again, and says so, when the gateway answers a window reset', async () => {
    const gateway = pagedGateway(entries);
    const { hook, open, all, older, scrollBack } = setup(gateway);
    await open();
    await scrollBack(1);
    const loaded = all().length;

    // The conversation changed under the cursor
    gateway.rotateSession();
    gateway.transcript.splice(0, gateway.transcript.length - 12);
    await scrollBack(2);

    expect(older().reloaded).toBe(true);
    expect(hook.result.current.hasMore).toBe(false);
    expect(all().length).toBeLessThan(loaded);
    expect(shape(all())).toEqual(rowsOf(gateway.transcript as unknown as ChatMessage[]));
    // The newest end was read again, in full
    expect(gateway.historyRequests.at(-1)).toMatchObject({ limit: HISTORY_LIMIT });
  });

  it('forgets what was loaded when the conversation is reset', async () => {
    const gateway = pagedGateway(entries);
    const { hook, open, scrollBack, older } = setup(gateway);
    await open();
    await scrollBack(2);
    act(() => { hook.result.current.discardHistory(); hook.result.current.setAllMessages([]); hook.result.current.applyMessageWindow([], true); });
    expect(hook.result.current.hasMore).toBe(false);
    expect(older()).toMatchObject({ start: false, reloaded: false, state: 'idle' });
    act(() => { hook.result.current.loadMore(); });
    await pump(gateway);
    expect(hook.result.current.getAllMessages()).toEqual([]);
  });
});

describe('with older pages loaded', () => {
  const entries = longTranscript(5);

  /** A room opened and read back two pages, with the rows it showed. */
  async function scrolledUp() {
    const gateway = pagedGateway(entries);
    const room = setup(gateway);
    await room.open();
    await room.scrollBack(2);
    return { gateway, ...room, rows: room.all() };
  }

  it('keeps every page, the same rows, when the room is read from its newest end again (a reconnect)', async () => {
    const { gateway, hook, open, all, older, rows } = await scrolledUp();
    expect(older().start).toBe(false);
    const cursor = gateway.historyRequests.filter((request) => request.cursor).at(-1)?.cursor;

    await open();
    expect(all().length).toBeGreaterThanOrEqual(rows.length);
    // The rows above the newest read are the very rows that were there
    const kept = rows.slice(0, 40);
    expect(all().slice(0, 40).every((row, i) => row === kept[i])).toBe(true);
    expect(older().reloaded).toBe(false);
    expect(shape(all())).toEqual(rowsOf(entries.slice(entries.length - historyRowsEntries(rows, entries))));
    // The way back is where it was
    await act(async () => { hook.result.current.retryOlder(); });
    await pump(gateway);
    expect(gateway.historyRequests.filter((request) => request.cursor).at(-1)?.cursor).not.toBe(cursor);
  });

  it('keeps every page when a read of the newest entries comes (a refresh or a recovery), and shows what arrived', async () => {
    const { gateway, hook, all, rows } = await scrolledUp();
    const arrived = structuredClone(entries.slice(-6)).map((entry, i) => ({
      ...entry,
      timestamp: Number(entry.timestamp) + 10_000_000,
      __openclaw: { ...entry.__openclaw, id: `new-${i}` },
    })) as ChatMessage[];
    gateway.transcript.push(...(arrived as never[]));

    await act(async () => {
      const read = await (async () => {
        const pending = readChatHistory({ rpc: gateway.rpc, sessionKey: ROOM, limit: 100 });
        await pump(gateway);
        return pending;
      })();
      hook.result.current.stageRead(ROOM, read).apply({ merge: true });
    });
    expect(all().length).toBeGreaterThan(rows.length);
    expect(all().slice(0, 40).every((row, i) => row === rows[i])).toBe(true);
    expect(shape(all())).toEqual(rowsOf([...entries.slice(-(historyRowsEntries(rows, entries))), ...arrived]));
  });

  it('keeps the answer to a new prompt through a stale recovery that ends at the same answer to the one before', async () => {
    const now = Date.now();
    const entry = (role: 'user' | 'assistant', id: string, at: number, more: Partial<ChatMessage>, meta: Record<string, unknown>) =>
      ({ role, timestamp: now + at, ...more, __openclaw: { id, ...meta } }) as ChatMessage;
    const stale = [
      entry('user', 'u-a', -40_000, { content: 'Run the tests', idempotencyKey: 'run-a:user' }, { idempotencyKey: 'run-a:user' }),
      entry('assistant', 'a-a', -30_000, { content: 'All green.' }, { runId: 'run-a', runTerminal: true }),
    ];
    const rpc = vi.fn(async () => ({ messages: structuredClone(stale), hasMore: false, sessionId: 's' }));
    const hook = renderHook(() => useChatMessages({ rpc, currentSessionRef: { current: ROOM } }));
    act(() => { hook.result.current.resetMessageState(ROOM); });
    await act(async () => { await hook.result.current.loadHistory(ROOM); });
    const all = () => hook.result.current.getAllMessages();
    const prompt: ChatMsg = { msgId: 'local-b', role: 'user', html: '', rawText: 'Again', timestamp: new Date(now - 20_000), tempId: 'run-b' };
    const final = markLiveFinal(processChatMessages([{ role: 'assistant', content: 'All green.', timestamp: now - 10_000 }]), 'run-b');
    act(() => { hook.result.current.applyMessageWindow(mergeFinalMessages([...all(), prompt], final, 'run-b'), false); });

    for (let i = 0; i < 2; i++) {
      await act(async () => {
        const read = await readChatHistory({ rpc, sessionKey: ROOM, limit: 100 });
        hook.result.current.stageRead(ROOM, read).apply({ merge: true, force: true });
      });
    }
    // The prompt the read lacks is still in front of its answer
    expect(all().map((row) => row.tempId ?? row.liveFinal?.runId ?? row.terminalRunId ?? row.idempotencyKey)).toEqual(['run-a:user', 'run-a', 'run-b', 'run-b']);
    expect(all().map((row) => row.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
  });

  it('keeps a reply the agent just sent, and the prompt still sending, through a read', async () => {
    const { gateway, hook, all, rows } = await scrolledUp();
    const prompt: ChatMsg = {
      msgId: 'local-1',
      role: 'user',
      html: 'next',
      rawText: 'next question',
      timestamp: new Date(),
      pending: true,
      tempId: 'send-1',
    };
    const live: ChatMsg = { msgId: 'live-final', role: 'assistant', html: 'late', rawText: 'a reply history lacks', timestamp: new Date(Number(entries.at(-1)!.timestamp) + 1000) };
    act(() => { hook.result.current.applyMessageWindow([...all(), live, prompt], false); });

    await act(async () => {
      const pending = readChatHistory({ rpc: gateway.rpc, sessionKey: ROOM, limit: 100 });
      await pump(gateway);
      hook.result.current.stageRead(ROOM, await pending).apply({ merge: true, force: true });
    });
    expect(all().slice(0, 40).every((row, i) => row === rows[i])).toBe(true);
    expect(all().at(-1)).toBe(prompt);
    expect(all()).toContain(live);
    expect(all().filter(isUnsentPrompt)).toHaveLength(1);
  });

  it('starts over from the newest entries, and says so, when a read does not join what is loaded', async () => {
    const { gateway, hook, all, older, rows } = await scrolledUp();
    // The transcript grew far past what the read holds
    const extra = Array.from({ length: 120 }, (_, i) => ({
      role: 'assistant',
      content: [{ type: 'text', text: `later reply ${i} `.repeat(20) }],
      timestamp: Date.parse('2027-01-01T00:00:00Z') + i * 1000,
      __openclaw: { id: `later-${i}` },
    }));
    gateway.transcript.push(...(extra as never[]));

    await act(async () => {
      const pending = readChatHistory({ rpc: gateway.rpc, sessionKey: ROOM, limit: 100, maxBytes: 20_000 });
      await pump(gateway);
      hook.result.current.stageRead(ROOM, await pending).apply({ merge: true });
    });
    expect(older().reloaded).toBe(true);
    expect(all().length).toBeLessThan(rows.length);
    expect(all().every((row) => String(row.rawText).includes('later reply') || row.role !== 'assistant')).toBe(true);
    // Paging goes on from the new read's own cursor
    expect(hook.result.current.hasMore).toBe(true);
    await act(async () => { hook.result.current.retryOlder(); });
    await pump(gateway);
    expect(gateway.historyRequests.at(-1)?.cursor).toContain('later-');
  });

  it('keeps the pages of a room left and opened again, for the few rooms that can afford them', async () => {
    const a = pagedGateway(entries);
    const b = pagedGateway(mixedTranscript(), 10_000_000);
    const rpc = (method: string, params: Record<string, unknown> = {}) => (params.sessionKey === 'room-b' ? b.rpc(method, params) : a.rpc(method, params));
    const currentSessionRef = { current: 'room-a' };
    const hook = renderHook(() => useChatMessages({ rpc, currentSessionRef }));
    const open = async (room: string) => {
      act(() => { currentSessionRef.current = room; hook.result.current.resetMessageState(room); });
      act(() => { void hook.result.current.loadHistory(room); });
      await pump(a);
      await pump(b);
    };
    await open('room-a');
    for (let i = 0; i < 4; i++) { act(() => { hook.result.current.loadMore(); }); await pump(a); }
    const loaded = hook.result.current.getAllMessages().length;
    const pagesRead = a.historyRequests.filter((request) => request.cursor).length;
    expect(pagesRead).toBeGreaterThan(1);

    await open('room-b');
    act(() => { currentSessionRef.current = 'room-a'; hook.result.current.resetMessageState('room-a'); });
    // Shown at once, all of it
    expect(hook.result.current.getAllMessages()).toHaveLength(loaded);
    act(() => { void hook.result.current.loadHistory('room-a'); });
    await pump(a);
    expect(hook.result.current.getAllMessages().length).toBeGreaterThanOrEqual(loaded);
    // And the way back goes on from the page it had reached, not from the newest end
    for (let i = 0; i < 20 && hook.result.current.hasMore; i++) { act(() => { hook.result.current.loadMore(); }); await pump(a); }
    const cursors = a.historyRequests.filter((request) => request.cursor).map((request) => request.cursor);
    expect(new Set(cursors).size).toBe(cursors.length);
    expect(shape(hook.result.current.getAllMessages())).toEqual(rowsOf(entries));
  });
});

/** `count` entries the transcript gained, in the shape of its own, newer than everything. */
function arrivals(entries: ChatMessage[], count: number): ChatMessage[] {
  const base = Number(entries.at(-1)!.timestamp);
  return Array.from({ length: count }, (_, i) => (i % 2 === 0
    ? { role: 'user', content: `arrived question ${i}`, timestamp: base + 60_000 + i * 1000, __openclaw: { id: `arrived-${i}` } }
    : { role: 'assistant', content: [{ type: 'text', text: `arrived answer ${i}` }], timestamp: base + 60_000 + i * 1000, __openclaw: { id: `arrived-${i}` } })) as ChatMessage[];
}

describe('a read of the newest entries that does not join what is loaded', () => {
  const entries = longTranscript(5);

  async function scrolledUp() {
    const gateway = pagedGateway(entries);
    const room = setup(gateway);
    await room.open();
    await room.scrollBack(3);
    return { gateway, ...room, loaded: room.all().slice() };
  }

  /** What a recovery does: read the newest entries, and put them on screen. */
  async function recover({ gateway, hook }: Awaited<ReturnType<typeof scrolledUp>>, limit: number) {
    await act(async () => {
      const pending = hook.result.current.readTail(ROOM, limit);
      await pump(gateway);
      hook.result.current.stageRead(ROOM, await pending).apply({ merge: true });
    });
  }

  it('keeps loaded pages when a background read stops short of the cached transcript', async () => {
    const { gateway, hook, open, all, older, loaded, scrollBack } = await scrolledUp();
    await open('agent:other:main');
    const more = arrivals(entries, 120);
    gateway.transcript.push(...(more as never[]));
    const before = gateway.historyRequests.length;
    act(() => { hook.result.current.rememberBackgroundReply(ROOM); });
    await vi.waitFor(() => expect(gateway.canHandle).toBe(true));
    await pump(gateway);
    expect(gateway.historyRequests).toHaveLength(before + 1);
    await open();
    expect(older().reloaded).toBe(false);
    expect(all()[0]).toBe(loaded[0]);
    await scrollBack();
    expect(shape(all())).toEqual(rowsOf([...entries, ...more]));
  });

  it('reads back from its cursor until it joins, and keeps every page', async () => {
    const scene = await scrolledUp();
    const { gateway, all, older, loaded } = scene;
    const more = arrivals(entries, 100);
    gateway.transcript.push(...(more as never[]));
    const before = gateway.historyRequests.length;

    await recover(scene, 120);
    expect(older().reloaded).toBe(false);
    // The pages above are the same rows; what arrived is below them
    expect(all().slice(0, 40).every((row, i) => row === loaded[i])).toBe(true);
    expect(all().length).toBeGreaterThan(loaded.length);
    expect(gateway.historyRequests.slice(before).filter((request) => request.cursor).length).toBeGreaterThan(0);
    expect(gateway.historyRequests.slice(before).filter((request) => request.cursor).length).toBeLessThanOrEqual(MAX_JOIN_PAGES);
    // Everything that is loaded is the rows of one read of it
    const oldest = loaded.map(transcriptRowId).find(Boolean)!.slice(2).replace(/-\d+$/, '');
    const from = entries.findIndex((entry) => entry.__openclaw?.id === oldest);
    expect(shape(all())).toEqual(rowsOf([...entries.slice(from), ...more]));
  });

  it('starts over, and says so, when it does not join after the walk', async () => {
    const scene = await scrolledUp();
    const { gateway, all, older, loaded } = scene;
    gateway.transcript.push(...(arrivals(entries, 600) as never[]));

    await recover(scene, 120);
    expect(older().reloaded).toBe(true);
    // What arrived, and the pages read back through it; nothing of the pages that were loaded
    expect(all().every((row) => row.rawText.includes('arrived'))).toBe(true);
    expect(all().length).toBeGreaterThan(loaded.length / 2);
    expect(gateway.historyRequests.filter((request) => request.cursor).length).toBeGreaterThanOrEqual(MAX_JOIN_PAGES);
    // The cursor of the last page walked back is the way on
    expect(scene.hook.result.current.hasMore).toBe(true);
    expect(older().start).toBe(false);
  });

  it('stops saying pages were dropped once the reader has seen it', async () => {
    const scene = await scrolledUp();
    const { gateway, hook, older } = scene;
    gateway.transcript.push(...(arrivals(entries, 600) as never[]));
    await recover(scene, 120);
    expect(older().reloaded).toBe(true);

    act(() => { hook.result.current.dismissReloaded(); });
    expect(older().reloaded).toBe(false);
  });

  it('goes on saying pages were dropped when an older page lands: the reader\'s own scroll ends it', async () => {
    const scene = await scrolledUp();
    const { gateway, hook, older } = scene;
    gateway.transcript.push(...(arrivals(entries, 600) as never[]));
    await recover(scene, 120);
    expect(older().reloaded).toBe(true);

    const pagesBefore = gateway.historyRequests.length;
    for (let i = 0; i < 40 && gateway.historyRequests.length === pagesBefore; i++) { act(() => { hook.result.current.loadMore(); }); await pump(gateway); }
    expect(gateway.historyRequests.length).toBeGreaterThan(pagesBefore);
    expect(older().reloaded).toBe(true);
  });

  it('applies the read as it stands when a page read back for it fails', async () => {
    const scene = await scrolledUp();
    const { gateway, hook, all, older } = scene;
    gateway.transcript.push(...(arrivals(entries, 100) as never[]));
    gateway.failNextPages = 1;

    let read: Awaited<ReturnType<typeof hook.result.current.readTail>> | null = null;
    await act(async () => {
      const pending = hook.result.current.readTail(ROOM, 120);
      await pump(gateway);
      read = await pending;
    });
    // The read that succeeded is not thrown away with the page that did not
    expect(read).not.toBeNull();
    expect(read!.raw.at(-1)?.__openclaw?.id).toBe('arrived-99');
    await act(async () => { hook.result.current.stageRead(ROOM, read!).apply({ merge: true }); });
    // It joined nothing, so the rules for that apply: what arrived is shown, the pages are given up
    expect(all().every((row) => row.rawText.includes('arrived'))).toBe(true);
    expect(older().reloaded).toBe(true);
  });

  it('does not read the pages of a walk again when the read it was for was thrown away', async () => {
    const scene = await scrolledUp();
    const { gateway, hook } = scene;
    gateway.transcript.push(...(arrivals(entries, 100) as never[]));
    const cursorReads = () => gateway.historyRequests.filter((request) => request.cursor).length;
    const before = cursorReads();

    // A run frame came while the read was out: it never reaches the screen
    await act(async () => {
      const pending = hook.result.current.readTail(ROOM, 120);
      await pump(gateway);
      await pending;
    });
    const walked = cursorReads() - before;
    expect(walked).toBeGreaterThan(0);

    // The next read of the room finds those pages where it left them
    let read: Awaited<ReturnType<typeof hook.result.current.readTail>> | null = null;
    await act(async () => {
      const pending = hook.result.current.readTail(ROOM, 120);
      await pump(gateway);
      read = await pending;
    });
    expect(cursorReads() - before).toBe(walked);
    await act(async () => { hook.result.current.stageRead(ROOM, read!).apply({ merge: true }); });
    expect(scene.older().reloaded).toBe(false);
  });

  it('goes on from the pages of a walk that did not join, not from its start again', async () => {
    const scene = await scrolledUp();
    const { gateway, hook } = scene;
    gateway.transcript.push(...(arrivals(entries, 3_000) as never[]));
    const start = gateway.historyRequests.length;

    for (let i = 0; i < 3; i++) {
      await act(async () => {
        const pending = hook.result.current.readTail(ROOM, 120);
        await pump(gateway);
        await pending;
      });
    }
    const cursors = gateway.historyRequests.slice(start).filter((request) => request.cursor).map((request) => request.cursor);
    expect(cursors).toHaveLength(MAX_JOIN_PAGES * 3);
    expect(new Set(cursors).size).toBe(cursors.length);
  });

  it('forgets the pages of a walk when the room changes', async () => {
    const scene = await scrolledUp();
    const { gateway, hook } = scene;
    gateway.transcript.push(...(arrivals(entries, 100) as never[]));
    const cursorReads = () => gateway.historyRequests.filter((request) => request.cursor).length;
    await act(async () => { const pending = hook.result.current.readTail(ROOM, 120); await pump(gateway); await pending; });
    const walked = cursorReads();

    act(() => { hook.result.current.discardHistory(); });
    await act(async () => { const pending = hook.result.current.readTail(ROOM, 120); await pump(gateway); await pending; });
    // Nothing is held for the room any more: nothing to walk back to
    expect(cursorReads()).toBe(walked);
  });

  it('does not walk when the gateway says the conversation changed', async () => {
    const scene = await scrolledUp();
    const { gateway, older } = scene;
    gateway.transcript.push(...(arrivals(entries, 100) as never[]));
    gateway.rotateSession();
    const before = gateway.historyRequests.length;

    await recover(scene, 120);
    expect(older().reloaded).toBe(true);
    expect(gateway.historyRequests.slice(before).filter((request) => request.cursor)).toHaveLength(0);
  });

  it('is left alone when it joins: no page is read back for it', async () => {
    const scene = await scrolledUp();
    const { gateway } = scene;
    gateway.transcript.push(...(arrivals(entries, 3) as never[]));
    const before = gateway.historyRequests.length;
    await recover(scene, 100);
    expect(gateway.historyRequests.slice(before).filter((request) => request.cursor)).toHaveLength(0);
  });
});

describe('reads that land out of order', () => {
  const entries = embeddedTranscript();

  it('does not let a read that went out before another was put on screen replace what that one showed', async () => {
    const gateway = pagedGateway(entries, 10_000_000);
    const { hook, open, all } = setup(gateway);
    await open();
    const since = hook.result.current.readsApplied();

    // A read goes out; meanwhile another read, of a revised entry, is put on screen
    const old = await act(async () => {
      const pending = hook.result.current.readTail(ROOM, 100);
      await pump(gateway);
      return pending;
    });
    const revised = structuredClone(old) as typeof old;
    revised.raw = revised.raw.map((entry, i, list) => (i === list.length - 1
      ? { ...entry, content: [{ type: 'text', text: 'The diff touches a.ts and b.ts.' }] }
      : entry));
    await act(async () => { hook.result.current.stageRead(ROOM, revised).apply({ merge: true }); });
    expect(all().at(-1)?.rawText).toBe('The diff touches a.ts and b.ts.');
    expect(hook.result.current.readsApplied()).toBeGreaterThan(since);

    // The read that went out first lands now: it is older than what is on screen
    await act(async () => { hook.result.current.stageRead(ROOM, old).apply({ after: since }); });
    expect(all().at(-1)?.rawText).toBe('The diff touches a.ts and b.ts.');
    // Without the gate it would take the older copy
    await act(async () => { hook.result.current.stageRead(ROOM, old).apply(); });
    expect(all().at(-1)?.rawText).toBe('The diff touches a.ts only.');
  });

  it('does not clear the room for an empty read when nothing is held for it', async () => {
    const gateway = pagedGateway(entries, 10_000_000);
    const { hook, open, all } = setup(gateway);
    await open();
    const rows = all();
    // Nothing held for the room (a room shown from its kept screen, say)
    act(() => { hook.result.current.discardHistory(); });
    await act(async () => {
      hook.result.current.stageRead(ROOM, { raw: [], complete: true, olderCursor: null, sessionId: 'session-1', windowReset: false, run: { active: null, run: null }, heartbeatAt: null }).apply({ merge: true });
    });
    expect(all()).toEqual(rows);
  });

  it('drops a history load that was out when the conversation was reset', async () => {
    const answers: Array<(value: object) => void> = [];
    const rpc = vi.fn(() => new Promise((resolve) => { answers.push(resolve as (value: object) => void); }));
    const currentSessionRef = { current: ROOM };
    const hook = renderHook(() => useChatMessages({ rpc, currentSessionRef }));
    act(() => { hook.result.current.resetMessageState(ROOM); });
    let load!: Promise<void>;
    act(() => { load = hook.result.current.loadHistory(ROOM); });

    // The conversation is reset while the read is out
    act(() => { hook.result.current.discardHistory(); hook.result.current.setAllMessages([]); hook.result.current.applyMessageWindow([], true); });
    await act(async () => { answers[0]({ messages: structuredClone(entries.slice(0, 6)), hasMore: false, sessionId: 'session-1' }); await load; });
    expect(hook.result.current.getAllMessages()).toEqual([]);
  });
});

describe('a conversation reset somewhere else', () => {
  it('clears the room when the gateway answers an empty read from another conversation', async () => {
    const entries = embeddedTranscript();
    const answers: object[] = [
      { messages: entries.slice(0, 6), hasMore: false, sessionId: 'session-1' },
      { messages: [], hasMore: false, sessionId: 'session-2' },
    ];
    const rpc = vi.fn(async () => answers.shift() ?? { messages: [], sessionId: 'session-2' });
    const currentSessionRef = { current: ROOM };
    const hook = renderHook(() => useChatMessages({ rpc, currentSessionRef }));
    act(() => { hook.result.current.resetMessageState(ROOM); });
    await act(async () => { await hook.result.current.loadHistory(ROOM); });
    expect(hook.result.current.getAllMessages().length).toBeGreaterThan(0);

    await act(async () => { await hook.result.current.loadHistory(ROOM); });
    expect(hook.result.current.getAllMessages()).toEqual([]);
    expect(hook.result.current.hasMore).toBe(false);
  });

  it('keeps the room when an empty read does not say it is another conversation', async () => {
    const entries = embeddedTranscript();
    const answers: object[] = [
      { messages: entries.slice(0, 6), hasMore: false, sessionId: 'session-1' },
      { messages: [], hasMore: false },
    ];
    const rpc = vi.fn(async () => answers.shift() ?? { messages: [] });
    const currentSessionRef = { current: ROOM };
    const hook = renderHook(() => useChatMessages({ rpc, currentSessionRef }));
    act(() => { hook.result.current.resetMessageState(ROOM); });
    await act(async () => { await hook.result.current.loadHistory(ROOM); });
    const rows = hook.result.current.getAllMessages().length;
    await act(async () => { await hook.result.current.loadHistory(ROOM); });
    expect(hook.result.current.getAllMessages()).toHaveLength(rows);
  });
});

describe('a read that adds nothing but comes with a display filter', () => {
  it('still applies the filter, so a reply the live bubble shows does not show twice', async () => {
    const entries = embeddedTranscript();
    const gateway = pagedGateway(entries, 10_000_000);
    const { hook, open, all } = setup(gateway);
    await open();
    const reply = all().find((row) => row.rawText === 'The diff touches a.ts only.')!;
    expect(reply).toBeDefined();

    await act(async () => {
      const pending = hook.result.current.readTail(ROOM, 100);
      await pump(gateway);
      const read = await pending;
      // Nothing new in the read: the transcript held is the same
      const staged = hook.result.current.stageRead(ROOM, read);
      staged.apply({ merge: true, without: (row) => row.msgId === reply.msgId });
    });
    expect(all().some((row) => row.msgId === reply.msgId)).toBe(false);

    // The next read of the same entries comes without the filter (the run is over): the reply shows again
    await act(async () => {
      const pending = hook.result.current.readTail(ROOM, 100);
      await pump(gateway);
      hook.result.current.stageRead(ROOM, await pending).apply({ merge: true });
    });
    expect(all().some((row) => row.msgId === reply.msgId)).toBe(true);
  });
});

describe('a live final and the transcript', () => {
  it('is removed by a read that says nothing new once the transcript holds the reply that ended its run', async () => {
    const entries = embeddedTranscript();
    const gateway = pagedGateway(entries, 10_000_000);
    const { hook, open, all } = setup(gateway);
    await open();
    const rows = all().length;
    // A final that came while the room was away and was shown beside the recorded reply (another run id, reworded)
    const live = [...all(), ...markLiveFinal([{
      msgId: 'live-final',
      role: 'assistant',
      html: 'x',
      rawText: 'The diff touches a.ts only. Done.',
      timestamp: new Date(Number(entries.at(-1)!.timestamp) + 90_000),
    }], 'r4')];
    expect(live.at(-1)?.liveFinal).toEqual({ runId: 'r4' });
    act(() => { hook.result.current.applyMessageWindow(live, false); });
    expect(all()).toHaveLength(rows + 1);

    // A read that adds nothing: the copy is the transcript's now
    await act(async () => {
      const pending = readChatHistory({ rpc: gateway.rpc, sessionKey: ROOM, limit: 100 });
      await pump(gateway);
      hook.result.current.stageRead(ROOM, await pending).apply({ merge: true });
    });
    expect(all()).toHaveLength(rows);
    expect(all().filter((row) => row.rawText.startsWith('The diff touches a.ts only'))).toHaveLength(1);
  });

  it('stays while the transcript does not hold that run\'s reply yet', async () => {
    const entries = embeddedTranscript().slice(0, -1);
    const gateway = pagedGateway(entries, 10_000_000);
    const { hook, open, all } = setup(gateway);
    await open();
    const live = mergeFinalMessages(all(), markLiveFinal([{
      msgId: 'live-final',
      role: 'assistant',
      html: 'x',
      rawText: 'The diff touches a.ts only.',
      timestamp: new Date(Number(entries.at(-1)!.timestamp) + 5_000),
    }], 'r4'), 'r4');
    act(() => { hook.result.current.applyMessageWindow(live, false); });
    await act(async () => {
      const pending = readChatHistory({ rpc: gateway.rpc, sessionKey: ROOM, limit: 100 });
      await pump(gateway);
      hook.result.current.stageRead(ROOM, await pending).apply({ merge: true });
    });
    expect(all().at(-1)?.msgId).toBe('live-final');
  });
});

describe('rows that arrive while older rows are shown', () => {
  const entries = longTranscript(5);
  const rowAt = (n: number): ChatMsg => ({ msgId: `live-${n}`, role: 'assistant', html: `${n}`, rawText: `arrived ${n}`, timestamp: new Date(Date.UTC(2028, 0, 1) + n * 1000) });

  it('keeps the top of the window where it is, so the reader\'s row does not slip out', async () => {
    const gateway = pagedGateway(entries, 200_000);
    const { hook, open, all } = setup(gateway);
    await open();
    for (let i = 0; i < 4; i++) { act(() => { hook.result.current.loadMore(); }); await pump(gateway); }
    const shown = hook.result.current.messages.length;
    expect(shown).toBeGreaterThan(130);
    const top = hook.result.current.messages[0].msgId;

    act(() => { hook.result.current.applyMessageWindow([...all(), ...Array.from({ length: 12 }, (_, i) => rowAt(i))], false); });
    expect(hook.result.current.messages[0].msgId).toBe(top);
    expect(hook.result.current.messages).toHaveLength(shown + 12);
  });

  it('slides the window as before while only the default number of rows is shown', async () => {
    const gateway = pagedGateway(entries, 200_000);
    const { hook, open, all } = setup(gateway);
    await open();
    expect(hook.result.current.messages).toHaveLength(50);
    const top = hook.result.current.messages[0].msgId;
    act(() => { hook.result.current.applyMessageWindow([...all(), ...Array.from({ length: 12 }, (_, i) => rowAt(i))], false); });
    expect(hook.result.current.messages).toHaveLength(50);
    expect(hook.result.current.messages[0].msgId).not.toBe(top);
  });

  it('keeps the top of a room that is opened again after rows arrived while it was away', async () => {
    const a = pagedGateway(entries, 200_000);
    const b = pagedGateway(mixedTranscript(), 10_000_000);
    const rpc = (method: string, params: Record<string, unknown> = {}) => (params.sessionKey === 'room-b' ? b.rpc(method, params) : a.rpc(method, params));
    const currentSessionRef = { current: 'room-a' };
    const hook = renderHook(() => useChatMessages({ rpc, currentSessionRef }));
    const open = async (room: string) => {
      act(() => { currentSessionRef.current = room; hook.result.current.resetMessageState(room); });
      act(() => { void hook.result.current.loadHistory(room); });
      await pump(a);
      await pump(b);
    };
    await open('room-a');
    for (let i = 0; i < 4; i++) { act(() => { hook.result.current.loadMore(); }); await pump(a); }
    const top = hook.result.current.messages[0].msgId;
    const shown = hook.result.current.messages.length;

    await open('room-b');
    a.transcript.push(...(arrivals(entries, 12) as never[]));
    await open('room-a');
    expect(hook.result.current.messages[0].msgId).toBe(top);
    expect(hook.result.current.messages.length).toBeGreaterThanOrEqual(shown + 12);
  });
});

describe('the window when rows below its top are taken away', () => {
  const row = (n: number): ChatMsg => ({ msgId: `h-r${String(n).padStart(3, '0')}-0`, role: 'assistant', html: `${n}`, rawText: `row ${n}`, timestamp: new Date(Date.UTC(2028, 0, 1) + n * 1000) });
  const rows = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => row(from + i));

  it('counts what is shown, so the rows above it can still be revealed', () => {
    const rpc = vi.fn(async () => ({ messages: [] }));
    const hook = renderHook(() => useChatMessages({ rpc, currentSessionRef: { current: ROOM } }));
    // 200 rows read, 130 of them shown: the window's top is row 70
    act(() => { hook.result.current.applyMessageWindow(rows(0, 200), true); });
    for (let i = 0; i < 3; i++) act(() => { hook.result.current.loadMore(); });
    act(() => { hook.result.current.applyMessageWindow(rows(0, 200), false); });
    expect(hook.result.current.messages).toHaveLength(140);
    expect(hook.result.current.messages[0].msgId).toBe(row(60).msgId);

    // Re-processing took 20 rows away below the top: the window shows what is left of it
    const reprocessed = [...rows(0, 150), ...rows(170, 200)];
    act(() => { hook.result.current.applyMessageWindow(reprocessed, false); });
    expect(hook.result.current.messages[0].msgId).toBe(row(60).msgId);
    expect(hook.result.current.messages).toHaveLength(120);
    // Sixty rows are hidden above it, and more than one load shows them
    expect(hook.result.current.hasMore).toBe(true);
    act(() => { hook.result.current.loadMore(); });
    expect(hook.result.current.messages).toHaveLength(150);
    act(() => { hook.result.current.loadMore(); });
    expect(hook.result.current.messages).toHaveLength(150 + 30);
    expect(hook.result.current.messages[0].msgId).toBe(row(0).msgId);
  });
});

describe('a room left with older pages loaded', () => {
  it('opens showing as many rows as it showed when it was left', async () => {
    const entries = longTranscript(5);
    const a = pagedGateway(entries, 200_000);
    const b = pagedGateway(mixedTranscript(), 10_000_000);
    const rpc = (method: string, params: Record<string, unknown> = {}) => (params.sessionKey === 'room-b' ? b.rpc(method, params) : a.rpc(method, params));
    const currentSessionRef = { current: 'room-a' };
    const hook = renderHook(() => useChatMessages({ rpc, currentSessionRef }));
    const open = async (room: string) => {
      act(() => { currentSessionRef.current = room; hook.result.current.resetMessageState(room); });
      act(() => { void hook.result.current.loadHistory(room); });
      await pump(a);
      await pump(b);
    };
    await open('room-a');
    for (let i = 0; i < 5; i++) { act(() => { hook.result.current.loadMore(); }); await pump(a); }
    const shown = hook.result.current.messages.length;
    expect(shown).toBeGreaterThan(150);

    await open('room-b');
    act(() => { currentSessionRef.current = 'room-a'; hook.result.current.resetMessageState('room-a'); });
    expect(hook.result.current.messages).toHaveLength(shown);
    act(() => { void hook.result.current.loadHistory('room-a'); });
    await pump(a);
    expect(hook.result.current.messages).toHaveLength(shown);
  });

  it('keeps them when the pointer is on its row long after it was left, and when it opens', async () => {
    const entries = longTranscript(5);
    const a = pagedGateway(entries);
    const b = pagedGateway(mixedTranscript(), 10_000_000);
    const rpc = (method: string, params: Record<string, unknown> = {}) => (params.sessionKey === 'room-b' ? b.rpc(method, params) : a.rpc(method, params));
    const currentSessionRef = { current: 'room-a' };
    const hook = renderHook(() => useChatMessages({ rpc, currentSessionRef }));
    const open = async (room: string) => {
      act(() => { currentSessionRef.current = room; hook.result.current.resetMessageState(room); });
      act(() => { void hook.result.current.loadHistory(room); });
      await pump(a);
      await pump(b);
    };
    await open('room-a');
    for (let i = 0; i < 4; i++) { act(() => { hook.result.current.loadMore(); }); await pump(a); }
    const loaded = hook.result.current.getAllMessages().length;
    await open('room-b');

    // Well past the time a room just left is left alone, the pointer comes to its row
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 10 * 60_000);
    const requests = a.historyRequests.length;
    act(() => { hook.result.current.prefetchHistory('room-a'); });
    await pump(a);
    expect(a.historyRequests).toHaveLength(requests);
    clock.mockRestore();

    act(() => { currentSessionRef.current = 'room-a'; hook.result.current.resetMessageState('room-a'); });
    expect(hook.result.current.getAllMessages()).toHaveLength(loaded);
    act(() => { void hook.result.current.loadHistory('room-a'); });
    await pump(a);
    expect(hook.result.current.getAllMessages().length).toBeGreaterThanOrEqual(loaded);
    for (let i = 0; i < 20 && hook.result.current.hasMore; i++) { act(() => { hook.result.current.loadMore(); }); await pump(a); }
    expect(shape(hook.result.current.getAllMessages())).toEqual(rowsOf(entries));
  });
});

/** How many of the newest entries produced the rows held: those whose rows are shown. */
function historyRowsEntries(rows: ChatMsg[], entries: ChatMessage[]): number {
  const oldest = rows.map(transcriptRowId).find(Boolean)!;
  const id = oldest.slice(2).replace(/-\d+$/, '');
  const at = entries.findIndex((entry) => entry.__openclaw?.id === id);
  return entries.length - at;
}

describe('for a search', () => {
  const entries = longTranscript(5);

  it('gives the rows held above the window, and widens the window down to one of them, reading nothing', async () => {
    const gateway = pagedGateway(entries, 200_000);
    const { hook, open, all } = setup(gateway);
    await open();
    const { messages, rowsAbove } = hook.result.current;
    expect(rowsAbove.length).toBeGreaterThan(0);
    expect([...rowsAbove, ...messages]).toEqual(all());

    const requests = gateway.historyRequests.length;
    const index = rowsAbove.length - 40;
    act(() => { hook.result.current.showFrom(index); });

    expect(hook.result.current.messages[0]).toBe(all()[index]);
    expect(hook.result.current.rowsAbove).toEqual(all().slice(0, index));
    expect(hook.result.current.older.hidden).toBe(index > 0);
    expect(gateway.historyRequests).toHaveLength(requests);
  });

  it('reads the next older page into the rows above, keeping the window, and says when there is none', async () => {
    const gateway = pagedGateway(entries, 50_000);
    const { hook, open, all, older } = setup(gateway);
    await open();
    const shown = hook.result.current.messages;
    const held = all().length;
    expect(held).toBeGreaterThan(shown.length);

    expect(older().canRead).toBe(true);
    let asked = false;
    act(() => { asked = hook.result.current.readOlder(); });
    expect(asked).toBe(true);
    expect(older().state).toBe('loading');
    await pump(gateway);

    expect(all().length).toBeGreaterThan(held);
    expect(hook.result.current.messages).toEqual(shown);
    expect(hook.result.current.rowsAbove).toHaveLength(all().length - shown.length);

    // Read to the start: there is no older page to give
    for (;;) {
      let more = false;
      act(() => { more = hook.result.current.readOlder(); });
      if (!more) break;
      await pump(gateway);
    }
    expect(older().start).toBe(true);
  });
});
