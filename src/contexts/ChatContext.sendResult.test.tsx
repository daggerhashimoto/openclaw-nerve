/**
 * What a send comes to is told to the composer: a message with files whose send the
 * Gateway refuses (an attachment it will not take, say) must not look sent, or the
 * composer would empty and the files be lost. The prompt's own bubble still says "Not sent".
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, act, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import type { GatewayEvent } from '@/types';
import { SESSIONS_STALE_MESSAGE } from '@/features/sessions/staleSessions';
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
    history: (params: Record<string, unknown>) => unknown = () => ({ messages: [] }),
    list: { sessions: unknown[]; sessionsStale?: boolean } = { sessions: [] },
  ) {
    let handler: ((msg: GatewayEvent) => void) | null = null;
    const rpcMock = vi.fn(async (method: string, params?: Record<string, unknown>, options?: unknown) => {
      if (method === 'chat.send') return chatSend(params ?? {}, options);
      if (method === 'chat.history') return history(params ?? {});
      return {};
    });
    vi.doMock('./GatewayContext', () => ({
      useGateway: () => ({
        connectionState,
        rpc: rpcMock,
        subscribe: (h: (msg: GatewayEvent) => void) => { handler = h; return () => {}; },
      }),
    }));
    vi.doMock('./SessionContext', () => ({
      useSessionContext: () => ({ currentSession, ...list }),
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
    const emit = (event: string, payload: Record<string, unknown>) => {
      act(() => { handler!({ type: 'event', event, payload }); });
    };
    const historyReads = () => rpcMock.mock.calls.filter(([method]) => method === 'chat.history');
    // The first load and the read that follows the subscription are done: reads from here on are the send's
    const settled = async () => {
      await waitFor(() => expect(getChatOrNull()?.historyLoaded).toBe(true));
      await waitFor(() => expect(historyReads().length).toBeGreaterThanOrEqual(2));
    };
    const getChatOrNull = () => chat as ChatApi | null;
    return { rpcMock, getChat: () => chat!, emit, historyReads, settled };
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

  it('sends while the rows are from before the line dropped, but stops and resets nothing and says why', async () => {
    // Connected again, the list not read yet: the row still says what was true before.
    const row = { key: SESSION, sessionId: 'old', activeRunIds: ['run-old'], hasActiveRun: true };
    const { getChat, rpcMock, emit, settled } = await setup(
      async () => ({ runId: 'run-1', status: 'started' }), SESSION, 'connected', undefined, { sessions: [row], sessionsStale: true },
    );
    await settled();

    let result: Awaited<ReturnType<ChatApi['handleSend']>>;
    await act(async () => { result = await getChat().handleSend('Hello'); });
    expect(result!).toEqual({ ok: true });
    expect(rpcMock.mock.calls.find(([method]) => method === 'chat.send')?.[1]).toMatchObject({ sessionKey: SESSION, message: 'Hello' });
    expect(getChat().messages.map(msg => [msg.rawText, msg.pending])).toEqual([['Hello', false]]);

    emit('chat', { runId: 'run-1', sessionKey: SESSION, state: 'started', seq: 1 });
    expect(getChat().isGenerating).toBe(true);
    expect(getChat().intervention?.canStop ?? false).toBe(false);
    await act(async () => { await getChat().handleAbort(); });

    act(() => getChat().handleReset());
    await act(async () => { await getChat().confirmReset(); });
    expect(getChat().messages.at(-1)?.rawText).toBe(`Reset failed: ${SESSIONS_STALE_MESSAGE}`);

    const asked = rpcMock.mock.calls.map(([method]) => method);
    for (const method of ['chat.abort', 'sessions.reset']) expect(asked).not.toContain(method);
  });

  it.each(['WebSocket disconnected', 'Disconnected', 'Timeout'])(
    'distinguishes a lost acknowledgement (%s) from a refused send',
    async (lost) => {
      const { getChat } = await setup(async () => { throw new Error(lost); });

      let result: Awaited<ReturnType<ChatApi['handleSend']>>;
      await act(async () => { result = await getChat().handleSend('Hello'); });

      const bubble = getChat().messages.find((m) => m.role === 'user');
      expect(result!).toEqual({ ok: false, error: lost, unconfirmed: true, sendKey: bubble?.tempId });
      expect(bubble).toMatchObject({ pending: false, failed: false, unconfirmed: true });
      expect(getChat().messages.some((m) => m.rawText.startsWith('Send error:'))).toBe(false);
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

  it('keeps a lost send unknown until a later history load confirms its original key', async () => {
    let sendFailed = false;
    let sentKey = '';
    let recorded = false;
    let historyReadsAfterFailure = 0;
    const { getChat, rpcMock, settled } = await setup(
      async (params) => {
        sentKey = String(params.idempotencyKey);
        sendFailed = true;
        throw new Error('WebSocket disconnected');
      },
      SESSION,
      'connected',
      () => {
        if (sendFailed) historyReadsAfterFailure += 1;
        return { messages: recorded ? [recordedPrompt(sentKey)] : [] };
      },
    );
    await settled();
    let result: Awaited<ReturnType<ChatApi['handleSend']>>;
    await act(async () => { result = await getChat().handleSend('Hello'); });

    expect(result!).toEqual({ ok: false, error: 'WebSocket disconnected', unconfirmed: true, sendKey: sentKey });
    const bubble = getChat().messages.find((m) => m.role === 'user');
    expect(bubble?.pending).toBe(false);
    expect(bubble?.failed).toBe(false);
    expect(bubble?.unconfirmed).toBe(true);
    expect(historyReadsAfterFailure).toBe(1);
    recorded = true;
    await act(async () => { await getChat().loadHistory(SESSION); });
    const prompts = getChat().messages.filter((m) => m.role === 'user');
    expect(prompts).toHaveLength(1);
    expect(prompts[0].idempotencyKey).toBe(`${sentKey}:user`);
    expect(prompts[0].unconfirmed).toBeFalsy();
    expect(rpcMock.mock.calls.filter(([method]) => method === 'chat.send')).toHaveLength(1);
  });

  it('keeps a lost send unknown when the reconciliation read cannot answer', async () => {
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

    expect(result!).toEqual({ ok: false, error: 'WebSocket disconnected', unconfirmed: true, sendKey: expect.any(String) });
    expect(getChat().messages.find((m) => m.role === 'user')).toMatchObject({ failed: false, unconfirmed: true });
    expect(getChat().messages.some((m) => m.role === 'system' && m.rawText.startsWith('Send error'))).toBe(false);
  });

  /** The lookup read a lost send makes asks for this many entries; the reads that follow ask for fewer. */
  const LOOKUP_LIMIT = 500;
  const recordedPrompt = (key: string, id = 'u1') => ({
    role: 'user', content: 'Hello', timestamp: Date.now(), idempotencyKey: `${key}:user`, __openclaw: { id, seq: 3 },
  });
  const endingReply = (id = 'a1') => ({
    role: 'assistant', content: [{ type: 'text', text: 'Hi there' }], timestamp: Date.now(), __openclaw: { id, seq: 4, runId: 'run-1', runTerminal: true },
  });
  const over = { key: SESSION, hasActiveRun: false, status: 'done' };
  const lostAnswer = (keep: (key: string) => void) => async (params: Record<string, unknown>) => {
    keep(String(params.idempotencyKey));
    throw new Error('WebSocket disconnected');
  };

  it('settles a recorded send at once when the read reports its run over and holds its reply', async () => {
    let sentKey = '';
    const { getChat, settled, historyReads } = await setup(
      lostAnswer((key) => { sentKey = key; }),
      SESSION,
      'connected',
      () => (sentKey ? { messages: [recordedPrompt(sentKey), endingReply()], sessionInfo: over } : { messages: [] }),
    );
    await settled();
    const readsBefore = historyReads().length;

    let result: Awaited<ReturnType<ChatApi['handleSend']>>;
    await act(async () => { result = await getChat().handleSend('Hello'); });

    expect(result!).toEqual({ ok: true });
    expect(getChat().isGenerating).toBe(false);
    expect(getChat().runStartedAt).toBeNull();
    expect(getChat().messages.some((m) => m.role === 'assistant' && m.rawText === 'Hi there')).toBe(true);
    // The one lookup read settled it
    expect(historyReads().length - readsBefore).toBe(1);
  });

  it('keeps a recorded send\'s run up when the read reports it over without its reply, and settles on a read after', async () => {
    let sentKey = '';
    const { getChat, settled, historyReads } = await setup(
      lostAnswer((key) => { sentKey = key; }),
      SESSION,
      'connected',
      (params) => {
        if (!sentKey) return { messages: [] };
        // The gateway read the transcript, the run finished, then the gateway sampled the run state:
        // the lookup read says it is over without the reply; the reads after hold it.
        const rows = params.limit === LOOKUP_LIMIT ? [recordedPrompt(sentKey)] : [recordedPrompt(sentKey), endingReply()];
        return { messages: rows, sessionInfo: over };
      },
    );
    await settled();
    const readsBefore = historyReads().length;

    let result: Awaited<ReturnType<ChatApi['handleSend']>>;
    await act(async () => { result = await getChat().handleSend('Hello'); });

    expect(result!).toEqual({ ok: true });
    expect(getChat().messages.find((m) => m.role === 'user')?.failed).toBeFalsy();
    // Nothing is settled on that read: the reply would stay missing
    expect(getChat().isGenerating).toBe(true);

    await waitFor(() => {
      expect(getChat().messages.some((m) => m.role === 'assistant' && m.rawText === 'Hi there')).toBe(true);
      expect(getChat().isGenerating).toBe(false);
    }, { timeout: 3000 });
    expect(getChat().runStartedAt).toBeNull();
    expect(getChat().messages.filter((m) => m.role === 'user')).toHaveLength(1);
    expect(historyReads().length - readsBefore).toBeGreaterThan(1);
  });

  it('does not let a lookup read that joins nothing held replace the transcript, and reads back to it', async () => {
    let sentKey = '';
    const earlier = [
      { role: 'user', content: 'Earlier question', timestamp: 1, __openclaw: { id: 'e1', seq: 1 } },
      { role: 'assistant', content: [{ type: 'text', text: 'Earlier answer' }], timestamp: 2, __openclaw: { id: 'e2', seq: 2, runId: 'run-0', runTerminal: true } },
    ];
    const going = { key: SESSION, hasActiveRun: true, status: 'running' };
    const { getChat, settled, historyReads } = await setup(
      lostAnswer((key) => { sentKey = key; }),
      SESSION,
      'connected',
      (params) => {
        if (!sentKey) return { messages: earlier, hasMore: false };
        // The rows before the prompt are big: a size-limited tail holds the prompt alone
        if (params.cursor === 'c1') return { messages: earlier, hasMore: false };
        return { messages: [recordedPrompt(sentKey)], hasMore: true, olderCursor: 'c1', sessionInfo: going };
      },
    );
    await settled();
    expect(getChat().messages.map((m) => m.rawText)).toEqual(['Earlier question', 'Earlier answer']);

    let result: Awaited<ReturnType<ChatApi['handleSend']>>;
    await act(async () => { result = await getChat().handleSend('Hello'); });

    expect(result!).toEqual({ ok: true });
    // The rows held stay: the lookup tail does not start the transcript over
    expect(getChat().messages.map((m) => m.rawText)).toEqual(['Earlier question', 'Earlier answer', 'Hello']);
    expect(getChat().messages.find((m) => m.role === 'user' && m.rawText === 'Hello')?.failed).toBeFalsy();
    expect(getChat().isGenerating).toBe(true);

    // A refresh reads back through the cursor until it joins, and the recorded prompt takes the bubble's place
    await waitFor(() => expect(historyReads().some(([, params]) => (params as { cursor?: string }).cursor === 'c1')).toBe(true));
    await waitFor(() => {
      const rows = getChat().messages;
      expect(rows.map((m) => m.rawText)).toEqual(['Earlier question', 'Earlier answer', 'Hello']);
      expect(rows[2].pending).toBeFalsy();
    });
  });

  it('leaves a run that started while the lookup read was out to its live frames', async () => {
    let sentKey = '';
    let release: (() => void) | null = null;
    const { getChat, settled, emit } = await setup(
      lostAnswer((key) => { sentKey = key; }),
      SESSION,
      'connected',
      (params) => {
        if (!sentKey) return { messages: [] };
        const answer = { messages: [recordedPrompt(sentKey)], sessionInfo: over };
        // The lookup read's snapshot is taken before the run starts
        if (params.limit === LOOKUP_LIMIT) return new Promise((resolve) => { release = () => resolve(answer); });
        return answer;
      },
    );
    await settled();

    let pending: Promise<Awaited<ReturnType<ChatApi['handleSend']>>> | null = null;
    await act(async () => { pending = getChat().handleSend('Hello'); });
    await waitFor(() => expect(release).not.toBeNull());

    // The run starts live while the read is out
    emit('chat', { runId: 'run-live', sessionKey: SESSION, state: 'status', seq: 1, phase: 'preparing_workspace' });
    expect(getChat().isGenerating).toBe(true);
    const startedAt = getChat().runStartedAt;
    expect(startedAt).not.toBeNull();

    let result: Awaited<ReturnType<ChatApi['handleSend']>>;
    await act(async () => { release!(); result = await pending!; });

    // The prompt is confirmed all the same
    expect(result!).toEqual({ ok: true });
    const bubble = getChat().messages.find((m) => m.role === 'user');
    expect(bubble?.pending).toBe(false);
    expect(bubble?.failed).toBe(false);
    expect(getChat().messages.some((m) => m.role === 'system' && m.rawText.startsWith('Send error'))).toBe(false);
    // ...but the read's "over" does not take the live run down
    expect(getChat().isGenerating).toBe(true);
    expect(getChat().runStartedAt).toBe(startedAt);
  });

  it('does not settle the run while a disjoint lookup tail with the reply is waiting for refresh', async () => {
    let sentKey = '';
    let refreshAttempted = false;
    const earlier = [
      { role: 'user', content: 'Earlier question', timestamp: 1, __openclaw: { id: 'e1', seq: 1 } },
      { role: 'assistant', content: [{ type: 'text', text: 'Earlier answer' }], timestamp: 2, __openclaw: { id: 'e2', seq: 2, runId: 'run-0', runTerminal: true } },
    ];
    const reply = { role: 'assistant', content: [{ type: 'text', text: 'Reply in disjoint tail' }], timestamp: 4, __openclaw: { id: 'a-new', seq: 4, runId: 'run-new', runTerminal: true } };
    const { getChat, settled } = await setup(
      lostAnswer((key) => { sentKey = key; }),
      SESSION,
      'connected',
      (params) => {
        if (!sentKey) return { messages: earlier, hasMore: false };
        if (params.limit === LOOKUP_LIMIT) {
          return { messages: [recordedPrompt(sentKey), reply], hasMore: true, olderCursor: 'c1', sessionInfo: over };
        }
        // Fail the first scheduled refresh, then succeed when recovery reads again.
        if (!refreshAttempted) {
          refreshAttempted = true;
          return Promise.reject(new Error('transient refresh failure'));
        }
        return { messages: [...earlier, recordedPrompt(sentKey), reply], hasMore: false, sessionInfo: over };
      },
    );
    await settled();

    let result: Awaited<ReturnType<ChatApi['handleSend']>>;
    await act(async () => { result = await getChat().handleSend('Hello'); });

    expect(result!).toEqual({ ok: true });
    // Even if the initial refresh fails, recovery keeps running and brings the reply on screen before settling.
    await waitFor(() => {
      expect(getChat().messages.map((m) => m.rawText)).toContain('Reply in disjoint tail');
      expect(getChat().isGenerating).toBe(false);
    }, { timeout: 3000 });
  });
});
