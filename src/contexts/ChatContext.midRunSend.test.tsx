/**
 * A message sent while the agent is still answering. The Gateway takes it into the
 * run that is going (OpenClaw steers it in, and the run's own frames carry on) or
 * queues it as the next run. Either way the reply already streaming stays on screen,
 * shows once when it ends, and the run on screen ends with its own frames.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import type { GatewayEvent } from '@/types';
import type { useChat as UseChat } from './ChatContext';

type ChatApi = ReturnType<typeof UseChat>;

const SESSION = 'agent:main:main';
const NOW = 1_700_000_015_000;

function textMessage(text: string, timestamp: number) {
  return { role: 'assistant', content: [{ type: 'text', text }], timestamp };
}

describe('ChatContext send while a run is going', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function setup({
    refuseFirstSend = false,
    refuseSecondSend = false,
    holdFirstAck = false,
    holdSecondAck = false,
    secondAckRunId,
  }: {
    refuseFirstSend?: boolean;
    refuseSecondSend?: boolean;
    holdFirstAck?: boolean;
    holdSecondAck?: boolean;
    secondAckRunId?: string;
  } = {}) {
    let handler: ((msg: GatewayEvent) => void) | null = null;
    let session = SESSION;
    let sends = 0;
    let acknowledgeFirstSend: (() => void) | null = null;
    let acknowledgeSecondSend: (() => void) | null = null;
    const rpcMock = vi.fn(async (method: string) => {
      if (method === 'chat.send') {
        sends += 1;
        if (refuseFirstSend && sends === 1) throw new Error('Not connected');
        if (refuseSecondSend && sends === 2) throw new Error('Not connected');
        const runId = sends === 2 && secondAckRunId ? secondAckRunId : `run-${sends}`;
        const ack = { runId, status: 'started' };
        if (holdFirstAck && sends === 1) {
          return new Promise((resolve) => {
            acknowledgeFirstSend = () => resolve(ack);
          });
        }
        if (holdSecondAck && sends === 2) {
          return new Promise((resolve) => {
            acknowledgeSecondSend = () => resolve(ack);
          });
        }
        return ack;
      }
      if (method === 'chat.history') return { messages: [] };
      return {};
    });
    vi.doMock('./GatewayContext', () => ({
      useGateway: () => ({
        connectionState: 'disconnected',
        rpc: rpcMock,
        subscribe: (h: (msg: GatewayEvent) => void) => {
          handler = h;
          return () => {};
        },
      }),
    }));
    vi.doMock('./SessionContext', () => ({
      useSessionContext: () => ({ currentSession: session, sessions: [] }),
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
    const view = render(<ChatProvider><Consumer /></ChatProvider>);
    await waitFor(() => expect(handler).not.toBeNull());

    const setSession = (next: string) => {
      session = next;
      view.rerender(<ChatProvider><Consumer /></ChatProvider>);
    };
    const emit = (event: string, payload: Record<string, unknown>, seq?: number) => {
      act(() => {
        handler!({ type: 'event', event, payload, ...(seq === undefined ? {} : { seq }) });
      });
    };
    const getChat = () => chat!;
    const send = async (text: string) => {
      await act(async () => {
        await getChat().handleSend(text);
      });
    };
    const historyCalls = () => rpcMock.mock.calls.filter(([method]) => method === 'chat.history').length;
    /** Starts a send the Gateway has not acknowledged yet; the returned function delivers the ack. */
    const sendHeld = (text: string, which: 'first' | 'second' = 'second') => {
      let done: Promise<unknown> = Promise.resolve();
      act(() => {
        done = getChat().handleSend(text);
      });
      return async () => {
        await act(async () => {
          const resolve = which === 'first' ? acknowledgeFirstSend : acknowledgeSecondSend;
          resolve!();
          await done;
        });
      };
    };
    return { emit, getChat, send, sendHeld, historyCalls, setSession };
  }

  const frame = (runId: string, payload: Record<string, unknown>) => ({ sessionKey: SESSION, runId, ...payload });
  const shown = (chat: ChatApi) => chat.messages.map((m) => m.rawText);

  /** The first prompt's reply is streaming when the second prompt goes out. */
  async function replyStreaming(options?: { refuseSecondSend?: boolean }) {
    const harness = await setup(options);
    await harness.send('Write about forests');
    harness.emit('chat', frame('run-1', { state: 'status', seq: 1, phase: 'preparing_workspace' }));
    harness.emit('chat', frame('run-1', { state: 'delta', seq: 2, deltaText: 'Forests absorb', message: textMessage('Forests absorb', NOW) }));
    await waitFor(() => expect(harness.getChat().stream.html).toContain('Forests absorb'));
    await harness.send('Keep it short');
    return harness;
  }

  it('keeps the reply that is streaming on screen when the operator sends mid-run', async () => {
    const { getChat } = await replyStreaming();

    expect(getChat().isGenerating).toBe(true);
    expect(getChat().stream.html).toContain('Forests absorb');
  });

  it('ends the run on screen with its own final when the Gateway steered the message into it', async () => {
    const { emit, getChat } = await replyStreaming();

    emit('chat', frame('run-1', { state: 'delta', seq: 3, deltaText: ' carbon, briefly.' }));
    await waitFor(() => expect(getChat().stream.html).toContain('Forests absorb carbon, briefly.'));
    emit('chat', frame('run-1', { state: 'final', seq: 4, stopReason: 'stop', message: textMessage('Forests absorb carbon, briefly.', NOW + 2000) }));

    // No frame ever names the steered message's own run id: the run on screen is over.
    await waitFor(() => expect(getChat().isGenerating).toBe(false));
    expect(getChat().stream.html).toBe('');
    expect(shown(getChat()).filter((t) => t === 'Forests absorb carbon, briefly.')).toHaveLength(1);
  });

  it('shows the first reply once and then streams the queued run when the Gateway queued the message', async () => {
    const { emit, getChat } = await replyStreaming();

    emit('chat', frame('run-1', { state: 'delta', seq: 3, deltaText: ' carbon dioxide.' }));
    await waitFor(() => expect(getChat().stream.html).toContain('Forests absorb carbon dioxide.'));
    emit('chat', frame('run-1', { state: 'final', seq: 4, stopReason: 'stop', message: textMessage('Forests absorb carbon dioxide.', NOW + 2000) }));
    await waitFor(() => expect(getChat().stream.html).toBe(''));
    expect(shown(getChat()).filter((t) => t === 'Forests absorb carbon dioxide.')).toHaveLength(1);

    emit('chat', frame('run-2', { state: 'status', seq: 1, phase: 'preparing_workspace' }));
    emit('chat', frame('run-2', { state: 'delta', seq: 2, deltaText: 'Trees store carbon.', message: textMessage('Trees store carbon.', NOW + 3000) }));
    await waitFor(() => expect(getChat().stream.html).toContain('Trees store carbon.'));
    expect(getChat().isGenerating).toBe(true);
    expect(getChat().stream.html).not.toContain('Forests absorb');

    emit('chat', frame('run-2', { state: 'final', seq: 3, stopReason: 'stop', message: textMessage('Trees store carbon.', NOW + 4000) }));
    await waitFor(() => expect(getChat().isGenerating).toBe(false));
    expect(getChat().stream.html).toBe('');
    expect(shown(getChat())).toEqual([
      'Write about forests',
      'Keep it short',
      'Forests absorb carbon dioxide.',
      'Trees store carbon.',
    ]);
  });

  it('keeps the run on screen when the message sent mid-run is refused', async () => {
    const { getChat } = await replyStreaming({ refuseSecondSend: true });

    await waitFor(() => expect(getChat().messages.find((m) => m.rawText === 'Keep it short')?.failed).toBe(true));
    expect(getChat().isGenerating).toBe(true);
    expect(getChat().stream.html).toContain('Forests absorb');
  });

  it('puts the acknowledged run on screen when the run before it ended while the ack was on its way', async () => {
    const { emit, getChat, send, sendHeld, historyCalls } = await setup({ holdSecondAck: true });
    await send('Write about forests');
    emit('chat', frame('run-1', { state: 'status', seq: 1, phase: 'preparing_workspace' }), 1);
    emit('chat', frame('run-1', { state: 'delta', seq: 2, deltaText: 'Forests absorb', message: textMessage('Forests absorb', NOW) }), 2);
    await waitFor(() => expect(getChat().stream.html).toContain('Forests absorb'));

    // The second message goes out mid-run; the run it was sent into ends before its ack arrives.
    const acknowledge = sendHeld('Keep it short');
    emit('chat', frame('run-1', { state: 'final', seq: 3, stopReason: 'stop', message: textMessage('Forests absorb carbon.', NOW + 2000) }), 3);
    await waitFor(() => expect(getChat().isGenerating).toBe(false));
    await acknowledge();

    // Nothing else holds the screen, so the run the ack names does.
    expect(getChat().isGenerating).toBe(true);
    expect(getChat().processingStage).toBe('thinking');

    // Its first frame (4) is lost; the frame after it shows the gap and reads history.
    const before = historyCalls();
    emit('chat', frame('run-2', { state: 'delta', seq: 2, deltaText: 'Trees store carbon.', message: textMessage('Trees store carbon.', NOW + 3000) }), 5);
    await waitFor(() => expect(historyCalls()).toBeGreaterThan(before));
  });

  it('does not leak zombie activeRunIdRef when chat_final arrives before chat.send ack', async () => {
    const { emit, getChat, sendHeld, historyCalls } = await setup({ holdFirstAck: true });

    const acknowledge = sendHeld('Quick ping', 'first');
    emit('chat', frame('run-1', { state: 'final', seq: 1, stopReason: 'stop', message: textMessage('Pong.', NOW + 100) }), 1);
    await waitFor(() => expect(getChat().isGenerating).toBe(false));
    await acknowledge();

    expect(getChat().isGenerating).toBe(false);
    expect(getChat().processingStage).toBeNull();
    expect(getChat().messages.find((m) => m.rawText === 'Quick ping')?.pending).toBe(false);

    // If activeRunIdRef had leaked, a frame-gap while idle would falsely trigger recovery.
    const before = historyCalls();
    emit('tick', {}, 3);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    expect(historyCalls()).toBe(before);
  });

  it('does not resurrect a steered run as stuck Thinking when run-1 ends before ack resolves', async () => {
    const { emit, getChat, send, sendHeld } = await setup({ holdSecondAck: true, secondAckRunId: 'run-1' });
    await send('Write about forests');
    emit('chat', frame('run-1', { state: 'delta', seq: 1, deltaText: 'Forests', message: textMessage('Forests', NOW) }), 1);
    await waitFor(() => expect(getChat().stream.html).toContain('Forests'));

    const acknowledge = sendHeld('Keep it short', 'second');
    emit('chat', frame('run-1', { state: 'final', seq: 2, stopReason: 'stop', message: textMessage('Forests absorb carbon.', NOW + 500) }), 2);
    await waitFor(() => expect(getChat().isGenerating).toBe(false));
    await acknowledge();

    expect(getChat().isGenerating).toBe(false);
    expect(getChat().processingStage).toBeNull();
  });

  it('ignores a late chat.send ack after switching rooms', async () => {
    const { emit, getChat, sendHeld, setSession, historyCalls } = await setup({ holdFirstAck: true });

    const acknowledge = sendHeld('Hello room A', 'first');
    act(() => setSession('agent:other:main'));
    await waitFor(() => expect(getChat().isGenerating).toBe(false));
    await acknowledge();

    expect(getChat().isGenerating).toBe(false);
    expect(getChat().processingStage).toBeNull();
    const before = historyCalls();
    emit('tick', {}, 1);
    emit('tick', {}, 3);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    expect(historyCalls()).toBe(before);
  });

  it('clears processingStage when an unrecorded initial send fails', async () => {
    const { getChat, send } = await setup({ refuseFirstSend: true });

    await send('Will fail');

    expect(getChat().isGenerating).toBe(false);
    expect(getChat().runStartedAt).toBeNull();
    expect(getChat().processingStage).toBeNull();
  });
});
