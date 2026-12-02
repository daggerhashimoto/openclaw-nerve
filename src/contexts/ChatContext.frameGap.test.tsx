/**
 * Frame-gap detection after a reconnect.
 *
 * The gateway numbers event frames per client connection, so a new socket
 * starts counting again. The highest number seen on the old socket must not
 * carry over, or a frame the gateway drops for a slow client goes unnoticed
 * until the new counter passes the old high.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import type { GatewayEvent } from '@/types';
import type { useChat as UseChat } from './ChatContext';

type ChatApi = ReturnType<typeof UseChat>;
type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

const SESSION = 'agent:main:main';
const RUN = 'run-1';
const NOW = 1_700_000_015_000;

describe('ChatContext frame gaps after a reconnect', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function setup() {
    let handler: ((msg: GatewayEvent) => void) | null = null;
    const gateway = { connectionState: 'connected' as ConnectionState };
    const rpcMock = vi.fn(async (method: string) => {
      if (method === 'chat.history') return { messages: [] };
      if (method === 'sessions.messages.subscribe') return { subscribed: true, key: SESSION };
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
      useSessionContext: () => ({ currentSession: SESSION, sessions: [] }),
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

    const emit = (event: string, payload: Record<string, unknown>, seq: number) => {
      act(() => {
        handler!({ type: 'event', event, payload, seq });
      });
    };
    const setConnection = (next: ConnectionState) => {
      gateway.connectionState = next;
      view.rerender(tree());
    };
    const historyCalls = () => rpcMock.mock.calls.filter(([method]) => method === 'chat.history').length;
    const runFrame = (payload: Record<string, unknown>) => ({ runId: RUN, sessionKey: SESSION, ...payload });
    const settle = (ms: number) => act(async () => {
      await new Promise((resolve) => setTimeout(resolve, ms));
    });

    /**
     * The old connection got far into its counter, then dropped while idle. On
     * the new connection a run starts at frame 1, which reads history once;
     * this returns the read count after that read is done.
     */
    const reconnectAndStartRun = async () => {
      emit('tick', {}, 500);
      setConnection('reconnecting');
      setConnection('connected');
      await settle(50);
      emit('chat', runFrame({ state: 'status', seq: 1, phase: 'preparing_workspace' }), 1);
      await settle(300);
      emit('chat', runFrame({ state: 'delta', seq: 2, deltaText: 'Hi', message: { role: 'assistant', content: [{ type: 'text', text: 'Hi' }], timestamp: NOW } }), 2);
      await settle(50);
      return historyCalls();
    };

    return { emit, runFrame, settle, historyCalls, reconnectAndStartRun };
  }

  it('recovers history when a frame is missing on the new connection', async () => {
    const { emit, runFrame, historyCalls, reconnectAndStartRun } = await setup();
    const before = await reconnectAndStartRun();

    // The gateway drops frame 3 for this client.
    emit('chat', runFrame({ state: 'delta', seq: 3, deltaText: ' there' }), 4);

    await waitFor(() => expect(historyCalls()).toBeGreaterThan(before));
  });

  it('does not recover history for contiguous frames on the new connection', async () => {
    const { emit, runFrame, settle, historyCalls, reconnectAndStartRun } = await setup();
    const before = await reconnectAndStartRun();

    emit('chat', runFrame({ state: 'delta', seq: 3, deltaText: ' there' }), 3);

    await settle(400);
    expect(historyCalls()).toBe(before);
  });
});
