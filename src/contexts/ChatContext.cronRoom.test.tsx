/**
 * A cron room follows its run live.
 *
 * An isolated cron run reports under its own key, `<cron room>:run:<session>`,
 * not the cron room's key that Nerve opens. OpenClaw 2026.11.12 sends its
 * agent and chat frames to the connection all the same; they belong in the
 * cron's room. The frames below follow what a 2026.11.12 cron run sent.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import type { GatewayEvent } from '@/types';
import type { useChat as UseChat } from './ChatContext';

type ChatApi = ReturnType<typeof UseChat>;
type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

const CRON = 'agent:linus:cron:job-1';
const RUN_KEY = `${CRON}:run:sess-1`;
const MAIN = 'agent:linus:main';
const RUN = 'run-cron-1';
const NOW = 1_700_000_015_000;

const prompt = { role: 'user', content: 'Run the review pass', timestamp: NOW - 1_000, __openclaw: { id: 'c1', seq: 1 } };

describe('ChatContext in a cron room', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function setup(open: string) {
    let handler: ((msg: GatewayEvent) => void) | null = null;
    const gateway = { connectionState: 'connected' as ConnectionState, currentSession: open };
    const history: unknown[] = [prompt];
    const rpcMock = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'chat.history') return { messages: [...history] };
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
      useSessionContext: () => ({ currentSession: gateway.currentSession, sessions: [] }),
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
    render(
      <ChatProvider>
        <Consumer />
      </ChatProvider>,
    );
    await waitFor(() => expect(handler).not.toBeNull());
    await waitFor(() => expect(chat?.historyLoaded).toBe(true));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
    });

    const emit = (event: string, payload: Record<string, unknown>) => {
      act(() => {
        handler!({ type: 'event', event, payload });
      });
    };
    const agent = (sessionKey: string, stream: string, data: Record<string, unknown>) => ({ runId: RUN, sessionKey, agentId: 'linus', stream, data });
    const chatFrame = (sessionKey: string, payload: Record<string, unknown>) => ({ runId: RUN, sessionKey, agentId: 'linus', ...payload });
    const text = (value: string) => ({ role: 'assistant', content: [{ type: 'text', text: value }], timestamp: NOW + 2_000 });

    return { getChat: () => chat!, emit, agent, chatFrame, text, history };
  }

  it("shows the cron's run live: indicator, tools, streamed text and the reply", async () => {
    const t = await setup(CRON);

    t.emit('agent', t.agent(RUN_KEY, 'lifecycle', { phase: 'start' }));
    await waitFor(() => expect(t.getChat().isGenerating).toBe(true));

    t.emit('agent', t.agent(RUN_KEY, 'tool', { phase: 'start', name: 'exec', toolCallId: 'tc-1', args: { command: 'gh pr list' } }));
    await waitFor(() => expect(t.getChat().activityLog.map((e) => e.id)).toEqual(['tc-1']));
    expect(t.getChat().processingStage).toBe('tool_use');

    t.emit('chat', t.chatFrame(RUN_KEY, { state: 'delta', seq: 5, deltaText: 'Checked the open PRs', message: t.text('Checked the open PRs') }));
    await waitFor(() => expect(t.getChat().stream.html).toContain('Checked the open PRs'));

    const reply = { ...t.text('Checked the open PRs; nothing needs a fixer.'), __openclaw: { id: 'c2', seq: 2, runId: RUN, runTerminal: true } };
    t.history.push(reply);
    t.emit('agent', t.agent(RUN_KEY, 'lifecycle', { phase: 'end' }));
    t.emit('chat', t.chatFrame(RUN_KEY, { state: 'final', seq: 6, stopReason: 'stop', message: t.text('Checked the open PRs; nothing needs a fixer.') }));

    await waitFor(() => expect(t.getChat().isGenerating).toBe(false));
    await waitFor(() => expect(t.getChat().messages.map((m) => m.rawText)).toEqual(['Run the review pass', 'Checked the open PRs; nothing needs a fixer.']));
  });

  it("leaves another cron's run out of the room", async () => {
    const t = await setup(CRON);
    t.emit('agent', t.agent('agent:linus:cron:job-2:run:sess-9', 'lifecycle', { phase: 'start' }));
    t.emit('chat', t.chatFrame('agent:linus:cron:job-2:run:sess-9', { state: 'delta', seq: 2, deltaText: 'Other job', message: t.text('Other job') }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });

    expect(t.getChat().isGenerating).toBe(false);
    expect(t.getChat().stream.html).toBe('');
  });

  it("leaves the cron's run out of the agent's main room", async () => {
    const t = await setup(MAIN);
    t.emit('agent', t.agent(RUN_KEY, 'lifecycle', { phase: 'start' }));
    t.emit('chat', t.chatFrame(RUN_KEY, { state: 'delta', seq: 2, deltaText: 'Cron text', message: t.text('Cron text') }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });

    expect(t.getChat().isGenerating).toBe(false);
    expect(t.getChat().stream.html).toBe('');
  });

  it("still shows the run in a room opened on the run's own key", async () => {
    const t = await setup(RUN_KEY);
    t.emit('agent', t.agent(RUN_KEY, 'lifecycle', { phase: 'start' }));
    await waitFor(() => expect(t.getChat().isGenerating).toBe(true));
  });
});
