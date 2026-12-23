/**
 * Coming back to a room while its agent is mid-run.
 *
 * Opening another room clears the run on screen. Completed replies are kept
 * for the return visit. History restores the state of a run still going:
 * `sessionInfo.hasActiveRun`, and on OpenClaw 2026.9+ an `inFlightRun` snapshot
 * with the reply text streamed so far, the run's start and its tool events.
 * The snapshot below follows a 2026.11.12 capture of a cron run, content stripped.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import type { GatewayEvent } from '@/types';
import type { useChat as UseChat } from './ChatContext';

type ChatApi = ReturnType<typeof UseChat>;
type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

const MAIN = 'agent:main:main';
const LINUS = 'agent:linus:main';
const RUN = 'run-1';
const NOW = 1_700_000_015_000;
const STARTED = NOW - 90_000;

const prompt = { role: 'user', content: 'Check the logs', timestamp: STARTED - 500, __openclaw: { id: 'm1', seq: 1 } };
const reply = {
  role: 'assistant',
  content: [{ type: 'text', text: 'Found it: the disk is full.' }],
  timestamp: NOW + 5_000,
  __openclaw: { id: 'm2', seq: 2, runId: RUN, runTerminal: true },
};
const replyRow = reply;
const linusRow = { role: 'user', content: 'Hello Linus', timestamp: NOW - 120_000, __openclaw: { id: 'l1', seq: 1 } };

const runEvent = (seq: number, ts: number, data: Record<string, unknown>, stream = 'tool') => ({
  runId: RUN, seq, stream, ts, data, sessionKey: MAIN, agentId: 'main',
});

/** A run that read a file, is now running a command, and has some reply text out. */
const IN_FLIGHT = {
  runId: RUN,
  text: 'Looking through the logs',
  startedAt: STARTED,
  sessionAbortable: true,
  events: [
    runEvent(2, STARTED + 4_000, { phase: 'start', name: 'read', toolCallId: 't1' }),
    runEvent(3, STARTED + 4_100, { phase: 'result', name: 'read', toolCallId: 't1' }),
    runEvent(4, STARTED + 4_100, { itemId: 'tool:t1', toolCallId: 't1', name: 'read', kind: 'tool', phase: 'end', status: 'completed' }, 'item'),
    runEvent(6, STARTED + 60_000, { phase: 'start', name: 'exec', toolCallId: 't2' }),
  ],
};

interface Room {
  history: unknown[];
  sessionInfo?: { hasActiveRun: boolean; activeRunIds?: string[] };
  inFlightRun?: Omit<typeof IN_FLIGHT, 'events'> & { events: Array<ReturnType<typeof runEvent>> };
  /** The gateway fits the snapshot into what a long read leaves of its byte budget. */
  trimLongReads?: boolean;
  /** The stored conversation the room's history belongs to */
  sessionId?: string;
}

describe('ChatContext when coming back to a room mid-run', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function setup(open: string, exactStop = false) {
    const stopAccess = exactStop ? {
      methods: new Set(['chat.history', 'chat.abort']),
      interventionAccess: { guarded: true, stop: true, read: false, write: false, custody: true },
    } : {};
    let handler: ((msg: GatewayEvent) => void) | null = null;
    const gateway = { connectionState: 'connected' as ConnectionState, currentSession: open, sessionId: '' };
    const rooms: Record<string, Room> = {
      [MAIN]: { history: [prompt] },
      [LINUS]: { history: [linusRow] },
    };
    const held: Array<() => void> = [];
    // `late`: a held read answers with the room as it stands when released, as a read the gateway took after the frames before it
    const hold = { reads: false, late: false };
    const failing = { reset: false };
    const deferred: { send?: () => void; reset?: () => void; sendError?: Error; resetError?: Error } = {};
    const rpcMock = vi.fn<(method: string, params?: Record<string, unknown>) => Promise<unknown>>(async (method, params) => {
      if (method === 'chat.send' && deferred.sendError) {
        const err = deferred.sendError;
        return new Promise((_, reject) => {
          deferred.send = () => reject(err);
        });
      }
      if (method === 'sessions.reset' && deferred.reset === undefined && (deferred.resetError || failing.reset)) {
        if (deferred.resetError) {
          const err = deferred.resetError;
          return new Promise((_, reject) => {
            deferred.reset = () => reject(err);
          });
        }
        throw new Error('reset refused');
      }
      if (method === 'sessions.reset' && deferred.reset === null) {
        return new Promise((resolve) => {
          deferred.reset = () => resolve({});
        });
      }
      if (method === 'chat.history') {
        const answerNow = () => {
          const room: Room = rooms[params?.sessionKey as string] ?? { history: [] };
          const snapshot = room.inFlightRun && room.trimLongReads && (params?.limit as number) > 100
            // As production trimmed it: no text, and the last result and item end only.
            ? { ...room.inFlightRun, text: '', events: room.inFlightRun.events.filter((e) => e.data.phase !== 'start').slice(-2) }
            : room.inFlightRun;
          // The answer is the room as it stood when the read went out (or, held late, when released).
          const answer = {
            messages: room.history.slice(-((params?.limit as number) || room.history.length)),
            ...(room.sessionId ? { sessionId: room.sessionId } : {}),
            ...(room.sessionInfo ? { sessionInfo: { ...room.sessionInfo } } : {}),
            ...(snapshot ? { inFlightRun: structuredClone(snapshot) } : {}),
          };
          return answer;
        };
        if (hold.reads) {
          const answer = hold.late ? null : answerNow();
          return new Promise((resolve) => held.push(() => resolve(answer ?? answerNow())));
        }
        return answerNow();
      }
      if (method === 'sessions.reset' && failing.reset) throw new Error('reset refused');
      if (method === 'sessions.messages.subscribe') return { subscribed: true, key: params?.key };
      return {};
    });
    const calls = (method: string) => rpcMock.mock.calls.filter(([m]) => m === method);

    vi.doMock('./GatewayContext', () => ({
      useGateway: () => ({
        ...stopAccess,
        connectionState: gateway.connectionState,
        rpc: rpcMock,
        subscribe: (h: (msg: GatewayEvent) => void) => {
          handler = h;
          return () => {};
        },
      }),
    }));
    const replyMarkers = new Map<string, { preview: string; received: number }>();
    const noteReply = vi.fn();
    const markSessionRead = vi.fn((key: string, expected: unknown) => {
      if (replyMarkers.get(key) === expected) replyMarkers.delete(key);
    });
    vi.doMock('./SessionContext', () => ({
      useSessionContext: () => ({ currentSession: gateway.currentSession,
        sessions: gateway.sessionId ? [{ key: gateway.currentSession, sessionId: gateway.sessionId,
          ...(exactStop ? { hasActiveRun: true, activeRunIds: [RUN] } : {}) }] : [], replyMarkers, markSessionRead, noteReply }),
    }));
    vi.doMock('./SettingsContext', () => ({
      useSettings: () => ({ soundEnabled: false, speak: vi.fn() }),
    }));
    // A run no frame reaches is read again this often (10s in the app).
    vi.doMock('@/features/chat/operations/inFlightRun', async (importOriginal) => ({
      ...(await importOriginal<object>()),
      QUIET_RUN_POLL_MS: 500,
    }));

    const { ChatProvider, useChat } = await import('./ChatContext');
    let chat: ChatApi | null = null;
    function Consumer() {
      const value = useChat();
      useEffect(() => {
        chat = value;
      }, [value]);
      return null;
    }
    const tree = () => (
      <ChatProvider>
        <Consumer />
      </ChatProvider>
    );
    const view = render(tree());
    await waitFor(() => expect(handler).not.toBeNull());
    await waitFor(() => expect(chat?.historyLoaded).toBe(true));

    const settle = () => act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    await settle();

    const emit = (event: string, payload: Record<string, unknown>) => {
      act(() => {
        handler!({ type: 'event', event, payload });
      });
    };
    const rerenderWith = (next: Partial<typeof gateway>) => {
      Object.assign(gateway, next);
      view.rerender(tree());
    };
    const goTo = async (room: string) => {
      rerenderWith({ currentSession: room });
      if (hold.reads) return;
      await waitFor(() => expect(chat?.historyLoaded).toBe(true));
      await settle();
    };
    const releaseReads = async () => {
      hold.reads = false;
      while (held.length > 0) held.shift()!();
      await settle();
    };
    /** MAIN's agent is mid-run, as the gateway reports it. */
    const runGoing = () => {
      rooms[MAIN].sessionInfo = { hasActiveRun: true };
      rooms[MAIN].inFlightRun = IN_FLIGHT;
    };
    /** MAIN's run is over and its reply committed. */
    const runOver = () => {
      rooms[MAIN] = { history: [prompt, reply], sessionInfo: { hasActiveRun: false } };
    };
    const chatFrame = (payload: Record<string, unknown>) => ({ runId: RUN, sessionKey: MAIN, ...payload });
    const agentFrame = (stream: string, data: Record<string, unknown>) => ({ runId: RUN, sessionKey: MAIN, stream, data });

    const failReset = () => { failing.reset = true; };

    return { failReset, deferred, replyMarkers, markSessionRead, noteReply, getChat: () => chat!, emit, rerenderWith, goTo, settle, hold, held, releaseReads, runGoing, runOver, rooms, calls, chatFrame, agentFrame };
  }

  const activity = (chat: ChatApi) => chat.activityLog.map((e) => [e.id, e.phase, e.startedAt]);

  it('offers exact Stop when returning to a Thinking room with no snapshot or stream', async () => {
    const t = await setup(LINUS, true);
    t.rooms[MAIN] = { history: [prompt], sessionId: 'physical', sessionInfo: { hasActiveRun: true, activeRunIds: [RUN] } };
    t.rerenderWith({ currentSession: MAIN, sessionId: 'physical' });
    await waitFor(() => expect(t.getChat().intervention?.canStop).toBe(true));
    expect(t.getChat().isGenerating).toBe(true);
    const stop = t.getChat().handleAbort;
    await act(async () => stop());
    expect(t.calls('chat.abort')).toEqual([['chat.abort', { sessionKey: MAIN, sessionId: 'physical', runId: RUN }]]);
  });

  it('resets only the confirmed incarnation and never retries a stale refusal', async () => {
    const t = await setup(MAIN);
    t.rerenderWith({ sessionId: 'physical' });
    act(() => t.getChat().handleReset());
    t.rerenderWith({ sessionId: 'replacement' });
    await act(async () => t.getChat().confirmReset());
    expect(t.calls('sessions.reset')).toHaveLength(0);
    act(() => t.getChat().handleReset());
    t.failReset();
    await act(async () => t.getChat().confirmReset());
    expect(t.calls('sessions.reset')).toEqual([['sessions.reset', { key: MAIN, expectedSessionId: 'replacement' }]]);
  });

  it('retires the old conversation when the roster shows the new one before the reset answers', async () => {
    const t = await setup(MAIN);
    t.rerenderWith({ sessionId: 'physical' });
    t.emit('chat', t.chatFrame({ state: 'delta', seq: 1, deltaText: 'Old half' }));
    act(() => t.getChat().handleReset());
    t.deferred.reset = null as unknown as () => void;
    let pending!: Promise<void>;
    act(() => { pending = t.getChat().confirmReset(); });
    t.rooms[MAIN] = { history: [{ ...prompt, content: 'New question' }], sessionId: 'replacement' };
    t.rerenderWith({ sessionId: 'replacement' });
    await act(async () => { t.deferred.reset!(); await pending; });
    await t.settle();
    const texts = () => t.getChat().messages.map(m => m.rawText);
    expect(texts()).toEqual(['New question']);
    expect(t.getChat().isGenerating).toBe(false);
    const message = (content: string) => ({ role: 'assistant', content: [{ type: 'text', text: content }], timestamp: NOW + 5_000 });
    t.emit('chat', t.chatFrame({ state: 'final', message: message('Old answer') }));
    expect(texts()).toEqual(['New question']);
    t.emit('chat', t.chatFrame({ state: 'final', runId: 'fresh', message: message('New answer') }));
    expect(texts()).toEqual(['New question', 'New answer']);
  });

  it('keeps the reply of the new conversation that history showed before the reset answered and the roster moved', async () => {
    const t = await setup(MAIN);
    t.rooms[MAIN] = { history: [prompt], sessionId: 'physical' };
    t.rerenderWith({ sessionId: 'physical' });
    await act(async () => { await t.getChat().loadHistory(); });
    act(() => t.getChat().handleReset());
    t.deferred.reset = null as unknown as () => void;
    let pending!: Promise<void>;
    act(() => { pending = t.getChat().confirmReset(); });
    t.rooms[MAIN] = { history: [{ ...prompt, content: 'New question' }], sessionId: 'replacement',
      sessionInfo: { hasActiveRun: true }, inFlightRun: { ...IN_FLIGHT, runId: 'fresh' } };
    await act(async () => { await t.getChat().loadHistory(); });
    expect(t.getChat().isGenerating).toBe(true);
    await act(async () => { t.deferred.reset!(); await pending; });
    t.rerenderWith({ sessionId: 'replacement' });
    await t.settle();
    const texts = () => t.getChat().messages.map(m => m.rawText);
    expect(texts()).toEqual(['New question']);
    expect(t.getChat().isGenerating).toBe(true);
    t.emit('chat', t.chatFrame({ state: 'final', runId: 'fresh',
      message: { role: 'assistant', content: [{ type: 'text', text: 'New answer' }], timestamp: NOW + 5_000 } }));
    expect(texts()).toEqual(['New question', 'New answer']);
  });

  it('keeps a reply of the new conversation that an empty read restored before the reset answered', async () => {
    const t = await setup(MAIN);
    t.rerenderWith({ sessionId: 'physical' });
    act(() => t.getChat().handleReset());
    t.deferred.reset = null as unknown as () => void;
    let pending!: Promise<void>;
    act(() => { pending = t.getChat().confirmReset(); });
    t.rooms[MAIN] = { history: [], sessionId: 'replacement', sessionInfo: { hasActiveRun: true }, inFlightRun: { ...IN_FLIGHT, runId: 'fresh' } };
    t.rerenderWith({ sessionId: 'replacement' });
    await act(async () => { await t.getChat().loadHistory(); });
    expect(t.getChat().isGenerating).toBe(true);
    await act(async () => { t.deferred.reset!(); await pending; });
    await t.settle();
    expect(t.getChat().isGenerating).toBe(true);
    t.emit('chat', t.chatFrame({ state: 'final', runId: 'fresh',
      message: { role: 'assistant', content: [{ type: 'text', text: 'New answer' }], timestamp: NOW + 5_000 } }));
    expect(t.getChat().messages.map(m => m.rawText)).toContain('New answer');
  });

  it('clears the old transcript when the new conversation is empty and the roster moved first', async () => {
    const t = await setup(MAIN);
    t.rooms[MAIN] = { history: [prompt], sessionId: 'physical' };
    t.rerenderWith({ sessionId: 'physical' });
    await act(async () => { await t.getChat().loadHistory(); });
    act(() => t.getChat().handleReset());
    t.deferred.reset = null as unknown as () => void;
    let pending!: Promise<void>;
    act(() => { pending = t.getChat().confirmReset(); });
    t.rooms[MAIN] = { history: [], sessionId: 'replacement' };
    t.rerenderWith({ sessionId: 'replacement' });
    await act(async () => { t.deferred.reset!(); await pending; });
    await t.settle();
    expect(t.getChat().messages.map(m => m.rawText)).not.toContain(prompt.content);
  });

  it('keeps the new reply and ignores an old read when the new conversation is open before the reset answers', async () => {
    const t = await setup(MAIN);
    t.rooms[MAIN] = { history: [prompt], sessionId: 'physical' };
    t.rerenderWith({ sessionId: 'physical' });
    act(() => t.getChat().handleReset());
    t.deferred.reset = null as unknown as () => void;
    let pending!: Promise<void>;
    act(() => { pending = t.getChat().confirmReset(); });

    const texts = () => t.getChat().messages.map(m => m.rawText);
    t.hold.reads = true;
    t.emit('session.message', { sessionKey: MAIN, message: { role: 'user', content: 'ping' } });
    await t.settle();
    const old = t.held.splice(0);
    expect(old.length).toBeGreaterThan(0);

    t.hold.reads = false;
    t.rooms[MAIN] = { history: [{ ...prompt, content: 'New question' }], sessionId: 'replacement',
      sessionInfo: { hasActiveRun: true }, inFlightRun: { ...IN_FLIGHT, runId: 'fresh' } };
    t.rerenderWith({ sessionId: 'replacement' });
    await act(async () => { await t.getChat().loadHistory(); });
    expect(t.getChat().isGenerating).toBe(true);

    t.hold.reads = true;
    await act(async () => { t.deferred.reset!(); await pending; });
    expect(t.getChat().isGenerating).toBe(true);
    await t.releaseReads();
    expect(texts()).toEqual(['New question']);
    await act(async () => { for (const answer of old) answer(); });
    await t.settle();
    expect(texts()).toEqual(['New question']);
  });

  describe('a reply that finishes in another room', () => {
    const text = 'Found it: the disk is full.';
    const message = { role: 'assistant', content: [{ type: 'text', text }], timestamp: NOW + 5_000 };
    const texts = (chat: ChatApi) => chat.messages.map(m => m.rawText);

    it.each([0, 100, 120000])('marks the row kept for an ID-less final %i ms after a matching history entry', async (offset) => {
      const t = await setup(LINUS);
      t.runOver();
      await t.goTo(MAIN);
      await t.goTo(LINUS);
      const timestamp = reply.timestamp + offset;
      const identity = offset === 100 ? { __openclaw: { id: reply.__openclaw.id } } : {};
      t.emit('chat', { state: 'final', sessionKey: MAIN, message: { ...message, timestamp, ...identity } });
      t.hold.reads = true;
      await t.goTo(MAIN);
      const retained = t.getChat().messages.at(-1)!;
      expect(retained.timestamp.getTime()).toBe(offset === 120000 ? timestamp : reply.timestamp);
      expect(t.noteReply).toHaveBeenCalledWith(MAIN, retained.terminalRunId, text, retained.timestamp.getTime());
      expect(texts(t.getChat()).filter(value => value === text)).toHaveLength(offset === 120000 ? 2 : 1);
      await t.releaseReads();
      expect(t.getChat().messages.at(-1)?.timestamp.getTime()).toBe(retained.timestamp.getTime());
    });

    it('keeps a near-identical ID-less background reply separate until its prompt arrives', async () => {
      const t = await setup(LINUS);
      t.runOver();
      await t.goTo(MAIN);
      await t.goTo(LINUS);
      const nextPrompt = { ...prompt, content: 'Check again', timestamp: reply.timestamp + 50, __openclaw: { id: 'm3', seq: 3 } };
      const timestamp = reply.timestamp + 100;
      t.emit('session.message', { sessionKey: MAIN, message: nextPrompt });
      t.emit('chat', { state: 'final', sessionKey: MAIN, message: { ...message, timestamp } });
      expect(t.noteReply).toHaveBeenCalledWith(MAIN, undefined, text, timestamp);
      t.hold.reads = true;
      await t.goTo(MAIN);
      expect(t.getChat().messages.at(-1)?.timestamp.getTime()).toBe(timestamp);
      await t.releaseReads();
      expect(t.getChat().messages.at(-1)?.timestamp.getTime()).toBe(timestamp);
      await t.goTo(LINUS);
      t.rooms[MAIN].history.push(nextPrompt, { ...message, timestamp, __openclaw: { id: 'm4', seq: 4, runId: 'next', runTerminal: true } });
      await t.goTo(MAIN);
      expect(texts(t.getChat())).toEqual(['Check the logs', text, 'Check again', text]);
      expect(t.getChat().messages.at(-1)?.terminalRunId).toBe('next');
    });

    it('marks a delayed reply without a run ID with the timestamp of the cached row', async () => {
      const t = await setup(MAIN);
      await t.goTo(LINUS);
      const timestamp = NOW - 5000;
      t.emit('chat', { state: 'final', sessionKey: MAIN, message: { ...message, timestamp } });
      expect(t.noteReply).toHaveBeenCalledWith(MAIN, undefined, text, timestamp);
      t.hold.reads = true;
      await t.goTo(MAIN);
      expect(t.getChat().messages.at(-1)?.timestamp.getTime()).toBe(timestamp);
      await t.releaseReads();
    });

    it('opens with the reply before the read returns, then shows its recorded copy just once', async () => {
      const t = await setup(MAIN);
      await t.goTo(LINUS);
      const before = t.calls('chat.history').length;
      t.runOver();
      t.emit('agent', t.agentFrame('lifecycle', { phase: 'end' }));
      t.emit('chat', t.chatFrame({ state: 'final', message }));
      t.emit('chat', t.chatFrame({ state: 'final', message }));
      await t.settle();
      expect(texts(t.getChat())).toEqual(['Hello Linus']);
      expect(t.getChat().isGenerating).toBe(false);
      expect(t.calls('chat.history')).toHaveLength(before);

      t.hold.reads = true;
      await t.goTo(MAIN);
      expect(t.held.length).toBeGreaterThan(0);
      expect(texts(t.getChat())).toEqual(['Check the logs', text]);
      await t.releaseReads();
      expect(texts(t.getChat())).toEqual(['Check the logs', text]);
      expect(t.getChat().messages.at(-1)?.terminalRunId).toBe(RUN);
    });

    it('retains a scheduled reply in both its run and parent room', async () => {
      const t = await setup(MAIN);
      const cron = 'agent:linus:cron:job-1';
      const run = cron + ':run:session-1';
      t.emit('chat', t.chatFrame({ sessionKey: run, state: 'final', message }));
      t.hold.reads = true;
      await t.goTo(cron);
      expect(texts(t.getChat())).toEqual([text]);
      await t.goTo(run);
      expect(texts(t.getChat())).toEqual([text]);
      await t.releaseReads();
    });

    it.each([false, true])('ignores delayed finals after a successful reset (switch during reset: %s)', async during => {
      const t = await setup(MAIN);
      t.emit('chat', t.chatFrame({ state: 'final', message }));
      t.rooms[MAIN] = { history: [] };
      if (during) t.deferred.reset = null as unknown as () => void;
      let pending!: Promise<void>;
      act(() => { pending = t.getChat().confirmReset(); });
      if (during) await t.goTo(LINUS);
      await act(async () => {
        t.deferred.reset?.();
        await pending;
      });
      if (!during) await t.goTo(LINUS);
      t.emit('chat', t.chatFrame({ state: 'final', message }));
      t.emit('chat', t.chatFrame({ state: 'final', runId: 'fresh', message: { ...message, content: 'New reply' } }));
      t.hold.reads = true;
      await t.goTo(MAIN);
      expect(texts(t.getChat())).toEqual(['New reply']);
      await t.releaseReads();
      expect(texts(t.getChat())).toEqual(['New reply']);
    });

    it('reads a distinct second final of one run in transcript order', async () => {
      const t = await setup(LINUS);
      const interim = { ...message, content: 'One more detail', timestamp: NOW };
      t.rooms[MAIN].history = [prompt, { ...interim, __openclaw: { id: 'detail' } }, reply];
      t.emit('chat', t.chatFrame({ state: 'final', message }));
      t.emit('chat', t.chatFrame({ state: 'final', message: interim }));
      await t.settle();
      t.hold.reads = true;
      await t.goTo(MAIN);
      expect(texts(t.getChat())).toEqual(['Check the logs', 'One more detail', text]);
      await t.releaseReads();
      expect(texts(t.getChat())).toEqual(['Check the logs', 'One more detail', text]);
    });

    it('keeps a final for a room never opened and ignores an older hover read', async () => {
      const t = await setup(LINUS);
      t.hold.reads = true;
      t.getChat().prefetchHistory(MAIN);
      t.emit('chat', t.chatFrame({ state: 'final', message }));
      t.runOver();
      await t.releaseReads();
      expect(texts(t.getChat())).toEqual(['Hello Linus']);
      t.hold.reads = true;
      await t.goTo(MAIN);
      expect(texts(t.getChat())).toEqual([text]);
      await t.releaseReads();
      expect(texts(t.getChat())).toEqual(['Check the logs', text]);
    });

    it.each(['end', 'commit', 'empty'])('warms an already visited room on a %s notice without final text', async (notice) => {
      const t = await setup(MAIN);
      await t.goTo(LINUS);
      const before = t.calls('chat.history').length;
      t.runOver();
      for (let i = 0; i < 2; i++) {
        if (notice === 'end') t.emit('agent', t.agentFrame('lifecycle', { phase: 'end' }));
        if (notice === 'empty') t.emit('chat', t.chatFrame({ state: 'final' }));
        if (notice === 'commit') t.emit('session.message', { sessionKey: MAIN, message });
      }
      await t.settle();
      expect(texts(t.getChat())).toEqual(['Hello Linus']);
      expect(t.calls('chat.history').slice(before)).toEqual([['chat.history', { sessionKey: MAIN, limit: 100 }]]);
      t.hold.reads = true;
      await t.goTo(MAIN);
      expect(texts(t.getChat())).toEqual(['Check the logs', text]);
      await t.releaseReads();
      expect(texts(t.getChat())).toEqual(['Check the logs', text]);
    });

    it('does not keep a heartbeat, a partial stream or a reply from a previous gateway', async () => {
      const t = await setup(LINUS);
      const before = t.calls('chat.history').length;
      t.emit('agent', { ...t.agentFrame('lifecycle', { phase: 'start' }), isHeartbeat: true });
      t.emit('chat', t.chatFrame({ state: 'final', message }));
      t.emit('chat', t.chatFrame({ state: 'delta', runId: 'next', message }));
      await t.settle();
      expect(t.calls('chat.history')).toHaveLength(before);
      t.hold.reads = true;
      await t.goTo(MAIN);
      expect(texts(t.getChat())).toEqual([]);
      await t.releaseReads();
      await t.goTo(LINUS);
      t.emit('chat', t.chatFrame({ state: 'final', runId: 'next', message }));
      t.rerenderWith({ connectionState: 'disconnected' });
      t.hold.reads = true;
      await t.goTo(MAIN);
      expect(texts(t.getChat())).toEqual([]);
    });
  });

  it('opening a room with a run going shows the run as it stands', async () => {
    const t = await setup(LINUS);
    t.runGoing();
    await t.goTo(MAIN);

    await waitFor(() => expect(t.getChat().isGenerating).toBe(true));
    expect(t.getChat().runStartedAt).toBe(STARTED);
    expect(t.getChat().processingStage).toBe('tool_use');
    expect(activity(t.getChat())).toEqual([['t1', 'completed', STARTED + 4_000], ['t2', 'running', STARTED + 60_000]]);
    await waitFor(() => expect(t.getChat().stream.html).toContain('Looking through the logs'));
  });

  it('leaving a run on screen and coming back puts it back', async () => {
    const t = await setup(MAIN);
    t.emit('chat', t.chatFrame({ state: 'status', seq: 1, phase: 'preparing_workspace' }));
    t.emit('chat', t.chatFrame({ state: 'delta', seq: 5, message: { role: 'assistant', content: [{ type: 'text', text: 'Looking' }], timestamp: NOW } }));
    await waitFor(() => expect(t.getChat().stream.html).toContain('Looking'));

    await t.goTo(LINUS);
    expect(t.getChat().isGenerating).toBe(false);
    t.runGoing();
    await t.goTo(MAIN);

    await waitFor(() => expect(t.getChat().isGenerating).toBe(true));
    expect(t.getChat().runStartedAt).toBe(STARTED);
    expect(t.getChat().processingStage).toBe('tool_use');
    expect(activity(t.getChat())).toEqual([['t1', 'completed', STARTED + 4_000], ['t2', 'running', STARTED + 60_000]]);
    await waitFor(() => expect(t.getChat().stream.html).toContain('Looking through the logs'));
    expect(t.getChat().messages.map((m) => m.rawText)).toEqual(['Check the logs']);
  });

  it('shows a run the gateway reports without a snapshot as running', async () => {
    const t = await setup(LINUS);
    t.rooms[MAIN].sessionInfo = { hasActiveRun: true };
    await t.goTo(MAIN);

    await waitFor(() => expect(t.getChat().isGenerating).toBe(true));
    expect(t.getChat().processingStage).toBe('thinking');
    expect(t.getChat().runStartedAt).toBe(NOW);
    expect(t.getChat().stream.html).toBe('');
  });

  it('carries on live from the restored run, and its final takes it down', async () => {
    const t = await setup(LINUS);
    t.runGoing();
    await t.goTo(MAIN);
    await waitFor(() => expect(t.getChat().stream.html).toContain('Looking through the logs'));

    t.emit('agent', t.agentFrame('tool', { phase: 'result', name: 'exec', toolCallId: 't2' }));
    await waitFor(() => expect(activity(t.getChat()).at(-1)).toEqual(['t2', 'completed', STARTED + 60_000]));
    // The chat frames may name the run by another id than the snapshot did.
    const clientRun = (payload: Record<string, unknown>) => ({ ...t.chatFrame(payload), runId: 'client-run-9' });
    t.emit('chat', clientRun({ state: 'delta', seq: 9, message: { role: 'assistant', content: [{ type: 'text', text: 'Looking through the logs. Found it' }], timestamp: NOW } }));
    await waitFor(() => expect(t.getChat().stream.html).toContain('Found it'));

    t.rooms[MAIN].history.push(reply);
    t.emit('chat', clientRun({ state: 'final', seq: 10, stopReason: 'stop', message: { role: 'assistant', content: [{ type: 'text', text: 'Found it: the disk is full.' }], timestamp: NOW + 5_000 } }));

    await waitFor(() => expect(t.getChat().isGenerating).toBe(false));
    expect(t.getChat().stream.html).toBe('');
    expect(t.getChat().activityLog).toEqual([]);
    expect(t.getChat().runStartedAt).toBeNull();
    await waitFor(() => expect(t.getChat().messages.map((m) => m.rawText)).toEqual(['Check the logs', 'Found it: the disk is full.']));
  });

  it.each([[true, 'history first'], [false, 'the final first']])(
    'shows the reply once when the final frame names another run and comes 85 s after the recorded reply (%s, %s)',
    async (historyFirst) => {
      const t = await setup(LINUS);
      t.runGoing();
      await t.goTo(MAIN);
      await waitFor(() => expect(t.getChat().isGenerating).toBe(true));
      const clientRun = (payload: Record<string, unknown>) => ({ ...t.chatFrame(payload), runId: 'client-run-9' });
      const final = clientRun({ state: 'final', seq: 10, stopReason: 'stop', message: { role: 'assistant', content: [{ type: 'text', text: 'Found it: the disk is full.' }], timestamp: NOW + 90_000 } });
      /** The gateway records the reply, and the run is over */
      const recordReply = () => {
        t.rooms[MAIN].history.push(replyRow);
        t.rooms[MAIN].sessionInfo = { hasActiveRun: false };
        delete t.rooms[MAIN].inFlightRun;
      };
      /** A row the gateway committed makes the client read history: the way to bring a recorded reply on screen before the final */
      const readHistory = async () => {
        t.emit('session.message', { sessionKey: MAIN, message: { role: 'user', content: 'ping' } });
        await t.settle();
        await t.settle();
      };
      const reply = (rows: ReturnType<ChatApi['messages']['slice']>) => rows.filter((m) => m.rawText === 'Found it: the disk is full.');

      if (historyFirst) {
        // History records the reply and the client shows it, then the final comes
        recordReply();
        await readHistory();
        expect(reply(t.getChat().messages)).toHaveLength(1);
        expect(reply(t.getChat().messages)[0].msgId).toMatch(/^h-/);
        t.emit('chat', final);
      } else {
        // The final reaches the screen first, as a live row; then history records the reply
        t.emit('chat', final);
        await waitFor(() => expect(t.getChat().isGenerating).toBe(false));
        expect(reply(t.getChat().messages)).toHaveLength(1);
        expect(reply(t.getChat().messages)[0].msgId).not.toMatch(/^h-/);
        recordReply();
        await readHistory();
      }
      await waitFor(() => expect(t.getChat().isGenerating).toBe(false));
      await t.settle();
      await t.settle();
      expect(t.getChat().messages.map((m) => m.rawText).filter((text) => text !== 'ping')).toEqual(['Check the logs', 'Found it: the disk is full.']);
      expect(reply(t.getChat().messages)[0].msgId).toMatch(/^h-/);
    },
  );

  it('clears the room when a refresh answers an empty read from another conversation', async () => {
    const t = await setup(LINUS);
    t.rooms[MAIN] = { history: [prompt], sessionId: 'session-1' };
    await t.goTo(MAIN);
    await waitFor(() => expect(t.getChat().messages.map((m) => m.rawText)).toEqual(['Check the logs']));

    // The conversation was reset elsewhere: the room's transcript is another, and empty
    t.rooms[MAIN] = { history: [], sessionId: 'session-2' };
    t.emit('session.message', { sessionKey: MAIN, message: { role: 'user', content: 'ping' } });
    await t.settle();
    await t.settle();
    expect(t.getChat().messages.map((m) => m.rawText)).toEqual([]);
  });

  describe('when the conversation is reset', () => {
    const reset = async (t: Awaited<ReturnType<typeof setup>>) => {
      await act(async () => { await t.getChat().confirmReset(); });
    };

    it('a history load that was out does not bring the old transcript back', async () => {
      const t = await setup(LINUS);
      t.rooms[MAIN] = { history: [prompt] };
      await t.goTo(MAIN);
      await t.goTo(LINUS);
      // MAIN opens again from what was kept of it, and its history load is out
      t.hold.reads = true;
      await t.goTo(MAIN);
      expect(t.getChat().messages.map((m) => m.rawText)).toEqual(['Check the logs']);

      await reset(t);
      expect(t.getChat().messages.map((m) => m.rawText)).toEqual(['Session reset. Starting fresh.']);
      await t.releaseReads();
      await t.settle();
      expect(t.getChat().messages.map((m) => m.rawText)).toEqual(['Session reset. Starting fresh.']);
    });

    it('a refresh that was out does not bring the old transcript back', async () => {
      const t = await setup(LINUS);
      t.rooms[MAIN] = { history: [prompt] };
      await t.goTo(MAIN);
      await waitFor(() => expect(t.getChat().messages.map((m) => m.rawText)).toEqual(['Check the logs']));
      t.hold.reads = true;
      t.rooms[MAIN].history.push({ ...prompt, content: 'Another one', __openclaw: { id: 'm9', seq: 3 } });
      t.emit('session.message', { sessionKey: MAIN, message: { role: 'user', content: 'ping' } });
      // The refresh reads after its short delay: the read is out
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 450)); });
      expect(t.held.length).toBeGreaterThan(0);

      await reset(t);
      await t.releaseReads();
      await t.settle();
      expect(t.getChat().messages.map((m) => m.rawText)).toEqual(['Session reset. Starting fresh.']);
    });

    it('a failed reset invalidates nothing: what was loaded stays', async () => {
      const t = await setup(LINUS);
      t.replyMarkers.set(MAIN, { preview: 'Previous reply', received: NOW });
      t.rooms[MAIN] = { history: [prompt] };
      await t.goTo(MAIN);
      await waitFor(() => expect(t.getChat().messages.map((m) => m.rawText)).toEqual(['Check the logs']));
      t.failReset();
      await reset(t);
      expect(t.getChat().messages.map((m) => m.rawText)[0]).toBe('Check the logs');
      expect(t.getChat().messages.at(-1)?.rawText).toMatch(/Reset failed/);
      expect(t.markSessionRead).not.toHaveBeenCalled();
    });
  });

  it('a read just after the run ended does not bring it back while the gateway still lists it', async () => {
    const t = await setup(LINUS);
    t.runGoing();
    await t.goTo(MAIN);
    await waitFor(() => expect(t.getChat().isGenerating).toBe(true));

    // The run ends; its chat frames name it by another id than its agent frames and the snapshot.
    t.rooms[MAIN].history.push(reply);
    t.emit('agent', t.agentFrame('lifecycle', { phase: 'end' }));
    t.emit('chat', { ...t.chatFrame({ state: 'final', seq: 10, stopReason: 'stop', message: { role: 'assistant', content: [{ type: 'text', text: 'Found it: the disk is full.' }], timestamp: NOW + 5_000 } }), runId: 'client-run-9' });
    await waitFor(() => expect(t.getChat().isGenerating).toBe(false));
    // The read the final schedules lands before the gateway has let go of the run.
    await t.settle();
    await t.settle();

    expect(t.getChat().isGenerating).toBe(false);
    expect(t.getChat().activityLog).toEqual([]);
    expect(t.getChat().stream.html).toBe('');
  });

  it('follows a run no frame reaches, as an isolated cron run, until a read reports it over', async () => {
    const t = await setup(LINUS);
    t.runGoing();
    await t.goTo(MAIN);
    await waitFor(() => expect(t.getChat().activityLog).toHaveLength(2));

    // The run moves on with no frame to say so.
    t.rooms[MAIN].inFlightRun = {
      ...IN_FLIGHT,
      text: 'Looking through the logs. The disk',
      events: [...IN_FLIGHT.events, runEvent(7, STARTED + 70_000, { phase: 'result', name: 'exec', toolCallId: 't2' })],
    };
    await waitFor(() => expect(t.getChat().stream.html).toContain('The disk'), { timeout: 4_000 });
    expect(activity(t.getChat()).at(-1)).toEqual(['t2', 'completed', STARTED + 60_000]);

    t.runOver();
    await waitFor(() => expect(t.getChat().isGenerating).toBe(false), { timeout: 6_000 });
    await waitFor(() => expect(t.getChat().messages.map((m) => m.rawText)).toEqual(['Check the logs', 'Found it: the disk is full.']));
    expect(t.getChat().stream.html).toBe('');
  });

  it('a quiet run read keeps the transcript on screen when it shares no row with it', async () => {
    const t = await setup(LINUS);
    t.runGoing();
    await t.goTo(MAIN);
    await waitFor(() => expect(t.getChat().isGenerating).toBe(true));

    // More rows than the short read holds land while no frame comes.
    for (let i = 0; i < 12; i += 1) {
      t.rooms[MAIN].history.push({ role: 'user', content: `Queued note ${i}`, timestamp: NOW + 100 + i, __openclaw: { id: `q${i}`, seq: 10 + i } });
    }
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_500));
    });

    expect(t.getChat().isGenerating).toBe(true);
    expect(t.getChat().messages[0]?.rawText).toBe('Check the logs');
  });

  it('a room read on hover with no run going still shows a run that started before it opened', async () => {
    const t = await setup(LINUS);
    // The hover read is still out when the room opens, and answers that nothing runs.
    t.hold.reads = true;
    t.getChat().prefetchHistory(MAIN);
    await waitFor(() => expect(t.held).toHaveLength(1));
    // Then a run starts, on a gateway that reports only the flag.
    t.rooms[MAIN].sessionInfo = { hasActiveRun: true };
    await t.goTo(MAIN);
    await t.releaseReads();

    await waitFor(() => expect(t.getChat().isGenerating).toBe(true));
  });

  it('a quiet run followed by another between reads shows the new run on its own', async () => {
    const t = await setup(LINUS);
    t.runGoing();
    await t.goTo(MAIN);
    await waitFor(() => expect(t.getChat().stream.html).toContain('Looking through the logs'));

    // Run 1 ends with no frame to say so, and run 2 starts before the next read.
    const started2 = STARTED + 200_000;
    t.rooms[MAIN].inFlightRun = {
      runId: 'run-2',
      text: '',
      startedAt: started2,
      sessionAbortable: true,
      events: [{ ...runEvent(2, started2 + 1_000, { phase: 'start', name: 'read', toolCallId: 't5' }), runId: 'run-2' }],
    };

    await waitFor(() => expect(t.getChat().runStartedAt).toBe(started2), { timeout: 4_000 });
    expect(activity(t.getChat())).toEqual([['t5', 'running', started2 + 1_000]]);
    expect(t.getChat().stream.html).toBe('');
  });

  it('a run streaming live whose end was lost gives way to the next run a read reports', async () => {
    const t = await setup(LINUS);
    t.runGoing();
    await t.goTo(MAIN);
    await waitFor(() => expect(t.getChat().activityLog).toHaveLength(2));
    // The run streams under another id than its snapshot's, then its end frames are lost.
    t.emit('chat', { ...t.chatFrame({ state: 'delta', seq: 9, message: { role: 'assistant', content: [{ type: 'text', text: 'Looking through the logs. More' }], timestamp: NOW } }), runId: 'client-run-9' });
    await waitFor(() => expect(t.getChat().stream.html).toContain('More'));

    const started2 = STARTED + 200_000;
    t.rooms[MAIN].inFlightRun = {
      runId: 'run-2',
      text: 'Second run text',
      startedAt: started2,
      sessionAbortable: true,
      events: [],
    };
    // No frame comes for a while, so the run on screen is read again.
    vi.setSystemTime(NOW + 5_000);

    await waitFor(() => expect(t.getChat().stream.html).toContain('Second run text'), { timeout: 4_000 });
    expect(t.getChat().stream.html).not.toContain('More');
    expect(t.getChat().runStartedAt).toBe(started2);
    expect(t.getChat().activityLog).toEqual([]);

    // Later reads of the new run still carry it on: it did not end with the run before.
    t.rooms[MAIN].inFlightRun = {
      ...t.rooms[MAIN].inFlightRun!,
      text: 'Second run text, and more of it',
      events: [{ ...runEvent(3, started2 + 2_000, { phase: 'start', name: 'exec', toolCallId: 't7' }), runId: 'run-2' }],
    };
    await waitFor(() => expect(t.getChat().stream.html).toContain('and more of it'), { timeout: 4_000 });
    expect(t.getChat().activityLog.map((e) => e.id)).toEqual(['t7']);
  });

  it('a restored run whose chat frames use another id keeps its tools and its thinking clock', async () => {
    const t = await setup(LINUS);
    t.runGoing();
    t.rooms[MAIN].inFlightRun = { ...IN_FLIGHT, text: '' };
    await t.goTo(MAIN);
    await waitFor(() => expect(t.getChat().activityLog).toHaveLength(2));

    const clientRun = (payload: Record<string, unknown>) => ({ ...t.chatFrame(payload), runId: 'client-run-9' });
    t.emit('chat', clientRun({ state: 'status', seq: 8, phase: 'thinking' }));
    await t.settle();
    expect(activity(t.getChat())).toEqual([['t1', 'completed', STARTED + 4_000], ['t2', 'running', STARTED + 60_000]]);
    expect(t.getChat().processingStage).toBe('tool_use');

    t.emit('chat', clientRun({ state: 'delta', seq: 9, message: { role: 'assistant', content: [{ type: 'text', text: 'Found it' }], timestamp: NOW } }));
    await waitFor(() => expect(t.getChat().stream.html).toContain('Found it'));
    t.rooms[MAIN].history.push(reply);
    t.emit('chat', clientRun({
      state: 'final',
      seq: 10,
      stopReason: 'stop',
      message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'The disk looks full.' }, { type: 'text', text: 'Found it: the disk is full.' }], timestamp: NOW + 5_000 },
    }));
    await waitFor(() => expect(t.getChat().isGenerating).toBe(false));
    // The thinking ran from the run's own start, not from when its first chat frame arrived.
    const thought = t.getChat().messages.find((m) => m.isThinking);
    expect(thought?.thinkingDurationMs).toBe(NOW - STARTED);
  });

  it('a run its chat frames took over under another id stays down when a read still lists it by the snapshot id', async () => {
    const t = await setup(LINUS);
    t.runGoing();
    await t.goTo(MAIN);
    await waitFor(() => expect(t.getChat().isGenerating).toBe(true));

    const clientRun = (payload: Record<string, unknown>) => ({ ...t.chatFrame(payload), runId: 'client-run-9' });
    t.emit('chat', clientRun({ state: 'delta', seq: 9, message: { role: 'assistant', content: [{ type: 'text', text: 'Looking through the logs. Found it' }], timestamp: NOW } }));
    // Only chat frames end it, all under the other id; the gateway still lists the snapshot.
    t.rooms[MAIN].history.push(reply);
    t.emit('chat', clientRun({ state: 'final', seq: 10, stopReason: 'stop', message: { role: 'assistant', content: [{ type: 'text', text: 'Found it: the disk is full.' }], timestamp: NOW + 5_000 } }));
    await waitFor(() => expect(t.getChat().isGenerating).toBe(false));
    await t.settle();
    await t.settle();

    expect(t.getChat().isGenerating).toBe(false);
    expect(t.getChat().activityLog).toEqual([]);
  });

  it('a restored run that no frame ever reaches comes down once a later read reports it over', async () => {
    const t = await setup(LINUS);
    t.runGoing();
    await t.goTo(MAIN);
    await waitFor(() => expect(t.getChat().isGenerating).toBe(true));
    // The stall watchdog is armed, so silence alone leads to a recovery read.
    expect(t.getChat().lastEventTimestamp).toBeGreaterThan(0);

    t.runOver();
    t.rerenderWith({ connectionState: 'reconnecting' });
    t.rerenderWith({ connectionState: 'connected' });

    await waitFor(() => expect(t.getChat().isGenerating).toBe(false));
    expect(t.getChat().stream.html).toBe('');
    await waitFor(() => expect(t.getChat().messages.map((m) => m.rawText)).toEqual(['Check the logs', 'Found it: the disk is full.']));
  });

  describe('a call that was running when the connection dropped', () => {
    // The gateway keeps the last 50 events of a run, so a long absence pushes the first calls out.
    const later = (count: number) => Array.from({ length: count }, (_, i) => [
      runEvent(20 + 2 * i, NOW + 1_000 + 100 * i, { phase: 'start', name: 'exec', toolCallId: `n${i}` }),
      runEvent(21 + 2 * i, NOW + 1_050 + 100 * i, { phase: 'result', name: 'exec', toolCallId: `n${i}` }),
    ]).flat();
    const [readStart, readResult, , execStart] = IN_FLIGHT.events;
    const execResult = runEvent(8, STARTED + 60_500, { phase: 'result', name: 'exec', toolCallId: 't2' });

    async function away(events: Array<ReturnType<typeof runEvent>>, before?: (t: Awaited<ReturnType<typeof setup>>) => void) {
      const t = await setup(MAIN);
      t.emit('agent', t.agentFrame('lifecycle', { phase: 'start', startedAt: STARTED }));
      t.emit('agent', t.agentFrame('tool', { phase: 'start', name: 'exec', toolCallId: 't2', args: { title: 'Run the full suite' } }));
      await waitFor(() => expect(t.getChat().activityLog).toMatchObject([{ id: 't2', phase: 'running' }]));
      before?.(t);
      t.rerenderWith({ connectionState: 'reconnecting' });
      vi.setSystemTime(NOW + 30_000);
      t.rooms[MAIN].sessionInfo = { hasActiveRun: true };
      t.rooms[MAIN].inFlightRun = { ...IN_FLIGHT, events };
      t.rerenderWith({ connectionState: 'connected' });
      await t.settle();
      await t.settle();
      return { ...t, call: () => t.getChat().activityLog.find((e) => e.id === 't2') };
    }

    it('is not shown running again when it ended meanwhile and many calls followed', async () => {
      const listed = await away([readStart, readResult, execStart, execResult, ...later(8)]);
      expect(listed.getChat().isGenerating).toBe(true);
      expect(listed.call()).toBeUndefined();
      expect(listed.getChat().currentToolDescription).toBeNull();
    });

    it('is not shown running again when the gateway no longer knows it', async () => {
      const forgotten = await away(later(12));
      expect(forgotten.call()).toBeUndefined();
    });

    it('is over when the gateway only holds its result', async () => {
      const over = await away([execResult, ...later(2)]);
      expect(over.call()).toMatchObject({ phase: 'completed' });
      expect(over.getChat().currentToolDescription).toBeNull();
    });

    it('is running when its id was used before, by a call that ended', async () => {
      const reused = await away([execStart, execResult, { ...execStart, seq: 9 }], (t) => {
        t.emit('agent', t.agentFrame('tool', { phase: 'result', name: 'exec', toolCallId: 't2', result: {} }));
        t.emit('agent', t.agentFrame('tool', { phase: 'start', name: 'exec', toolCallId: 't2', args: { title: 'Run it again' } }));
      });
      expect(reused.call()).toMatchObject({ phase: 'running', explanation: 'Run it again' });
    });

    it('stays on, in its own words, when it is still running', async () => {
      const kept = await away([readStart, readResult, execStart, ...later(8)]);
      expect(kept.call()).toMatchObject({ phase: 'running', explanation: 'Run the full suite' });
      expect(kept.getChat().currentToolDescription).toBe('Run the full suite');
    });
  });

  it('a read sent before the run ended does not put the run back', async () => {
    const t = await setup(LINUS);
    t.runGoing();
    t.hold.reads = true;
    await t.goTo(MAIN);
    await waitFor(() => expect(t.held.length).toBeGreaterThan(0));

    // The run ends while the read is out: its final arrives first.
    t.runOver();
    t.emit('chat', t.chatFrame({ state: 'final', seq: 10, stopReason: 'stop', message: { role: 'assistant', content: [{ type: 'text', text: 'Found it: the disk is full.' }], timestamp: NOW + 5_000 } }));
    await t.releaseReads();
    await t.settle();

    expect(t.getChat().isGenerating).toBe(false);
    expect(t.getChat().stream.html).toBe('');
    expect(t.getChat().activityLog).toEqual([]);
  });

  it('a room read on hover while its run was going shows the run once opened', async () => {
    const t = await setup(LINUS);
    t.runGoing();
    t.getChat().prefetchHistory(MAIN);
    await t.settle();
    await t.goTo(MAIN);

    await waitFor(() => expect(t.getChat().isGenerating).toBe(true));
    expect(activity(t.getChat())).toEqual([['t1', 'completed', STARTED + 4_000], ['t2', 'running', STARTED + 60_000]]);
  });

  it('a room read on hover while its run was going stays quiet when the run is over by the time it opens', async () => {
    const t = await setup(LINUS);
    t.runGoing();
    t.getChat().prefetchHistory(MAIN);
    await t.settle();
    t.runOver();
    await t.goTo(MAIN);
    await t.settle();

    expect(t.getChat().isGenerating).toBe(false);
    expect(t.getChat().activityLog).toEqual([]);
    expect(t.getChat().messages.map((m) => m.rawText)).toEqual(['Check the logs', 'Found it: the disk is full.']);
  });

  it('coming back gets the whole run even when the long read carries a trimmed snapshot', async () => {
    const t = await setup(MAIN);
    t.emit('chat', t.chatFrame({ state: 'status', seq: 1, phase: 'preparing_workspace' }));
    await waitFor(() => expect(t.getChat().isGenerating).toBe(true));
    await t.goTo(LINUS);
    t.runGoing();
    t.rooms[MAIN].trimLongReads = true;
    // Rows kept from the first visit show at once, so only the long read goes out for them.
    await t.goTo(MAIN);

    await waitFor(() => expect(activity(t.getChat())).toEqual([['t1', 'completed', STARTED + 4_000], ['t2', 'running', STARTED + 60_000]]));
    await waitFor(() => expect(t.getChat().stream.html).toContain('Looking through the logs'));
    expect(t.getChat().runStartedAt).toBe(STARTED);
    // The trimmed read said nothing was out; the whole snapshot has a command running.
    expect(t.getChat().processingStage).toBe('tool_use');
  });

  it('a tool call that reaches the room only as an item frame still joins the activity', async () => {
    // CLI runs on OpenClaw 2026.11 send a connection item frames, while their tool frames go to the snapshot.
    const t = await setup(LINUS);
    t.runGoing();
    await t.goTo(MAIN);
    await waitFor(() => expect(t.getChat().activityLog).toHaveLength(2));

    t.rooms[MAIN].inFlightRun = {
      ...IN_FLIGHT,
      events: [
        ...IN_FLIGHT.events,
        runEvent(7, STARTED + 70_000, { phase: 'result', name: 'exec', toolCallId: 't2' }),
        runEvent(9, STARTED + 71_000, { phase: 'start', name: 'read', toolCallId: 't3' }),
      ],
    };
    t.emit('agent', t.agentFrame('item', { itemId: 'tool:t2', toolCallId: 't2', name: 'exec', kind: 'tool', phase: 'end', status: 'completed' }));

    await waitFor(() => expect(activity(t.getChat())).toEqual([
      ['t1', 'completed', STARTED + 4_000],
      ['t2', 'completed', STARTED + 60_000],
      ['t3', 'running', STARTED + 71_000],
    ]));
  });

  it('does not show a heartbeat as a run', async () => {
    const t = await setup(LINUS);
    // The page saw the heartbeat's flagged frames while another room was open.
    t.emit('agent', { runId: 'hb-1', sessionKey: MAIN, isHeartbeat: true, stream: 'lifecycle', data: { phase: 'start' } });
    t.rooms[MAIN].sessionInfo = { hasActiveRun: true };
    t.rooms[MAIN].inFlightRun = { ...IN_FLIGHT, runId: 'hb-1' };
    await t.goTo(MAIN);
    await t.settle();

    expect(t.getChat().isGenerating).toBe(false);
    expect(t.getChat().activityLog).toEqual([]);
  });

  it('a tool frame alone brings a run back on screen when no read reports it', async () => {
    // An older gateway says nothing of runs with history.
    const t = await setup(LINUS);
    await t.goTo(MAIN);
    expect(t.getChat().isGenerating).toBe(false);

    t.emit('agent', t.agentFrame('tool', { phase: 'start', name: 'exec', toolCallId: 't9' }));

    await waitFor(() => expect(t.getChat().isGenerating).toBe(true));
    expect(t.getChat().processingStage).toBe('tool_use');
    expect(t.getChat().activityLog.map((e) => e.id)).toEqual(['t9']);
  });

  it('live frames that land before the read keep their place and the snapshot fills in the rest', async () => {
    const t = await setup(LINUS);
    t.runGoing();
    t.hold.reads = true;
    await t.goTo(MAIN);
    await waitFor(() => expect(t.held.length).toBeGreaterThan(0));

    // The command finished and a new one started while the read was out.
    t.emit('agent', t.agentFrame('tool', { phase: 'result', name: 'exec', toolCallId: 't2' }));
    t.emit('agent', t.agentFrame('tool', { phase: 'start', name: 'exec', toolCallId: 't3' }));
    await waitFor(() => expect(t.getChat().isGenerating).toBe(true));
    await t.releaseReads();

    await waitFor(() => expect(t.getChat().activityLog.map((e) => e.id)).toEqual(['t1', 't2', 't3']));
    expect(t.getChat().activityLog.map((e) => e.phase)).toEqual(['completed', 'completed', 'running']);
    expect(t.getChat().runStartedAt).toBe(STARTED);
    expect(t.getChat().processingStage).toBe('tool_use');
  });

  // The tab keeps getting a run's frames while another room is open, so on return
  // the gateway sends it only what is new: a bare `deltaText` with no `message`.
  describe('when the reply is streaming as the room opens', () => {
    const occurrences = (text: string, part: string) => text.split(part).length - 1;

    // The base read goes out after the first append, so the gateway's snapshot holds it.
    it.each([
      ['ending where the appends do', [' and the disk'], 'Looking through the logs and the disk', 'Looking through the logs and the disk', ' is full'],
      // The gateway's buffer is ahead of what it has sent: the next append carries the rest.
      ['ahead of the appends', [' and the disk'], 'Looking through the logs and the disk is', 'Looking through the logs and the disk', ' is full'],
      // An append went out while the read was out.
      ['behind a later append', [' and the disk', ' is'], 'Looking through the logs and the disk', 'Looking through the logs and the disk is', ' full'],
    ])('a bare append that lands before any read starts from the first word (snapshot %s)', async (_when, appends, snapshotText, whole, next) => {
      const t = await setup(LINUS);
      t.runGoing();
      t.hold.reads = true;
      t.hold.late = true;
      await t.goTo(MAIN);
      await waitFor(() => expect(t.held.length).toBeGreaterThan(0));

      appends.forEach((deltaText, i) => t.emit('chat', t.chatFrame({ state: 'delta', seq: 9 + i, deltaText })));
      await waitFor(() => expect(t.getChat().isGenerating).toBe(true));
      // Only the end of a sentence is in: the thinking indicator stays up instead.
      await t.settle();
      expect(t.getChat().stream.html).toBe('');
      expect(t.getChat().processingStage).not.toBeNull();

      t.rooms[MAIN].inFlightRun = { ...IN_FLIGHT, text: snapshotText };
      await t.releaseReads();
      await waitFor(() => expect(t.getChat().stream.html).toContain(whole));
      expect(occurrences(t.getChat().stream.html, 'and the')).toBe(1);

      // Later appends go on from the whole text.
      t.emit('chat', t.chatFrame({ state: 'delta', seq: 20, deltaText: next }));
      await waitFor(() => expect(t.getChat().stream.html).toContain(`${whole}${next}`));
      expect(occurrences(t.getChat().stream.html, 'Looking')).toBe(1);
    });

    it('a bare append shows as it is when the snapshot does not hold it', async () => {
      const t = await setup(LINUS);
      t.runGoing();
      t.hold.reads = true;
      await t.goTo(MAIN);
      await waitFor(() => expect(t.held.length).toBeGreaterThan(0));

      t.emit('chat', t.chatFrame({ state: 'delta', seq: 9, deltaText: ' and the disk' }));
      await t.settle();
      expect(t.getChat().stream.html).toBe('');
      await t.releaseReads();

      await waitFor(() => expect(t.getChat().stream.html).toContain('and the disk'));
      expect(t.getChat().stream.html).not.toContain('Looking');
    });

    it('a base read still out from an earlier visit leaves the run of a later visit waiting for its own', async () => {
      const t = await setup(LINUS);
      t.runGoing();
      t.hold.reads = true;
      t.hold.late = true;
      await t.goTo(MAIN);
      await waitFor(() => expect(t.held.length).toBeGreaterThan(0));
      t.emit('chat', t.chatFrame({ state: 'delta', seq: 9, deltaText: ' and the disk' }));
      await t.settle();
      const firstVisit = t.held.length;

      await t.goTo(LINUS);
      await t.goTo(MAIN);
      t.emit('chat', t.chatFrame({ state: 'delta', seq: 12, deltaText: ' is full' }));
      await t.settle();
      // The first visit's reads land now, its base read among them.
      await act(async () => {
        t.held.splice(0, firstVisit).forEach((answer) => answer());
      });
      await t.settle();
      expect(t.getChat().stream.html).toBe('');

      t.rooms[MAIN].inFlightRun = { ...IN_FLIGHT, text: 'Looking through the logs and the disk is full' };
      await t.releaseReads();
      await waitFor(() => expect(t.getChat().stream.html).toContain('Looking through the logs and the disk is full'));
    });

    it('a bare append under another id than the snapshot also starts from the first word, and its final takes the run down', async () => {
      const t = await setup(LINUS);
      t.runGoing();
      t.hold.reads = true;
      t.hold.late = true;
      await t.goTo(MAIN);
      await waitFor(() => expect(t.held.length).toBeGreaterThan(0));

      const clientRun = (payload: Record<string, unknown>) => ({ ...t.chatFrame(payload), runId: 'client-run-9' });
      t.emit('chat', clientRun({ state: 'delta', seq: 9, deltaText: ' and the disk' }));
      await t.settle();
      expect(t.getChat().stream.html).toBe('');
      t.rooms[MAIN].inFlightRun = { ...IN_FLIGHT, text: 'Looking through the logs and the disk' };
      await t.releaseReads();
      await waitFor(() => expect(t.getChat().stream.html).toContain('Looking through the logs and the disk'));

      t.emit('chat', clientRun({ state: 'delta', seq: 10, deltaText: ' is full' }));
      await waitFor(() => expect(t.getChat().stream.html).toContain('Looking through the logs and the disk is full'));
      t.rooms[MAIN].history.push(reply);
      t.emit('chat', clientRun({ state: 'final', seq: 11, stopReason: 'stop', message: { role: 'assistant', content: [{ type: 'text', text: 'Found it: the disk is full.' }], timestamp: NOW + 5_000 } }));
      await waitFor(() => expect(t.getChat().isGenerating).toBe(false));
      // The read the final schedules still lists the run by the snapshot's id.
      await t.settle();
      await t.settle();
      expect(t.getChat().isGenerating).toBe(false);
      expect(t.getChat().stream.html).toBe('');
    });

    it('a bare append after a room read on hover starts from the first word', async () => {
      const t = await setup(LINUS);
      t.runGoing();
      t.getChat().prefetchHistory(MAIN);
      await t.settle();
      // The reply moved on after the hover read.
      t.rooms[MAIN].inFlightRun = { ...IN_FLIGHT, text: 'Looking through the logs. Then the' };
      t.hold.reads = true;
      t.hold.late = true;
      await t.goTo(MAIN);
      t.emit('chat', t.chatFrame({ state: 'delta', seq: 9, deltaText: ' and the disk' }));
      await t.settle();
      t.rooms[MAIN].inFlightRun = { ...IN_FLIGHT, text: 'Looking through the logs. Then the and the disk' };
      await t.releaseReads();

      await waitFor(() => expect(t.getChat().stream.html).toContain('Looking through the logs. Then the and the disk'));
    });

    it('coming back to a run whose long read carried no text reads the snapshot for the text before a bare append', async () => {
      const t = await setup(MAIN);
      t.emit('chat', t.chatFrame({ state: 'status', seq: 1, phase: 'preparing_workspace' }));
      await waitFor(() => expect(t.getChat().isGenerating).toBe(true));
      await t.goTo(LINUS);
      t.runGoing();
      t.rooms[MAIN].trimLongReads = true;
      // Rows kept from the first visit show at once, so only the long read goes out for them.
      t.hold.reads = true;
      t.hold.late = true;
      await t.goTo(MAIN);
      await waitFor(() => expect(t.held).toHaveLength(1));

      t.emit('chat', t.chatFrame({ state: 'delta', seq: 9, deltaText: ' and the disk' }));
      await waitFor(() => expect(t.held).toHaveLength(2));
      expect(t.getChat().stream.html).toBe('');
      t.rooms[MAIN].inFlightRun = { ...IN_FLIGHT, text: 'Looking through the logs and the disk' };
      // The long read lands first, its snapshot with no text; the short one brings it.
      await t.releaseReads();

      await waitFor(() => expect(t.getChat().stream.html).toContain('Looking through the logs and the disk'));
      expect(t.getChat().processingStage).toBe('streaming');
    });

    it('a bare append shows as it is once a read brings no text for it', async () => {
      const t = await setup(LINUS);
      // A gateway that reports only that a run is going.
      t.rooms[MAIN].sessionInfo = { hasActiveRun: true };
      t.hold.reads = true;
      await t.goTo(MAIN);
      await waitFor(() => expect(t.held.length).toBeGreaterThan(0));

      t.emit('chat', t.chatFrame({ state: 'delta', seq: 9, deltaText: ' and the disk' }));
      await t.settle();
      expect(t.getChat().stream.html).toBe('');
      await t.releaseReads();

      await waitFor(() => expect(t.getChat().stream.html).toContain('and the disk'));
      expect(t.getChat().processingStage).toBe('streaming');
    });

    it.each([['the same id', RUN], ['another id', 'client-run-9']])(
      'a bare append after the read put the run on screen goes on from its text at once (%s)',
      async (_name, runId) => {
        const t = await setup(LINUS);
        t.runGoing();
        await t.goTo(MAIN);
        await waitFor(() => expect(t.getChat().stream.html).toContain('Looking through the logs'));
        const reads = t.calls('chat.history').length;

        t.emit('chat', { ...t.chatFrame({ state: 'delta', seq: 9, deltaText: ' and the disk' }), runId });
        await waitFor(() => expect(t.getChat().stream.html).toContain('Looking through the logs and the disk'));
        expect(t.calls('chat.history')).toHaveLength(reads);
      },
    );

    it.each([['started'], ['status']])('a run seen to start (%s) streams a first bare append at once, without a read', async (state) => {
      const t = await setup(MAIN);
      t.emit('chat', t.chatFrame({ state, seq: 1, ...(state === 'status' ? { phase: 'preparing_workspace' } : {}) }));
      await waitFor(() => expect(t.getChat().isGenerating).toBe(true));
      const reads = t.calls('chat.history').length;

      t.emit('chat', t.chatFrame({ state: 'delta', seq: 2, deltaText: 'Looking' }));
      t.emit('chat', t.chatFrame({ state: 'delta', seq: 3, deltaText: ' through' }));
      await waitFor(() => expect(t.getChat().stream.html).toContain('Looking through'));
      expect(t.calls('chat.history')).toHaveLength(reads);
    });

    it('a base read sent before a reset does not bring the old text back', async () => {
      const t = await setup(LINUS);
      t.runGoing();
      t.hold.reads = true;
      t.hold.late = true;
      await t.goTo(MAIN);
      await waitFor(() => expect(t.held.length).toBeGreaterThan(0));
      t.emit('chat', t.chatFrame({ state: 'delta', seq: 9, deltaText: ' and the disk' }));
      await t.settle();
      // The base read is out with the conversation as it stood before the reset.
      t.rooms[MAIN].inFlightRun = { ...IN_FLIGHT, text: 'Looking through the logs and the disk' };

      await act(async () => { await t.getChat().confirmReset(); });
      await t.releaseReads();

      await waitFor(() => expect(t.getChat().isGenerating).toBe(false));
      expect(t.getChat().runStartedAt).toBeNull();
      expect(t.getChat().stream.html).toBe('');
      expect(t.getChat().stream.html).not.toContain('Looking');
      expect(t.getChat().stream.html).not.toContain('and the disk');
    });

    it('a base read still joins when a prompt is sent while it is out', async () => {
      const t = await setup(LINUS);
      t.runGoing();
      t.hold.reads = true;
      t.hold.late = true;
      await t.goTo(MAIN);
      await waitFor(() => expect(t.held.length).toBeGreaterThan(0));
      t.emit('chat', t.chatFrame({ state: 'delta', seq: 9, deltaText: ' and the disk' }));
      await t.settle();
      t.rooms[MAIN].inFlightRun = { ...IN_FLIGHT, text: 'Looking through the logs and the disk' };

      await act(async () => { await t.getChat().handleSend('Also check the cache'); });
      await t.releaseReads();

      await waitFor(() => expect(t.getChat().stream.html).toContain('Looking through the logs and the disk'));
    });

    it('a run followed from its start streams its appends without a read', async () => {
      const t = await setup(MAIN);
      t.emit('chat', t.chatFrame({ state: 'status', seq: 1, phase: 'preparing_workspace' }));
      t.emit('chat', t.chatFrame({ state: 'delta', seq: 2, deltaText: 'Looking', message: { role: 'assistant', content: [{ type: 'text', text: 'Looking' }], timestamp: NOW } }));
      await waitFor(() => expect(t.getChat().stream.html).toContain('Looking'));
      const reads = t.calls('chat.history').length;

      t.emit('chat', t.chatFrame({ state: 'delta', seq: 3, deltaText: ' through' }));
      await waitFor(() => expect(t.getChat().stream.html).toContain('Looking through'));
      expect(t.calls('chat.history')).toHaveLength(reads);
    });
  });

  describe('cross-room send and reset isolation', () => {
    it('switching rooms during an in-flight send failure does not corrupt the new room transcript', async () => {
      const t = await setup(MAIN);
      t.deferred.sendError = new Error('gateway down');

      let sendPromise!: Promise<{ ok: boolean }>;
      act(() => {
        sendPromise = t.getChat().handleSend('Draft for main');
      });
      await waitFor(() => expect(typeof t.deferred.send).toBe('function'));

      await t.goTo(LINUS);
      expect(t.getChat().messages.map((m) => m.rawText)).toEqual(['Hello Linus']);

      await act(async () => {
        t.deferred.send!();
        await sendPromise;
      });
      await t.settle();

      const linusTexts = t.getChat().messages.map((m) => m.rawText);
      expect(linusTexts).toEqual(['Hello Linus']);
      expect(linusTexts.some((txt) => txt.includes('Send error'))).toBe(false);
    });

    it('sends to the chat the message was written in, whichever is open by the time it goes out', async () => {
      const t = await setup(MAIN);
      const { handleSend } = t.getChat();
      await t.goTo(LINUS);

      let result: unknown;
      await act(async () => { result = await handleSend('Written in main'); });
      await t.settle();

      expect(result).toEqual({ ok: true });
      expect(t.calls('chat.send').map(([, params]) => [params?.sessionKey, params?.message])).toEqual([[MAIN, 'Written in main']]);
      // The chat on screen hears nothing of it: no message, no run, and its own reads still count
      expect(t.getChat().messages.map((m) => m.rawText)).toEqual(['Hello Linus']);
      expect(t.getChat().isGenerating).toBe(false);

      await act(async () => { await t.getChat().handleSend('Written in linus'); });
      expect(t.calls('chat.send').at(-1)?.[1]?.sessionKey).toBe(LINUS);
    });

    it('does not bring a chat back that was deleted before the message went out', async () => {
      const t = await setup(MAIN);
      const { handleSend } = t.getChat();
      await t.goTo(LINUS);
      const { noteDeletedChats } = await import('@/features/sessions/sessionDeletion');
      noteDeletedChats([MAIN]);

      let result: unknown;
      await act(async () => { result = await handleSend('Written in main'); });

      expect(result).toEqual({ ok: false, error: 'The chat was deleted before this went out.' });
      expect(t.calls('chat.send')).toEqual([]);
    });

    it('says why a message from another chat was not taken, and leaves the one on screen alone', async () => {
      const t = await setup(MAIN);
      const { handleSend } = t.getChat();
      await t.goTo(LINUS);
      t.deferred.sendError = new Error('model overloaded');

      let result: unknown;
      await act(async () => {
        const sending = handleSend('Written in main').then((answer) => { result = answer; });
        await waitFor(() => expect(typeof t.deferred.send).toBe('function'));
        t.deferred.send!();
        await sending;
      });

      expect(result).toEqual({ ok: false, error: 'model overloaded' });
      expect(t.getChat().messages.map((m) => m.rawText)).toEqual(['Hello Linus']);
      expect(t.getChat().isGenerating).toBe(false);
    });

    it('switching rooms during an in-flight reset does not wipe the new room transcript', async () => {
      const t = await setup(MAIN);
      const marker = { preview: 'Previous reply', received: NOW };
      t.replyMarkers.set(MAIN, marker);
      t.deferred.reset = null as unknown as () => void;

      let resetPromise!: Promise<void>;
      act(() => {
        resetPromise = t.getChat().confirmReset();
      });
      await waitFor(() => expect(typeof t.deferred.reset).toBe('function'));

      await t.goTo(LINUS);
      expect(t.getChat().messages.map((m) => m.rawText)).toEqual(['Hello Linus']);

      const newer = { preview: 'New reply', received: NOW + 1 };
      t.replyMarkers.set(MAIN, newer);
      await act(async () => {
        t.deferred.reset!();
        await resetPromise;
      });
      await t.settle();

      expect(t.markSessionRead).toHaveBeenCalledWith(MAIN, marker, { discarded: true });
      expect(t.replyMarkers.get(MAIN)).toBe(newer);
      expect(t.getChat().messages.map((m) => m.rawText)).toEqual(['Hello Linus']);
    });

    it('switching rooms during a failing reset does not append Reset failed to the new room', async () => {
      const t = await setup(MAIN);
      t.deferred.resetError = new Error('reset denied');

      let resetPromise!: Promise<void>;
      act(() => {
        resetPromise = t.getChat().confirmReset();
      });
      await waitFor(() => expect(typeof t.deferred.reset).toBe('function'));

      await t.goTo(LINUS);
      await act(async () => {
        t.deferred.reset!();
        await resetPromise;
      });
      await t.settle();

      const linusTexts = t.getChat().messages.map((m) => m.rawText);
      expect(linusTexts).toEqual(['Hello Linus']);
      expect(linusTexts.some((txt) => txt.includes('Reset failed'))).toBe(false);
    });

    it('confirmReset mid-run clears generating spinner and streaming bubble immediately', async () => {
      const t = await setup(MAIN);
      t.emit('chat', t.chatFrame({ state: 'status', seq: 1, phase: 'preparing_workspace' }));
      t.emit('chat', t.chatFrame({
        state: 'delta',
        seq: 2,
        deltaText: 'Streaming answer',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Streaming answer' }], timestamp: NOW },
      }));
      await waitFor(() => expect(t.getChat().isGenerating).toBe(true));
      await waitFor(() => expect(t.getChat().stream.html).toContain('Streaming answer'));

      await act(async () => {
        await t.getChat().confirmReset();
      });

      expect(t.getChat().isGenerating).toBe(false);
      expect(t.getChat().runStartedAt).toBeNull();
      expect(t.getChat().stream.html).toBe('');
      expect(t.getChat().messages.some((m) => m.rawText.includes('Session reset'))).toBe(true);
    });

    it('preserves finalized-run tombstones across reset so delayed pre-reset chat_final frames do not append old replies', async () => {
      const t = await setup(MAIN);
      t.emit('chat', t.chatFrame({
        state: 'final',
        seq: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: 'Pre-reset reply' }], timestamp: NOW },
      }));
      await waitFor(() => expect(t.getChat().messages.some((m) => m.rawText === 'Pre-reset reply')).toBe(true));

      // Reset clears the transcript; the gateway's history is now empty.
      t.rooms[MAIN] = { history: [] };
      await act(async () => {
        await t.getChat().confirmReset();
      });
      expect(t.getChat().messages.map((m) => m.rawText)).toEqual(['Session reset. Starting fresh.']);

      // Delayed duplicate final for the pre-reset run must not append onto the fresh transcript.
      t.emit('chat', t.chatFrame({
        state: 'final',
        seq: 2,
        message: { role: 'assistant', content: [{ type: 'text', text: 'Stale delayed reply' }], timestamp: NOW + 1000 },
      }));
      await t.settle();
      expect(t.getChat().messages.some((m) => m.rawText === 'Stale delayed reply')).toBe(false);

      // A brand-new run after reset still streams and finalizes normally.
      t.emit('chat', {
        runId: 'run-after-reset',
        sessionKey: MAIN,
        state: 'final',
        seq: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: 'Fresh post-reset reply' }], timestamp: NOW + 2000 },
      });
      await waitFor(() => expect(t.getChat().messages.some((m) => m.rawText === 'Fresh post-reset reply')).toBe(true));
    });
  });
});
