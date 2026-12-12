/**
 * The history poll of an active sub-agent session rebuilds the transcript from
 * history every few seconds; a prompt not sent yet must survive it, and must not
 * hide changes to the rows history gave. A sub-agent the session list reports as
 * finished is not read again, and the poll reads a short page.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act } from '@testing-library/react';
import { useEffect } from 'react';
import type { useChat as UseChat } from './ChatContext';

type ChatApi = ReturnType<typeof UseChat>;

const SESSION = 'agent:main:subagent:research';
const NOW = 1_700_000_015_000;
/** The row sessions.list gives a sub-agent with a run going: `status` and `hasActiveRun`, no `state`. */
const RUNNING_ROW = { sessionKey: SESSION, status: 'running', hasActiveRun: true };

describe('ChatContext sub-agent history poll', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date', 'setInterval'] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const settle = () => act(async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });

  it.each([
    { error: 'attachments_invalid_name', failed: true, unconfirmed: false },
    { error: 'Disconnected', failed: false, unconfirmed: true },
  ])('keeps the prompt state after $error while showing revised history', async ({ error, failed, unconfirmed }) => {
    const history: Array<Record<string, unknown>> = [
      { role: 'assistant', content: 'Working on the brief.', timestamp: NOW - 60_000, __openclaw: { id: 'e1' } },
    ];
    const rpcMock = vi.fn(async (method: string) => {
      if (method === 'chat.send') throw new Error(error);
      if (method === 'chat.history') return { messages: history };
      return {};
    });
    vi.doMock('./GatewayContext', () => ({
      useGateway: () => ({ connectionState: 'connected', rpc: rpcMock, subscribe: vi.fn(() => () => {}) }),
    }));
    vi.doMock('./SessionContext', () => ({
      useSessionContext: () => ({ currentSession: SESSION, sessions: [RUNNING_ROW] }),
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
    render(<ChatProvider><Consumer /></ChatProvider>);
    await settle();
    expect(chat!.messages.map((m) => m.rawText)).toEqual(['Working on the brief.']);

    await act(async () => {
      await chat!.handleSend('Add the sources');
    });
    const rows = () => chat!.messages.filter((m) => m.role !== 'system')
      .map((m) => [m.rawText, Boolean(m.failed), Boolean(m.unconfirmed)]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    await settle();
    expect(rows()).toEqual([['Working on the brief.', false, false], ['Add the sources', failed, unconfirmed]]);

    // History revises its last row without adding one.
    history[0] = { ...history[0], content: 'Brief done.' };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    await settle();
    expect(rows()).toEqual([['Brief done.', false, false], ['Add the sources', failed, unconfirmed]]);
    expect(rpcMock.mock.calls.filter(([method]) => method === 'chat.send')).toHaveLength(1);
  });

  /** Mounts the provider on the sub-agent room with `sessions` as the list; returns the history reads made so far. */
  async function openRoom(sessions: Array<Record<string, unknown>>) {
    const reads: Array<Record<string, unknown>> = [];
    const rpcMock = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'chat.history') {
        reads.push(params ?? {});
        return { messages: [{ role: 'assistant', content: 'Brief done.', timestamp: NOW - 60_000, __openclaw: { id: 'e1' } }] };
      }
      return {};
    });
    vi.doMock('./GatewayContext', () => ({
      useGateway: () => ({ connectionState: 'connected', rpc: rpcMock, subscribe: vi.fn(() => () => {}) }),
    }));
    vi.doMock('./SessionContext', () => ({
      useSessionContext: () => ({ currentSession: SESSION, sessions }),
    }));
    vi.doMock('./SettingsContext', () => ({
      useSettings: () => ({ soundEnabled: false, speak: vi.fn() }),
    }));
    const { ChatProvider } = await import('./ChatContext');
    render(<ChatProvider><div /></ChatProvider>);
    await settle();
    return reads;
  }

  it('does not read a finished sub-agent again while it stays open', async () => {
    const reads = await openRoom([{ sessionKey: SESSION, status: 'done', hasActiveRun: false }]);
    const opening = reads.length;
    expect(opening).toBeGreaterThan(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    await settle();
    expect(reads.length).toBe(opening);
  });

  it('does not read a sub-agent again whose row kept the final of its last run', async () => {
    const reads = await openRoom([{ sessionKey: SESSION, state: 'final' }]);
    const opening = reads.length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    await settle();
    expect(reads.length).toBe(opening);
  });

  it('keeps reading a running sub-agent, a short page each time', async () => {
    const reads = await openRoom([RUNNING_ROW]);
    const opening = reads.length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(9_000);
    });
    await settle();
    const polls = reads.slice(opening);
    expect(polls.length).toBe(3);
    expect(polls.every((params) => params.limit === 100)).toBe(true);
  });
});
