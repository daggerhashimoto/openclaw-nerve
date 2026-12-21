/**
 * A turn that ends in a gateway error must say so in the chat. When an agent
 * waits on ask_user, OpenClaw reads a plain chat message as the answer; a
 * message that does not answer every question is rejected with a chat `error`
 * frame whose errorMessage tells the operator what to do. History holds no row
 * for it, so before this the reason vanished and the message looked ignored.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import type { GatewayEvent } from '@/types';
import type { useChat as UseChat } from './ChatContext';
import { chatErrorText } from '@/features/chat/operations/chatError';

type ChatApi = ReturnType<typeof UseChat>;

const SESSION = 'agent:lifestyle:main';
const RUN = 'run-answer';
const NOW = 1_700_000_015_000;
const REJECTION = "The answer was not accepted: question 'glance_job' requires an answer. The question is still open, so reply again and answer every question by number or question id.";

describe('ChatContext gateway errors', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function setup(history: unknown[] = []) {
    let handler: ((msg: GatewayEvent) => void) | null = null;
    let session = SESSION;
    const rpcMock = vi.fn(async (method: string) => {
      if (method === 'chat.send') return { runId: RUN, status: 'started' };
      if (method === 'chat.history') return { messages: history };
      return {};
    });
    vi.doMock('./GatewayContext', () => ({
      useGateway: () => ({
        connectionState: 'disconnected',
        rpc: rpcMock,
        subscribe: (h: (msg: GatewayEvent) => void) => { handler = h; return () => {}; },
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
      useEffect(() => { chat = value; }, [value]);
      return null;
    }
    const view = render(<ChatProvider><Consumer /></ChatProvider>);
    await waitFor(() => expect(handler).not.toBeNull());
    const emit = (event: string, payload: Record<string, unknown>) => {
      act(() => { handler!({ type: 'event', event, payload }); });
    };
    const setSession = (next: string) => {
      session = next;
      view.rerender(<ChatProvider><Consumer /></ChatProvider>);
    };
    return { emit, getChat: () => chat!, setSession };
  }

  it('shows the rejection of a plain-text answer as an error line in the chat', async () => {
    const { emit, getChat } = await setup();
    await act(() => getChat().handleSend('Mornings'));
    emit('chat', { sessionKey: SESSION, runId: RUN, state: 'error', errorMessage: REJECTION });

    await waitFor(() => {
      const notice = getChat().messages.find((m) => m.role === 'system' && m.rawText.includes('not accepted'));
      expect(notice).toBeDefined();
      // A system line, not a failed prompt: no "Not sent" marker; its "Error:" opening lights it red.
      expect(notice?.failed).toBeUndefined();
      expect(notice?.rawText).toBe(`Error: ${REJECTION}`);
    });
    expect(getChat().isGenerating).toBe(false);
  });

  it('shows a repeated error frame once', async () => {
    const { emit, getChat } = await setup();
    await act(() => getChat().handleSend('Mornings'));
    emit('chat', { sessionKey: SESSION, runId: RUN, state: 'error', errorMessage: REJECTION });
    emit('chat', { sessionKey: SESSION, runId: RUN, state: 'error', errorMessage: REJECTION });
    await waitFor(() => expect(getChat().messages.some((m) => m.rawText.includes('not accepted'))).toBe(true));
    expect(getChat().messages.filter((m) => m.rawText.includes('not accepted'))).toHaveLength(1);
  });

  it('adds nothing for an error frame without words, or for another session', async () => {
    const { emit, getChat } = await setup();
    emit('chat', { sessionKey: SESSION, runId: 'r2', state: 'error' });
    emit('chat', { sessionKey: 'agent:main:main', runId: 'r3', state: 'error', errorMessage: 'boom' });
    expect(getChat().messages.filter((m) => m.role === 'system')).toHaveLength(0);
  });

  it('clears noticedErrorRunsRef on session switch so a reused run id is not suppressed', async () => {
    const { emit, getChat, setSession } = await setup();
    emit('chat', { sessionKey: SESSION, runId: RUN, state: 'error', errorMessage: REJECTION });
    await waitFor(() => expect(getChat().messages.some((m) => m.rawText.includes('not accepted'))).toBe(true));

    const otherSession = 'agent:other:main';
    act(() => setSession(otherSession));
    await waitFor(() => expect(getChat().messages).toHaveLength(0));

    emit('chat', { sessionKey: otherSession, runId: RUN, state: 'error', errorMessage: REJECTION });
    await waitFor(() => expect(getChat().messages.some((m) => m.rawText.includes('not accepted'))).toBe(true));
  });
});

describe('chatErrorText', () => {
  it('prefixes the reason so the line reads as a failure, once', () => {
    expect(chatErrorText({ errorMessage: 'rate limited' })).toBe('Error: rate limited');
    expect(chatErrorText({ errorMessage: 'Error: rate limited' })).toBe('Error: rate limited');
    expect(chatErrorText({ error: 'boom' })).toBe('Error: boom');
    expect(chatErrorText({ errorMessage: '   ' })).toBe('');
    expect(chatErrorText({})).toBe('');
  });
});
