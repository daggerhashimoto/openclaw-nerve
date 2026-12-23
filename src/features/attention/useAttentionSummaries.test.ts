import { createElement } from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GatewayEvent, Session } from '@/types';
import type { KanbanTask } from '@/features/kanban/types';
import { AttentionView } from './AttentionView';
import { resetBoardFleet } from './boardFleet';
import { SUMMARIES_URL, SUMMARY_CLIENT_BATCH_SIZE, SUMMARY_REASK_MS, useAttentionSummaries } from './useAttentionSummaries';

const gatewaySubscribers = new Set<(event: GatewayEvent) => void>();
const rpcMock = vi.fn(async (method: string) => {
  if (method === 'exec.approval.list') return { approvals: [] };
  if (method === 'question.list') return { questions: [] };
  return {};
});

let gatewayState: {
  connectionState: 'disconnected' | 'connecting' | 'connected' | 'reconnecting';
  rpc: typeof rpcMock;
  subscribe: (fn: (event: GatewayEvent) => void) => () => void;
} = {
  connectionState: 'connected',
  rpc: rpcMock,
  subscribe: (fn) => {
    gatewaySubscribers.add(fn);
    return () => { gatewaySubscribers.delete(fn); };
  },
};

let sessionState: {
  sessions: Session[];
  sessionsLoading: boolean;
  agentStatus: Record<string, unknown>;
  busyState: Record<string, boolean>;
  streamedTokens: Record<string, number>;
} = {
  sessions: [],
  sessionsLoading: false,
  agentStatus: {},
  busyState: {},
  streamedTokens: {},
};

vi.mock('@/contexts/GatewayContext', () => ({
  useGateway: () => gatewayState,
}));

vi.mock('@/contexts/SessionContext', () => ({
  useSessionContext: () => sessionState,
}));

// The microphone has tests of its own (desk/Dictation.test.tsx).
vi.mock('./desk/Dictation', () => ({ Dictation: () => null }));
vi.mock('@/features/questions/QuestionsContext', () => ({
  useQuestionsContext: () => null,
}));

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();

function respond(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function bodies(): Array<{ sessionKeys: string[] }> {
  return fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
}

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('useAttentionSummaries', () => {
  it('asks once for every key, polls while any is pending and stops when none are', async () => {
    fetchMock
      .mockResolvedValueOnce(respond(200, { summaries: { a: { status: 'pending' }, b: { status: 'ready', text: 'B done.' } } }))
      .mockResolvedValueOnce(respond(200, { summaries: { a: { status: 'pending' }, b: { status: 'ready', text: 'B done.' } } }))
      .mockResolvedValueOnce(respond(200, { summaries: { a: { status: 'ready', text: 'A done.' }, b: { status: 'ready', text: 'B done.' } } }));

    const { result } = renderHook(() => useAttentionSummaries({ active: true, sessionKeys: ['a', 'b', 'a'], signal: '1' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(SUMMARIES_URL);
    expect(fetchMock.mock.calls[0][1]?.method).toBe('POST');
    expect(bodies()[0]).toEqual({ sessionKeys: ['a', 'b'] });
    expect(result.current.a).toEqual({ status: 'pending' });
    expect(result.current.b).toEqual({ status: 'ready', text: 'B done.' });

    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(result.current.a).toEqual({ status: 'ready', text: 'A done.' });

    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('asks again when the signal changes', async () => {
    fetchMock.mockImplementation(async () => respond(200, { summaries: { a: { status: 'ready', text: 'A.' } } }));
    const { rerender } = renderHook(
      ({ signal }) => useAttentionSummaries({ active: true, sessionKeys: ['a'], signal }),
      { initialProps: { signal: '1' } },
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    rerender({ signal: '1' });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    rerender({ signal: '2' });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('a request superseded in flight is aborted, and the one that replaced it settles every key', async () => {
    const aborted: boolean[] = [];
    fetchMock.mockImplementationOnce((_url, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        aborted.push(true);
        reject(new DOMException('The operation was aborted.', 'AbortError'));
      });
    }));
    fetchMock.mockResolvedValue(respond(200, { summaries: { a: { status: 'ready', text: 'A.', lastSpeaker: 'agent', judged: true } } }));
    const { result, rerender } = renderHook(
      ({ signal }) => useAttentionSummaries({ active: true, sessionKeys: ['a'], signal }),
      { initialProps: { signal: '1' } },
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    rerender({ signal: '2' });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(aborted).toEqual([true]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.current.a).toMatchObject({ status: 'ready', judged: true });
  });

  it('a request superseded while it waits to poll again starts over and settles', async () => {
    fetchMock
      .mockResolvedValueOnce(respond(200, { summaries: { a: { status: 'pending', text: 'Old.', lastSpeaker: 'agent' } } }))
      .mockResolvedValue(respond(200, { summaries: { a: { status: 'ready', text: 'New.', lastSpeaker: 'agent', judged: true } } }));
    const { result, rerender } = renderHook(
      ({ signal }) => useAttentionSummaries({ active: true, sessionKeys: ['a'], signal }),
      { initialProps: { signal: '1' } },
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.a).toMatchObject({ status: 'pending' });
    rerender({ signal: '2' });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.a).toMatchObject({ status: 'ready', text: 'New.', judged: true });
    // The old poll was cancelled with its request: nothing more is asked.
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  describe('while the page is hidden', () => {
    function setPageVisibility(state: 'hidden' | 'visible') {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
      document.dispatchEvent(new Event('visibilitychange'));
    }
    afterEach(() => {
      Reflect.deleteProperty(document, 'visibilityState');
    });

    it('asks nothing, and asks once the page shows again', async () => {
      fetchMock.mockResolvedValue(respond(200, { summaries: { a: { status: 'ready', text: 'A.', judged: true } } }));
      setPageVisibility('hidden');
      const { result } = renderHook(() => useAttentionSummaries({ active: true, sessionKeys: ['a'], signal: '1' }));
      await act(async () => { await vi.advanceTimersByTimeAsync(10 * SUMMARY_REASK_MS); });
      expect(fetchMock).not.toHaveBeenCalled();

      await act(async () => { setPageVisibility('visible'); await vi.advanceTimersByTimeAsync(0); });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(result.current.a).toMatchObject({ status: 'ready', text: 'A.' });
    });

    it('a poll that falls due meanwhile waits for the page, and polling goes on as before after it', async () => {
      fetchMock.mockImplementation(async () => respond(200, { summaries: { a: { status: 'pending', text: 'Old.' } } }));
      renderHook(() => useAttentionSummaries({ active: true, sessionKeys: ['a'], signal: '1' }));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      setPageVisibility('hidden');
      await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000); });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await act(async () => { setPageVisibility('visible'); await vi.advanceTimersByTimeAsync(0); });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      expect(fetchMock).toHaveBeenCalledTimes(3);
      // Shown again with nothing due: no extra ask.
      await act(async () => { setPageVisibility('hidden'); setPageVisibility('visible'); await vi.advanceTimersByTimeAsync(0); });
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });
  });

  it('requests nothing while inactive or with no keys', async () => {
    renderHook(() => useAttentionSummaries({ active: false, sessionKeys: ['a'], signal: '1' }));
    renderHook(() => useAttentionSummaries({ active: true, sessionKeys: [], signal: '1' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('marks every key not read when the endpoint fails, with no retry before the long wait', async () => {
    fetchMock.mockResolvedValue(respond(404, { error: 'Not found' }));
    const { result } = renderHook(() => useAttentionSummaries({ active: true, sessionKeys: ['a'], signal: '1' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // The board holds its all-clear and says the chats could not be read.
    expect(result.current).toEqual({ a: { status: 'error' } });
  });

  it('marks a key still pending when its polls run out as not read, keeping its text', async () => {
    fetchMock.mockImplementation(async () => respond(200, { summaries: { a: { status: 'pending', text: 'Old.' } } }));
    const { result } = renderHook(() => useAttentionSummaries({ active: true, sessionKeys: ['a'], signal: '1' }));
    // The twentieth poll gives up at 509 s.
    await act(async () => { await vi.advanceTimersByTimeAsync(510_000); });
    expect(result.current.a).toEqual({ status: 'error', text: 'Old.' });
  });

  it('asks again after a while for a key left unread, so a failed run on a quiet board heals', async () => {
    // The server holds a failed run back for five minutes and answers ready without a judgment
    // meanwhile; nothing on the board moves, so only the hook can ask again.
    fetchMock
      .mockResolvedValueOnce(respond(200, { summaries: { a: { status: 'ready', text: 'A.', lastSpeaker: 'agent', lastAt: 5 } } }))
      .mockResolvedValue(respond(200, { summaries: { a: { status: 'ready', text: 'A.', lastSpeaker: 'agent', lastAt: 5, judged: true, ask: 'Ship it?' } } }));
    const { result } = renderHook(() => useAttentionSummaries({ active: true, sessionKeys: ['a'], signal: '1' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.current.a).not.toHaveProperty('judged');

    await act(async () => { await vi.advanceTimersByTimeAsync(SUMMARY_REASK_MS - 1_000); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.current.a).toMatchObject({ status: 'ready', judged: true, ask: 'Ship it?' });

    // Judged: nothing is left to ask for.
    await act(async () => { await vi.advanceTimersByTimeAsync(3 * SUMMARY_REASK_MS); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('asks again after a while when the request itself failed', async () => {
    fetchMock
      .mockResolvedValueOnce(respond(503, {}))
      .mockResolvedValue(respond(200, { summaries: { a: { status: 'ready', text: 'A.', lastSpeaker: 'agent', judged: true } } }));
    const { result } = renderHook(() => useAttentionSummaries({ active: true, sessionKeys: ['a'], signal: '1' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.a).toEqual({ status: 'error' });
    await act(async () => { await vi.advanceTimersByTimeAsync(SUMMARY_REASK_MS); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.current.a).toMatchObject({ status: 'ready', judged: true });
  });

  it('asks again after a while when its polls ran out, and stops once the board is told', async () => {
    fetchMock.mockImplementation(async () => respond(200, { summaries: { a: { status: 'pending', text: 'Old.' } } }));
    renderHook(() => useAttentionSummaries({ active: true, sessionKeys: ['a'], signal: '1' }));
    // The twentieth poll gives up at 509 s; the next ask follows five minutes later.
    await act(async () => { await vi.advanceTimersByTimeAsync(510_000); });
    const calls = fetchMock.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(SUMMARY_REASK_MS - 2_000); });
    expect(fetchMock.mock.calls.length).toBe(calls);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(fetchMock.mock.calls.length).toBe(calls + 1);
  });

  it('stops asking again when the board closes or the keys change', async () => {
    fetchMock.mockImplementation(async () => respond(200, { summaries: { a: { status: 'error' } } }));
    const { rerender } = renderHook(
      ({ active }) => useAttentionSummaries({ active, sessionKeys: ['a'], signal: '1' }),
      { initialProps: { active: true } },
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    rerender({ active: false });
    await act(async () => { await vi.advanceTimersByTimeAsync(2 * SUMMARY_REASK_MS); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('ignores malformed entries, and a key the final answer leaves out ends as not read', async () => {
    fetchMock.mockResolvedValue(respond(200, { summaries: { a: { status: 'weird' }, b: 'nope', c: { status: 'ready', text: 'C.' } } }));
    const { result } = renderHook(() => useAttentionSummaries({ active: true, sessionKeys: ['a', 'b', 'c'], signal: '1' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current).toEqual({ a: { status: 'error' }, b: { status: 'error' }, c: { status: 'ready', text: 'C.' } });
  });

  it('a failed refresh drops an earlier all-clear judgment so a newer agent question cannot be hidden', async () => {
    fetchMock.mockResolvedValueOnce(respond(200, { summaries: {
      a: { status: 'ready', text: 'A.', lastSpeaker: 'operator', lastAt: 5, judged: true, updatedAt: 9 },
    } }));
    const { result, rerender } = renderHook(({ signal }) => useAttentionSummaries({ active: true, sessionKeys: ['a'], signal }), { initialProps: { signal: '1' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.a).toMatchObject({ status: 'ready', judged: true });
    fetchMock.mockResolvedValueOnce(respond(503, {}));
    rerender({ signal: '2' });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current).toEqual({ a: { status: 'error', text: 'A.', updatedAt: 9 } });
  });

  it('a refresh that leaves a key out or sends it malformed preserves confirmed asks while dropping earlier all-clear judgments', async () => {
    fetchMock.mockResolvedValueOnce(respond(200, { summaries: {
      a: { status: 'ready', text: 'A.', lastSpeaker: 'agent', lastAt: 5, judged: true, ask: 'Ship it?', updatedAt: 9 },
      b: { status: 'ready', text: 'B.', lastSpeaker: 'operator', judged: true, updatedAt: 7 },
      c: { status: 'ready', text: 'C.', judged: true },
    } }));
    const { result, rerender } = renderHook(({ signal }) => useAttentionSummaries({ active: true, sessionKeys: ['a', 'b', 'c'], signal }), { initialProps: { signal: '1' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.a).toMatchObject({ status: 'ready', judged: true });
    // a is left out (confirmed ask preserved), b comes malformed (all-clear dropped), c is answered afresh
    fetchMock.mockResolvedValueOnce(respond(200, { summaries: { b: { status: 'weird' }, c: { status: 'ready', text: 'C again.', judged: true } } }));
    rerender({ signal: '2' });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current).toEqual({
      a: { status: 'error', text: 'A.', lastSpeaker: 'agent', lastAt: 5, judged: true, ask: 'Ship it?', updatedAt: 9 },
      b: { status: 'error', text: 'B.', updatedAt: 7 },
      c: { status: 'ready', text: 'C again.', judged: true },
    });
  });

  it('passes who spoke last and the judged ask through, and drops malformed fields', async () => {
    fetchMock.mockResolvedValue(respond(200, { summaries: {
      a: { status: 'ready', text: 'A.', lastSpeaker: 'agent', lastAt: 5, judged: true, ask: 'Should I merge it?' },
      b: { status: 'ready', text: 'B.', lastSpeaker: 'robot', lastAt: 'soon', judged: 'yes', ask: 3 },
    } }));
    const { result } = renderHook(() => useAttentionSummaries({ active: true, sessionKeys: ['a', 'b'], signal: '1' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current).toEqual({
      a: { status: 'ready', text: 'A.', lastSpeaker: 'agent', lastAt: 5, judged: true, ask: 'Should I merge it?' },
      b: { status: 'ready', text: 'B.' },
    });
  });
});

describe('desk hardening regressions — hook', () => {
  it('[D-20/H1] preserves ask, judged, lastSpeaker and lastAt alongside status error on HTTP 500 or unexpected {}', async () => {
    fetchMock.mockResolvedValueOnce(respond(200, {
      summaries: {
        a: { status: 'ready', text: 'A.', lastSpeaker: 'agent', lastAt: 5, judged: true, ask: 'Ship it?', updatedAt: 9 },
      },
    }));
    const { result, rerender } = renderHook(
      ({ signal }) => useAttentionSummaries({ active: true, sessionKeys: ['a'], signal }),
      { initialProps: { signal: '1' } },
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.a).toMatchObject({ status: 'ready', judged: true, ask: 'Ship it?' });

    fetchMock.mockResolvedValueOnce(respond(500, { error: 'boom' }));
    rerender({ signal: '2' });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.a).toEqual({
      status: 'error',
      text: 'A.',
      updatedAt: 9,
      lastSpeaker: 'agent',
      lastAt: 5,
      judged: true,
      ask: 'Ship it?',
    });

    fetchMock.mockResolvedValueOnce(respond(200, {}));
    rerender({ signal: '3' });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.a).toEqual({
      status: 'error',
      text: 'A.',
      updatedAt: 9,
      lastSpeaker: 'agent',
      lastAt: 5,
      judged: true,
      ask: 'Ship it?',
    });
  });

  it('[D-20/timeout] aborts a hung /api/attention/summaries request and marks keys error while preserving prior fields', async () => {
    fetchMock.mockResolvedValueOnce(respond(200, {
      summaries: {
        a: { status: 'ready', text: 'A.', lastSpeaker: 'agent', lastAt: 5, judged: true, ask: 'Ship it?', updatedAt: 9 },
      },
    }));
    const { result, rerender } = renderHook(
      ({ signal }) => useAttentionSummaries({ active: true, sessionKeys: ['a'], signal }),
      { initialProps: { signal: '1' } },
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    let hungSignal: AbortSignal | undefined;
    fetchMock.mockImplementationOnce((_url, init) => {
      hungSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        });
      });
    });

    rerender({ signal: '2' });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(hungSignal).toBeDefined();
    expect(hungSignal!.aborted).toBe(false);

    await act(async () => { await vi.advanceTimersByTimeAsync(35_000); });
    expect(hungSignal!.aborted).toBe(true);
    expect(result.current.a).toEqual({
      status: 'error',
      text: 'A.',
      updatedAt: 9,
      lastSpeaker: 'agent',
      lastAt: 5,
      judged: true,
      ask: 'Ship it?',
    });
  });

  it('[D-21/PERF-05] skips already-settled keys when keySignals narrows the update and preserves ref on unchanged poll', async () => {
    fetchMock
      .mockResolvedValueOnce(respond(200, {
        summaries: {
          a: { status: 'ready', text: 'A.', lastSpeaker: 'agent', lastAt: 1, judged: true },
          b: { status: 'pending', text: 'Old B.', lastSpeaker: 'agent', lastAt: 2 },
        },
      }))
      .mockResolvedValueOnce(respond(200, {
        summaries: {
          b: { status: 'pending', text: 'Old B.', lastSpeaker: 'agent', lastAt: 2 },
        },
      }))
      .mockResolvedValueOnce(respond(200, {
        summaries: {
          b: { status: 'ready', text: 'B.', lastSpeaker: 'agent', lastAt: 2, judged: true },
        },
      }))
      .mockResolvedValueOnce(respond(200, {
        summaries: {
          c: { status: 'ready', text: 'C.', lastSpeaker: 'operator', lastAt: 3, judged: true },
        },
      }));

    const opts = (sessionKeys: string[], keySignals: Record<string, string>) => ({
      active: true,
      sessionKeys,
      signal: '0|0|' + Object.entries(keySignals).map(([k, v]) => `${k}:${v}`).join('|'),
      forceSignal: '0|0',
      keySignals,
    });

    const { result, rerender } = renderHook(
      ({ sessionKeys, keySignals }) => useAttentionSummaries(opts(sessionKeys, keySignals)),
      { initialProps: { sessionKeys: ['a', 'b'], keySignals: { a: '10', b: '20' } } },
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(bodies()[0]).toEqual({ sessionKeys: ['a', 'b'] });
    const afterFirst = result.current;

    // Poll 1: b is still pending with identical fields -> only b is polled, and state ref stays identical
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(bodies()[1]).toEqual({ sessionKeys: ['b'] });
    expect(result.current).toBe(afterFirst);

    // Poll 2: b settles
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
    expect(result.current.b).toMatchObject({ status: 'ready', text: 'B.', judged: true });

    // Adding a new key c must ONLY fetch c (not re-fetch settled a and b)
    rerender({ sessionKeys: ['a', 'b', 'c'], keySignals: { a: '10', b: '20', c: '30' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(bodies().at(-1)).toEqual({ sessionKeys: ['c'] });
  });

  it('[CR#6] chunks large key lists to SUMMARY_CLIENT_BATCH_SIZE (8) with independent timeouts and partial progress', async () => {
    const keys = Array.from({ length: 18 }, (_, i) => `k${i}`);
    expect(SUMMARY_CLIENT_BATCH_SIZE).toBe(8);

    let callNum = 0;
    fetchMock.mockImplementation((_url, init) => {
      callNum += 1;
      const batch = (JSON.parse(String(init?.body ?? '{}')) as { sessionKeys: string[] }).sessionKeys;
      if (callNum === 2) {
        // Chunk 2 hangs and times out independently; chunks 1 and 3 must still deliver fresh summaries
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        });
      }
      const out = Object.fromEntries(
        batch.map((k) => [k, { status: 'ready', text: `Summary ${k}`, lastSpeaker: 'operator', lastAt: 10, judged: true }]),
      );
      return Promise.resolve(respond(200, { summaries: out }));
    });

    const { result } = renderHook(() => useAttentionSummaries({ active: true, sessionKeys: keys, signal: '1' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    // Chunk 1 already merged partial progress while chunk 2 is still in flight
    expect(result.current.k0).toMatchObject({ status: 'ready', text: 'Summary k0' });
    expect(result.current.k7).toMatchObject({ status: 'ready', text: 'Summary k7' });

    // Advance past chunk 2's 15s timeout so chunk 2 fails and chunk 3 completes
    await act(async () => { await vi.advanceTimersByTimeAsync(16_000); });
    expect(bodies().map((b) => b.sessionKeys.length)).toEqual([8, 8, 2]);
    expect(result.current.k0.status).toBe('ready');
    expect(result.current.k8.status).toBe('error');
    expect(result.current.k15.status).toBe('error');
    expect(result.current.k16).toMatchObject({ status: 'ready', text: 'Summary k16' });
    expect(result.current.k17).toMatchObject({ status: 'ready', text: 'Summary k17' });
  });

  it('[CR#8] preserves confirmed ask and judged across pending and server error responses until a new judgment arrives', async () => {
    fetchMock
      .mockResolvedValueOnce(respond(200, {
        summaries: {
          a: { status: 'ready', text: 'Drafted hotfix.', lastSpeaker: 'agent', lastAt: 100, judged: true, ask: 'Ship it?', updatedAt: 100 },
        },
      }))
      // Refresh returns pending without judged/ask, then next poll fails with HTTP 500
      .mockResolvedValueOnce(respond(200, {
        summaries: {
          a: { status: 'pending', text: 'Drafted hotfix.', lastSpeaker: 'agent', lastAt: 200 },
        },
      }))
      .mockResolvedValueOnce(respond(500, { error: 'boom' }))
      // Server-side error response without judged/ask still retains confirmed ask
      .mockResolvedValueOnce(respond(200, {
        summaries: {
          a: { status: 'error', text: 'Drafted hotfix.', lastSpeaker: 'agent', lastAt: 250 },
        },
      }))
      // New successful judgment replaces the old ask
      .mockResolvedValueOnce(respond(200, {
        summaries: {
          a: { status: 'ready', text: 'Merged hotfix.', lastSpeaker: 'agent', lastAt: 300, judged: true },
        },
      }));

    const { result, rerender } = renderHook(
      ({ signal }) => useAttentionSummaries({ active: true, sessionKeys: ['a'], signal }),
      { initialProps: { signal: '1' } },
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.a).toMatchObject({ status: 'ready', judged: true, ask: 'Ship it?' });

    rerender({ signal: '2' });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.a).toMatchObject({ status: 'pending', judged: true, ask: 'Ship it?' });

    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(result.current.a).toMatchObject({ status: 'error', judged: true, ask: 'Ship it?' });

    rerender({ signal: '3' });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.a).toMatchObject({ status: 'error', judged: true, ask: 'Ship it?' });

    rerender({ signal: '4' });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.a).toEqual({ status: 'ready', text: 'Merged hotfix.', lastSpeaker: 'agent', lastAt: 300, judged: true });
  });
});

describe('desk hardening regressions — AttentionView integration', () => {
  const BASE_NOW = new Date(2026, 11, 7, 15, 0, 5).getTime();
  const MINUTE = 60_000;
  const HOUR = 3_600_000;

  let summaryCalls: Array<{ keys: string[]; signal?: AbortSignal }>;
  let summariesFault: 'ok' | '500' | 'hang';
  let summaryPayloads: Record<string, unknown>;

  async function flushMs(ms = 50) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  function setupViewFetch(tasks: KanbanTask[] = []) {
    summaryCalls = [];
    summariesFault = 'ok';
    summaryPayloads = {
      'agent:linus:main': {
        status: 'ready',
        text: 'Linus finished telemetry and asked about deploying.',
        updatedAt: BASE_NOW - 5 * MINUTE,
        lastSpeaker: 'agent',
        lastAt: BASE_NOW - 6 * MINUTE,
        judged: true,
        ask: 'Should I deploy the checkout fix now?',
      },
    };
    fetchMock.mockImplementation((url: string, init?: RequestInit): Promise<Response> => {
      if (url.startsWith('/api/kanban/tasks')) {
        return Promise.resolve(respond(200, { items: tasks, total: tasks.length, limit: 200, offset: 0, hasMore: false }));
      }
      if (url.startsWith('/api/kanban/proposals')) return Promise.resolve(respond(200, { proposals: [] }));
      if (url === '/api/crons') return Promise.resolve(respond(200, { ok: true, result: { jobs: [] } }));
      if (url.startsWith('/api/attention/later')) return Promise.resolve(respond(200, { later: [] }));
      if (url.startsWith('/api/attention/seen')) return Promise.resolve(respond(200, { seen: [] }));
      if (url.startsWith('/api/attention/day-summary')) {
        return Promise.resolve(respond(200, { summary: { status: 'ready', text: 'Quiet.', updatedAt: BASE_NOW } }));
      }
      if (url.startsWith('/api/attention/summaries')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { sessionKeys?: string[] };
        summaryCalls.push({ keys: body.sessionKeys ?? [], signal: init?.signal ?? undefined });
        if (summariesFault === '500') return Promise.resolve(respond(500, { error: 'Simulated 500' }));
        if (summariesFault === 'hang') {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new DOMException('The operation was aborted.', 'AbortError'));
            });
          });
        }
        const out: Record<string, unknown> = {};
        for (const k of body.sessionKeys ?? []) out[k] = summaryPayloads[k] ?? { status: 'empty' };
        return Promise.resolve(respond(200, { summaries: out }));
      }
      return Promise.resolve(respond(200, {}));
    });
  }

  beforeEach(() => {
    vi.setSystemTime(BASE_NOW);
    localStorage.clear();
    localStorage.setItem('nerve:attention:lastLook', String(BASE_NOW - 5 * MINUTE));
    gatewaySubscribers.clear();
    rpcMock.mockClear();
    gatewayState = {
      connectionState: 'connected',
      rpc: rpcMock,
      subscribe: (fn) => {
        gatewaySubscribers.add(fn);
        return () => { gatewaySubscribers.delete(fn); };
      },
    };
    sessionState = {
      sessions: [
        {
          sessionKey: 'agent:linus:main',
          key: 'agent:linus:main',
          identityName: 'Linus',
          state: 'idle',
          updatedAt: BASE_NOW - 6 * MINUTE,
          lastActivityAt: BASE_NOW - 6 * MINUTE,
        },
      ],
      sessionsLoading: false,
      agentStatus: {},
      busyState: {},
      streamedTokens: {},
    };
  });

  afterEach(() => {
    cleanup();
    resetBoardFleet();
  });

  it('[D-17/F6a] re-fetches chat summaries when session.updatedAt advances within the same 60-second bucket', async () => {
    const bucketBase = Math.floor(BASE_NOW / MINUTE) * MINUTE + 5_000;
    sessionState = {
      ...sessionState,
      sessions: [{ key: 'agent:kim:main', identityName: 'Kim', updatedAt: bucketBase } as Session],
    };
    setupViewFetch();
    summaryPayloads['agent:kim:main'] = { status: 'ready', text: 'Turn 1.', lastSpeaker: 'operator', lastAt: bucketBase, judged: true };

    const { rerender } = render(createElement(AttentionView, { active: true, compact: false, kanbanEnabled: true, onOpen: vi.fn() }));
    await flushMs(50);
    const beforeCount = summaryCalls.length;

    // 20 seconds later in the SAME 60s bucket
    sessionState = {
      ...sessionState,
      sessions: [{ key: 'agent:kim:main', identityName: 'Kim', updatedAt: bucketBase + 20_000 } as Session],
    };
    rerender(createElement(AttentionView, { active: true, compact: false, kanbanEnabled: true, onOpen: vi.fn() }));
    await flushMs(50);

    expect(summaryCalls.length).toBeGreaterThan(beforeCount);
    expect(summaryCalls.at(-1)?.keys).toContain('agent:kim:main');
  });

  it('[D-17/F6b] re-fetches chat summaries when ISO lastActivity or endedAt advances', async () => {
    const t1 = BASE_NOW - 5 * MINUTE;
    const t2 = BASE_NOW - MINUTE;
    sessionState = {
      ...sessionState,
      sessions: [
        {
          key: 'agent:kim:main',
          identityName: 'Kim',
          lastActivity: new Date(t1).toISOString(),
        } as unknown as Session,
      ],
    };
    setupViewFetch();
    summaryPayloads['agent:kim:main'] = { status: 'ready', text: 'Turn 1.', lastSpeaker: 'operator', lastAt: t1, judged: true };

    const { rerender } = render(createElement(AttentionView, { active: true, compact: false, kanbanEnabled: true, onOpen: vi.fn() }));
    await flushMs(50);
    const beforeCount = summaryCalls.length;

    sessionState = {
      ...sessionState,
      sessions: [
        {
          key: 'agent:kim:main',
          identityName: 'Kim',
          lastActivity: new Date(t2).toISOString(),
          endedAt: t2,
        } as unknown as Session,
      ],
    };
    rerender(createElement(AttentionView, { active: true, compact: false, kanbanEnabled: true, onOpen: vi.fn() }));
    await flushMs(50);

    expect(summaryCalls.length).toBeGreaterThan(beforeCount);
    expect(summaryCalls.at(-1)?.keys).toContain('agent:kim:main');
  });

  it('[D-20/H1-F5] HTTP 500 on /api/attention/summaries preserves live chat-ask row AND shows quiet source line', async () => {
    setupViewFetch();
    const { rerender } = render(createElement(AttentionView, { active: true, compact: false, kanbanEnabled: true, onOpen: vi.fn() }));
    await flushMs(50);
    expect(screen.getByText('Should I deploy the checkout fix now?')).toBeInTheDocument();

    await flushMs(90_000);
    summariesFault = '500';
    const nowAt = Date.now();
    sessionState = {
      ...sessionState,
      sessions: [{ ...sessionState.sessions[0], updatedAt: nowAt, lastActivityAt: nowAt }],
    };
    rerender(createElement(AttentionView, { active: true, compact: false, kanbanEnabled: true, onOpen: vi.fn() }));
    await flushMs(50);

    expect(screen.getByTestId('attention-source-line')).toHaveTextContent(/chats/i);
    expect(screen.getByText('Should I deploy the checkout fix now?')).toBeInTheDocument();
  });

  it('[D-20/F4b] indefinite hang on /api/attention/summaries times out, aborts, and surfaces quiet source line', async () => {
    setupViewFetch();
    summariesFault = 'hang';
    render(createElement(AttentionView, { active: true, compact: false, kanbanEnabled: true, onOpen: vi.fn() }));
    await flushMs(50);

    const hungSignal = summaryCalls.at(-1)?.signal;
    expect(hungSignal).toBeDefined();

    await flushMs(35_000);
    expect(hungSignal!.aborted).toBe(true);
    expect(screen.getByTestId('attention-source-line')).toHaveTextContent(/chats/i);
  });

  it('[D-21/PERF-05-load] fires at most 1 /api/attention/summaries request during initial load settle', async () => {
    setupViewFetch();
    render(createElement(AttentionView, { active: true, compact: true, kanbanEnabled: true, onOpen: vi.fn() }));
    await flushMs(100);

    expect(summaryCalls.length).toBeLessThanOrEqual(1);
  });

  it('[D-21/PERF-05-reply] does not re-fetch /api/attention/summaries for already-ready sessions when opening Reply', async () => {
    const reviewTask: KanbanTask = {
      id: 't-review',
      title: 'Review PR #410',
      status: 'review',
      priority: 'high',
      assignee: 'agent:forge',
      createdBy: 'operator',
      createdAt: BASE_NOW - 2 * HOUR,
      updatedAt: BASE_NOW - 10 * MINUTE,
      version: 2,
      labels: [],
      columnOrder: 0,
      feedback: [],
      result: 'Opened PR #410.',
      resultAt: BASE_NOW - 10 * MINUTE,
    };
    setupViewFetch([reviewTask]);
    render(createElement(AttentionView, { active: true, compact: true, kanbanEnabled: true, onOpen: vi.fn() }));
    await flushMs(100);

    const beforeReply = summaryCalls.length;
    const replyBtn = screen.getAllByRole('button', { name: 'Reply' })[0];
    await act(async () => {
      fireEvent.focusIn(replyBtn);
      fireEvent.click(replyBtn);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(summaryCalls.length).toBe(beforeReply);
  });

  it('[D-31/H5-F9b] resyncs failed summaries immediately on gateway WS reconnect instead of waiting 5 minutes', async () => {
    setupViewFetch();
    const { rerender } = render(createElement(AttentionView, { active: true, compact: false, kanbanEnabled: true, onOpen: vi.fn() }));
    await flushMs(50);
    expect(screen.getByText('Should I deploy the checkout fix now?')).toBeInTheDocument();

    await flushMs(90_000);
    gatewayState = { ...gatewayState, connectionState: 'reconnecting' };
    summariesFault = '500';
    const nowAt = Date.now();
    sessionState = {
      ...sessionState,
      sessions: [{ ...sessionState.sessions[0], updatedAt: nowAt, lastActivityAt: nowAt }],
    };
    rerender(createElement(AttentionView, { active: true, compact: false, kanbanEnabled: true, onOpen: vi.fn() }));
    await flushMs(100);

    summariesFault = 'ok';
    const callsBeforeReconnect = summaryCalls.length;
    gatewayState = { ...gatewayState, connectionState: 'connected' };
    rerender(createElement(AttentionView, { active: true, compact: false, kanbanEnabled: true, onOpen: vi.fn() }));
    await flushMs(500);

    expect(summaryCalls.length).toBeGreaterThan(callsBeforeReconnect);
    expect(screen.queryByTestId('attention-source-line')).toBeNull();
  });

  it('[CR#9] failed refresh after newer activity on a previously operator-settled chat blocks all-clear on desktop and phone', async () => {
    for (const compact of [false, true]) {
      cleanup();
      setupViewFetch();
      summaryPayloads['agent:linus:main'] = {
        status: 'ready',
        text: 'Linus synced.',
        updatedAt: BASE_NOW - 5 * MINUTE,
        lastSpeaker: 'operator',
        lastAt: BASE_NOW - 6 * MINUTE,
        judged: true,
      };
      sessionState = {
        ...sessionState,
        sessions: [{
          sessionKey: 'agent:linus:main',
          key: 'agent:linus:main',
          identityName: 'Linus',
          state: 'idle',
          updatedAt: BASE_NOW - 6 * MINUTE,
          lastActivityAt: BASE_NOW - 6 * MINUTE,
        }],
      };

      const { rerender } = render(createElement(AttentionView, { active: true, compact, kanbanEnabled: true, onOpen: vi.fn() }));
      await flushMs(50);
      expect(screen.queryByTestId('attention-source-line')).toBeNull();

      // Newer turn arrives on Linus's chat, but the summaries refresh fails with 500
      await flushMs(90_000);
      summariesFault = '500';
      const nowAt = Date.now();
      sessionState = {
        ...sessionState,
        sessions: [{ ...sessionState.sessions[0], updatedAt: nowAt, lastActivityAt: nowAt }],
      };
      rerender(createElement(AttentionView, { active: true, compact, kanbanEnabled: true, onOpen: vi.fn() }));
      await flushMs(50);

      expect(screen.getByTestId('attention-source-line')).toHaveTextContent(/chats/i);
      expect(screen.queryByTestId('attention-clear')).toBeNull();
    }
  });

  it('pauses summary fetches while offline and catches up once when online', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({
        summaries: {
          'agent:linus:main': { status: 'ready', text: 'Done.', judged: true, lastSpeaker: 'operator', updatedAt: Date.now() },
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const origDesc = Object.getOwnPropertyDescriptor(navigator, 'onLine');
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false });
    try {
      renderHook(() => useAttentionSummaries({
        active: true,
        sessionKeys: ['agent:linus:main'],
        signal: 's1',
      }));
      await act(async () => { await Promise.resolve(); await vi.advanceTimersByTimeAsync(60_000); });
      expect(fetchMock).toHaveBeenCalledTimes(0);

      Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });
      await act(async () => {
        window.dispatchEvent(new Event('online'));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      if (origDesc) Object.defineProperty(navigator, 'onLine', origDesc);
      else Reflect.deleteProperty(navigator, 'onLine');
    }
  });

  it('does not abort in-flight batches or reset backoff for unrelated keys when another key stamp changes', async () => {
    let abortedA = false;
    let resolveA!: (value: Response) => void;
    let aCalls = 0;

    fetchMock.mockImplementation((_url, init) => {
      const batch = (JSON.parse(String(init?.body ?? '{}')) as { sessionKeys: string[] }).sessionKeys;
      if (batch.includes('a') && aCalls === 0) {
        aCalls += 1;
        return new Promise<Response>((resolve, reject) => {
          resolveA = resolve;
          init?.signal?.addEventListener('abort', () => {
            abortedA = true;
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        });
      }
      const out = Object.fromEntries(
        batch.map((k) => [
          k,
          k === 'a'
            ? { status: 'pending' }
            : { status: 'ready', text: `Done ${k}`, lastSpeaker: 'operator', judged: true },
        ]),
      );
      return Promise.resolve(respond(200, { summaries: out }));
    });

    const opts = (keys: string[], keySignals: Record<string, string>) => ({
      active: true,
      sessionKeys: keys,
      signal: 'force',
      forceSignal: 'force',
      keySignals,
    });

    const { result, rerender } = renderHook(
      ({ keys, keySignals }) => useAttentionSummaries(opts(keys, keySignals)),
      { initialProps: { keys: ['a'], keySignals: { a: '100:0::' } } },
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(aCalls).toBe(1);

    // Changing an unrelated key while `a` is in-flight must not abort `a` and must only fetch `b`.
    rerender({ keys: ['a', 'b'], keySignals: { a: '100:0::', b: '200:0::' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(abortedA).toBe(false);
    expect(bodies().at(-1)).toEqual({ sessionKeys: ['b'] });
    expect(result.current.b).toMatchObject({ status: 'ready', text: 'Done b' });

    // Resolving `a` as pending schedules poll #1 at +2s; updating `b` again must not reset `a`'s timer or re-fetch `a` early.
    await act(async () => {
      resolveA(respond(200, { summaries: { a: { status: 'pending' } } }));
      await Promise.resolve();
      await Promise.resolve();
    });
    const callsBeforeBChange = fetchMock.mock.calls.length;
    rerender({ keys: ['a', 'b'], keySignals: { a: '100:0::', b: '201:0::' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(fetchMock.mock.calls.length).toBe(callsBeforeBChange + 1);
    expect(bodies().at(-1)).toEqual({ sessionKeys: ['b'] });
  });

  it('still asks for the batches after one whose chats all moved on', async () => {
    fetchMock.mockImplementation((_url, init) => new Promise<Response>((resolve, reject) => {
      const batch = (JSON.parse(String(init?.body ?? '{}')) as { sessionKeys: string[] }).sessionKeys;
      init?.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')));
      setTimeout(() => resolve(respond(200, {
        summaries: Object.fromEntries(batch.map((k) => [k, { status: 'ready', text: k, lastSpeaker: 'operator', judged: true }])),
      })), 1_000);
    }));
    const keys = Array.from({ length: SUMMARY_CLIENT_BATCH_SIZE * 3 }, (_, i) => `k${i}`);
    const inSecondBatch = (i: number) => i >= SUMMARY_CLIENT_BATCH_SIZE && i < SUMMARY_CLIENT_BATCH_SIZE * 2;
    const signals = (moved: boolean) => Object.fromEntries(
      keys.map((k, i) => [k, moved && inSecondBatch(i) ? '200:0::' : '100:0::']),
    );

    const { result, rerender } = renderHook(
      ({ keySignals }) => useAttentionSummaries({ active: true, sessionKeys: keys, signal: '', forceSignal: '', keySignals }),
      { initialProps: { keySignals: signals(false) } },
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
    rerender({ keySignals: signals(true) });
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });

    expect(keys.filter((k) => result.current[k]?.status !== 'ready')).toEqual([]);
  });

  it('omits rolling activity updates while a session is live so active turns do not storm summaries', async () => {
    const liveKey = 'agent:forge:main';
    const idleKey = 'agent:linus:main';
    sessionState = {
      ...sessionState,
      sessions: [
        {
          sessionKey: liveKey,
          key: liveKey,
          identityName: 'Forge',
          state: 'running',
          busy: true,
          hasActiveRun: true,
          updatedAt: BASE_NOW - 2 * MINUTE,
          lastActivityAt: BASE_NOW - 2 * MINUTE,
        },
        {
          sessionKey: idleKey,
          key: idleKey,
          identityName: 'Linus',
          state: 'idle',
          updatedAt: BASE_NOW - 6 * MINUTE,
          lastActivityAt: BASE_NOW - 6 * MINUTE,
        },
      ],
      busyState: { [liveKey]: true },
    };
    setupViewFetch();
    summaryPayloads[liveKey] = { status: 'ready', text: 'Forge working.', lastSpeaker: 'operator', judged: true };

    const { rerender } = render(createElement(AttentionView, { active: true, compact: false, kanbanEnabled: true, onOpen: vi.fn() }));
    await flushMs(50);
    const initialCalls = summaryCalls.length;

    // Rolling updatedAt while Forge stays live must not trigger new summary fetches.
    for (let step = 1; step <= 4; step += 1) {
      sessionState = {
        ...sessionState,
        sessions: [
          {
            ...sessionState.sessions[0],
            updatedAt: BASE_NOW - 2 * MINUTE + step * 5_000,
            lastActivityAt: BASE_NOW - 2 * MINUTE + step * 5_000,
          },
          sessionState.sessions[1],
        ],
      };
      rerender(createElement(AttentionView, { active: true, compact: false, kanbanEnabled: true, onOpen: vi.fn() }));
      await flushMs(50);
    }
    expect(summaryCalls.length).toBe(initialCalls);

    // Once Forge transitions from live to idle, its finished turn is summarized once.
    sessionState = {
      ...sessionState,
      sessions: [
        {
          ...sessionState.sessions[0],
          state: 'idle',
          busy: false,
          hasActiveRun: false,
          updatedAt: BASE_NOW,
          lastActivityAt: BASE_NOW,
        },
        sessionState.sessions[1],
      ],
      busyState: {},
    };
    rerender(createElement(AttentionView, { active: true, compact: false, kanbanEnabled: true, onOpen: vi.fn() }));
    await flushMs(50);
    expect(summaryCalls.length).toBe(initialCalls + 1);
    expect(summaryCalls.at(-1)?.keys).toEqual([liveKey]);
  });
});
