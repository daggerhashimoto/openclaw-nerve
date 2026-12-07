/**
 * What a send comes to is told to the composer: a message with files whose send the
 * Gateway refuses (an attachment it will not take, say) must not look sent, or the
 * composer would empty and the files be lost. The prompt's own bubble still says "Not sent".
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, act, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import type { GatewayEvent } from '@/types';
import type { OutgoingUploadPayload } from '@/features/chat/types';
import type { useChat as UseChat } from './ChatContext';

type ChatApi = ReturnType<typeof UseChat>;

const SESSION = 'agent:main:main';

describe('ChatContext handleSend result', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  async function setup(
    chatSend: (params: Record<string, unknown>, options?: unknown) => Promise<unknown>,
    currentSession = SESSION,
    connectionState: 'connected' | 'reconnecting' = 'connected',
    history: () => Record<string, unknown> = () => ({ messages: [] }),
  ) {
    const rpcMock = vi.fn(async (method: string, params?: Record<string, unknown>, options?: unknown) => {
      if (method === 'chat.send') return chatSend(params ?? {}, options);
      if (method === 'chat.history') return history();
      return {};
    });
    vi.doMock('./GatewayContext', () => ({
      useGateway: () => ({
        connectionState,
        rpc: rpcMock,
        subscribe: (handler: (msg: GatewayEvent) => void) => { void handler; return () => {}; },
      }),
    }));
    vi.doMock('./SessionContext', () => ({
      useSessionContext: () => ({ currentSession, sessions: [] }),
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
    render(<ChatProvider><Consumer /></ChatProvider>);
    await waitFor(() => expect(chat).not.toBeNull());
    return { rpcMock, getChat: () => chat! };
  }

  const withFile = (): OutgoingUploadPayload => ({
    descriptors: [{ id: 'a', origin: 'upload', mode: 'gateway_attachment', name: 'report.pdf', mimeType: 'application/pdf', sizeBytes: 8, policy: { forwardToSubagents: false } }],
    manifest: { enabled: true, exposeInlineBase64ToAgent: false, allowSubagentForwarding: false },
    gatewayFiles: [{ descriptorId: 'a', file: new File(['%PDF-1.3'], 'report.pdf', { type: 'application/pdf' }), origin: 'file' }],
  });

  it('says a send the Gateway took was sent, and shows the files as chips at once', async () => {
    const { getChat, rpcMock } = await setup(async () => ({ runId: 'run-1', status: 'started' }));

    let result: Awaited<ReturnType<ChatApi['handleSend']>>;
    await act(async () => { result = await getChat().handleSend('Read it', undefined, withFile()); });

    expect(result!).toEqual({ ok: true });
    const bubble = getChat().messages.find((m) => m.role === 'user');
    expect(bubble?.rawText).toBe('Read it');
    expect(bubble?.uploadAttachments?.map((a) => [a.name, a.mode])).toEqual([['report.pdf', 'gateway_attachment']]);
    const sendCall = rpcMock.mock.calls.find(([method]) => method === 'chat.send')!;
    // The list is empty, as on a new gateway: the send goes to the default agent's main chat, which it creates
    expect((sendCall[1] as { sessionKey: string }).sessionKey).toBe('agent:main:main');
    expect((sendCall[1] as { attachments: unknown[] }).attachments).toHaveLength(1);
    expect((sendCall[2] as { timeoutMs: number }).timeoutMs).toBeGreaterThan(30_000);
  });

  it('says a send the Gateway refused was not sent, with its reason, and marks the prompt "Not sent"', async () => {
    const { getChat } = await setup(async () => { throw new Error('attachments_invalid_name'); });

    let result: Awaited<ReturnType<ChatApi['handleSend']>>;
    await act(async () => { result = await getChat().handleSend('Read it', undefined, withFile()); });

    expect(result!).toEqual({ ok: false, error: 'attachments_invalid_name' });
    await waitFor(() => {
      expect(getChat().messages.find((m) => m.role === 'user')?.failed).toBe(true);
      expect(getChat().messages.some((m) => m.role === 'system' && m.rawText.includes('Send error: attachments_invalid_name'))).toBe(true);
    });
  });

  it('sends nothing while no chat is open yet, and hands the message back without a bubble', async () => {
    const chatSend = vi.fn(async () => ({ runId: 'run-1', status: 'started' }));
    const { getChat, rpcMock } = await setup(chatSend, '');

    let result: Awaited<ReturnType<ChatApi['handleSend']>>;
    await act(async () => { result = await getChat().handleSend('Hello'); });

    expect(result!.ok).toBe(false);
    expect(rpcMock.mock.calls.some(([method]) => method === 'chat.send')).toBe(false);
    expect(getChat().messages.some((m) => m.role === 'user')).toBe(false);
    expect(getChat().isGenerating).toBe(false);
  });

  it('sends nothing while Nerve is reconnecting, and hands the message back without a "Not sent" copy', async () => {
    const chatSend = vi.fn(async () => { throw new Error('Not connected'); });
    const { getChat, rpcMock } = await setup(chatSend, SESSION, 'reconnecting');

    let result: Awaited<ReturnType<ChatApi['handleSend']>>;
    await act(async () => { result = await getChat().handleSend('Hello'); });

    // The composer keeps the draft and says why, as it does for a send the socket could not write
    expect(result!).toEqual({ ok: false, error: 'Not connected' });
    expect(rpcMock.mock.calls.some(([method]) => method === 'chat.send')).toBe(false);
    expect(getChat().messages).toEqual([]);
    expect(getChat().isGenerating).toBe(false);
  });

  it.each(['WebSocket disconnected', 'Disconnected', 'Timeout'])(
    'says a send whose answer was lost (%s) may have gone through, still as a send error',
    async (lost) => {
      const { getChat } = await setup(async () => { throw new Error(lost); });

      let result: Awaited<ReturnType<ChatApi['handleSend']>>;
      await act(async () => { result = await getChat().handleSend('Hello'); });

      expect(result!).toEqual({ ok: false, error: lost, unconfirmed: true });
      const notice = getChat().messages.find((m) => m.role === 'system');
      expect(notice?.rawText).toMatch(/^Send error: /);
      expect(notice?.rawText).toContain('It may have gone through: check the chat before sending it again.');
    },
  );

  it('confirms a send the Gateway recorded when the send answer was lost, without a send error', async () => {
    let sentKey = '';
    let accepted = false;
    const { getChat, rpcMock } = await setup(
      async (params) => {
        // The Gateway took the prompt and recorded it; the answer was lost with the connection.
        sentKey = String(params.idempotencyKey);
        accepted = true;
        throw new Error('WebSocket disconnected');
      },
      SESSION,
      'connected',
      () => (accepted
        ? {
            messages: [{
              role: 'user',
              content: 'Hello',
              timestamp: Date.now(),
              idempotencyKey: `${sentKey}:user`,
              __openclaw: { id: 'u1', seq: 1 },
            }],
            sessionInfo: { key: SESSION, hasActiveRun: true, status: 'running' },
          }
        : { messages: [] }),
    );

    let result: Awaited<ReturnType<ChatApi['handleSend']>>;
    await act(async () => { result = await getChat().handleSend('Hello'); });

    expect(result!).toEqual({ ok: true });
    const bubble = getChat().messages.find((m) => m.role === 'user');
    expect(bubble?.pending).toBeFalsy();
    expect(bubble?.failed).toBeFalsy();
    expect(getChat().messages.some((m) => m.role === 'system' && m.rawText.startsWith('Send error'))).toBe(false);
    // The Gateway has it: the prompt is not sent again.
    expect(rpcMock.mock.calls.filter(([method]) => method === 'chat.send')).toHaveLength(1);
    // The run the read reported is on screen, so its reply has somewhere to land.
    expect(getChat().isGenerating).toBe(true);
  });

  it('marks a lost send failed when the Gateway has no record of it, and reads history first', async () => {
    let sendFailed = false;
    let historyReadsAfterFailure = 0;
    const { getChat } = await setup(
      async () => {
        sendFailed = true;
        throw new Error('WebSocket disconnected');
      },
      SESSION,
      'connected',
      () => {
        if (sendFailed) historyReadsAfterFailure += 1;
        return { messages: [] };
      },
    );

    let result: Awaited<ReturnType<ChatApi['handleSend']>>;
    await act(async () => { result = await getChat().handleSend('Hello'); });

    expect(result!).toEqual({ ok: false, error: 'WebSocket disconnected', unconfirmed: true });
    const bubble = getChat().messages.find((m) => m.role === 'user');
    expect(bubble?.pending).toBe(false);
    expect(bubble?.failed).toBe(true);
    expect(getChat().messages.some((m) => m.role === 'system' && m.rawText.startsWith('Send error'))).toBe(true);
    expect(historyReadsAfterFailure).toBe(1);
  });

  it('keeps a lost send failed when the reconciliation read cannot answer', async () => {
    let sendFailed = false;
    const { getChat } = await setup(
      async () => {
        sendFailed = true;
        throw new Error('WebSocket disconnected');
      },
      SESSION,
      'connected',
      () => {
        if (sendFailed) throw new Error('Not connected');
        return { messages: [] };
      },
    );

    let result: Awaited<ReturnType<ChatApi['handleSend']>>;
    await act(async () => { result = await getChat().handleSend('Hello'); });

    expect(result!).toEqual({ ok: false, error: 'WebSocket disconnected', unconfirmed: true });
    expect(getChat().messages.find((m) => m.role === 'user')?.failed).toBe(true);
    expect(getChat().messages.some((m) => m.role === 'system' && m.rawText.startsWith('Send error'))).toBe(true);
  });
});
