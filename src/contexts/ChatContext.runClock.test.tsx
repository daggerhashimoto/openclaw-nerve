/**
 * Per-session thinking/processing clock persistence across session switches and
 * background runs (both top-level agents and subagents).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import type { GatewayEvent, Session } from '@/types';
import type { useChat as UseChat } from './ChatContext';

type ChatApi = ReturnType<typeof UseChat>;
type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

const MAIN = 'agent:main:main';
const LINUS = 'agent:linus:main';
const SUB = 'agent:main:subagent:research';
const NOW = 1_700_000_015_000;

interface Room {
  history: unknown[];
  sessionInfo?: { hasActiveRun: boolean };
  inFlightRun?: {
    runId: string;
    text: string;
    startedAt?: number;
    events: unknown[];
  };
}

describe('ChatContext run clock across session switches', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function setup(open: string, initialSessions: Session[] = []) {
    let handler: ((msg: GatewayEvent) => void) | null = null;
    const gateway = {
      connectionState: 'connected' as ConnectionState,
      currentSession: open,
      sessions: initialSessions,
    };
    const rooms: Record<string, Room> = {
      [MAIN]: { history: [{ role: 'user', content: 'Check logs', timestamp: NOW - 1_000, __openclaw: { id: 'm1', seq: 1 } }] },
      [LINUS]: { history: [{ role: 'user', content: 'Hello Linus', timestamp: NOW - 2_000, __openclaw: { id: 'l1', seq: 1 } }] },
      [SUB]: { history: [{ role: 'user', content: 'Audit API', timestamp: NOW - 3_000, __openclaw: { id: 's1', seq: 1 } }] },
    };
    const held: Array<() => void> = [];
    const hold = { reads: false };
    let sendCount = 0;

    const rpcMock = vi.fn<(method: string, params?: Record<string, unknown>) => Promise<unknown>>(async (method, params) => {
      if (method === 'chat.history') {
        const answerNow = () => {
          const room = rooms[params?.sessionKey as string] ?? { history: [] };
          return {
            messages: room.history,
            ...(room.sessionInfo ? { sessionInfo: { ...room.sessionInfo } } : {}),
            ...(room.inFlightRun ? { inFlightRun: structuredClone(room.inFlightRun) } : {}),
          };
        };
        if (hold.reads) {
          return new Promise((resolve) => held.push(() => resolve(answerNow())));
        }
        return answerNow();
      }
      if (method === 'chat.send') {
        sendCount += 1;
        return { runId: `client-run-${sendCount}`, status: 'started' };
      }
      if (method === 'sessions.messages.subscribe') return { subscribed: true, key: params?.key };
      return {};
    });

    vi.doMock('./GatewayContext', () => ({
      useGateway: () => ({
        connectionState: gateway.connectionState,
        rpc: rpcMock,
        subscribe: (h: (msg: GatewayEvent) => void) => {
          handler = h;
          return () => {};
        },
      }),
    }));
    vi.doMock('./SessionContext', () => ({
      useSessionContext: () => ({
        currentSession: gateway.currentSession,
        sessions: gateway.sessions,
      }),
    }));
    vi.doMock('./SettingsContext', () => ({
      useSettings: () => ({ soundEnabled: false, speak: vi.fn() }),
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

    return { getChat: () => chat!, emit, rerenderWith, goTo, settle, rooms, hold, held, releaseReads };
  }

  it('preserves runStartedAt when switching away from a thinking agent chat and returning without an inFlightRun snapshot', async () => {
    const t = await setup(MAIN);

    await act(async () => {
      await t.getChat().handleSend('Investigate the latency spike');
    });
    expect(t.getChat().isGenerating).toBe(true);
    expect(t.getChat().processingStage).toBe('thinking');
    expect(t.getChat().runStartedAt).toBe(NOW);

    // Gateway only reports hasActiveRun without an inFlightRun snapshot while thinking.
    t.rooms[MAIN].sessionInfo = { hasActiveRun: true };

    vi.setSystemTime(NOW + 25_000);
    await t.goTo(LINUS);
    expect(t.getChat().isGenerating).toBe(false);
    expect(t.getChat().runStartedAt).toBeNull();

    vi.setSystemTime(NOW + 40_000);
    await t.goTo(MAIN);

    await waitFor(() => expect(t.getChat().isGenerating).toBe(true));
    expect(t.getChat().processingStage).toBe('thinking');
    expect(t.getChat().runStartedAt).toBe(NOW);
  });

  it('preserves runStartedAt for a subagent session across switches using sessions.list startedAt and tracked clocks', async () => {
    const subStarted = NOW - 20_000;
    const t = await setup(MAIN, [
      { key: SUB, status: 'running', hasActiveRun: true, startedAt: subStarted },
    ]);
    t.rooms[SUB].sessionInfo = { hasActiveRun: true };

    await t.goTo(SUB);
    await waitFor(() => expect(t.getChat().isGenerating).toBe(true));
    expect(t.getChat().processingStage).toBe('thinking');
    expect(t.getChat().runStartedAt).toBe(subStarted);

    // Switch back to parent agent, wait 15s, then return to subagent.
    vi.setSystemTime(NOW + 15_000);
    await t.goTo(MAIN);
    expect(t.getChat().isGenerating).toBe(false);

    vi.setSystemTime(NOW + 30_000);
    await t.goTo(SUB);
    await waitFor(() => expect(t.getChat().isGenerating).toBe(true));
    expect(t.getChat().runStartedAt).toBe(subStarted);
  });

  it('tracks independent start times for concurrent agent and subagent runs across repeated switches', async () => {
    const t = await setup(MAIN);

    // MAIN starts thinking at NOW.
    t.emit('agent', { runId: 'run-main', sessionKey: MAIN, stream: 'lifecycle', data: { phase: 'start', startedAt: NOW } });
    t.rooms[MAIN].sessionInfo = { hasActiveRun: true };
    await waitFor(() => expect(t.getChat().isGenerating).toBe(true));
    expect(t.getChat().runStartedAt).toBe(NOW);

    // SUB starts thinking in the background at NOW + 12s while user is still on MAIN.
    const subStart = NOW + 12_000;
    vi.setSystemTime(subStart);
    t.emit('agent', { runId: 'run-sub', sessionKey: SUB, stream: 'lifecycle', data: { phase: 'start', startedAt: subStart } });
    t.rooms[SUB].sessionInfo = { hasActiveRun: true };

    // Bounce back and forth at NOW + 30s and NOW + 45s.
    vi.setSystemTime(NOW + 30_000);
    await t.goTo(SUB);
    await waitFor(() => expect(t.getChat().isGenerating).toBe(true));
    expect(t.getChat().runStartedAt).toBe(subStart);

    vi.setSystemTime(NOW + 45_000);
    await t.goTo(MAIN);
    await waitFor(() => expect(t.getChat().isGenerating).toBe(true));
    expect(t.getChat().runStartedAt).toBe(NOW);

    vi.setSystemTime(NOW + 50_000);
    await t.goTo(SUB);
    await waitFor(() => expect(t.getChat().isGenerating).toBe(true));
    expect(t.getChat().runStartedAt).toBe(subStart);
  });

  it('keeps the original start time when a live chat_status frame arrives before chat.history resolves on return', async () => {
    const t = await setup(MAIN);

    await act(async () => {
      await t.getChat().handleSend('Run deep analysis');
    });
    expect(t.getChat().runStartedAt).toBe(NOW);

    vi.setSystemTime(NOW + 10_000);
    await t.goTo(LINUS);

    // Return at NOW + 35s with chat.history held, and receive a live chat_status frame first.
    vi.setSystemTime(NOW + 35_000);
    t.rooms[MAIN].sessionInfo = { hasActiveRun: true };
    t.hold.reads = true;
    await t.goTo(MAIN);
    await waitFor(() => expect(t.held.length).toBeGreaterThan(0));

    t.emit('chat', { runId: 'client-run-1', sessionKey: MAIN, state: 'status', seq: 4, phase: 'thinking' });
    await waitFor(() => expect(t.getChat().isGenerating).toBe(true));
    expect(t.getChat().runStartedAt).toBe(NOW);

    await t.releaseReads();
    expect(t.getChat().runStartedAt).toBe(NOW);
  });

  it('starts a fresh timer for the next run after a previous run finishes in the background', async () => {
    const t = await setup(MAIN, [
      { key: MAIN, status: 'running', hasActiveRun: true, startedAt: NOW - 60_000 },
    ]);

    await act(async () => {
      await t.getChat().handleSend('First prompt');
    });
    expect(t.getChat().runStartedAt).toBe(NOW);

    await t.goTo(LINUS);

    // MAIN finishes while user is on LINUS; sessions.list still holds the stale row.
    vi.setSystemTime(NOW + 20_000);
    t.emit('chat', {
      runId: 'client-run-1',
      sessionKey: MAIN,
      state: 'final',
      seq: 2,
      stopReason: 'stop',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }], timestamp: NOW + 20_000 },
    });
    t.rooms[MAIN].sessionInfo = { hasActiveRun: false };

    vi.setSystemTime(NOW + 30_000);
    await t.goTo(MAIN);
    expect(t.getChat().isGenerating).toBe(false);
    expect(t.getChat().runStartedAt).toBeNull();

    // A brand-new run at NOW + 35s starts cleanly at NOW + 35s, ignoring the stale sessions.list startedAt.
    vi.setSystemTime(NOW + 35_000);
    t.emit('chat', { runId: 'run-2', sessionKey: MAIN, state: 'status', seq: 1, phase: 'thinking' });
    await waitFor(() => expect(t.getChat().isGenerating).toBe(true));
    expect(t.getChat().runStartedAt).toBe(NOW + 35_000);
  });
});
