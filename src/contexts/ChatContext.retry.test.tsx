/**
 * A model provider that fails or hangs: what the chat says meanwhile, and sending the message again.
 * The frames come in the order a real gateway sent them (see fixtures/failingRun).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import { useEffect } from 'react';
import { failingRun } from '@/test/fixtures/failingRun';
import type { OutgoingUploadPayload } from '@/features/chat/types';
import type { GatewayEvent, Session } from '@/types';
import type { useChat as UseChat } from './ChatContext';

type ChatApi = ReturnType<typeof UseChat>;
const ROOM = 'agent:ben:main';
const FAILURE = 'The AI service is having trouble. Please try again in a moment.';

describe('a failing model provider', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(1_797_959_326_000);
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  async function setup() {
    let handler: ((msg: GatewayEvent) => void) | null = null;
    const state = {
      room: ROOM, connectionState: 'connected' as string, viewerEpoch: 0, sessions: [{ key: ROOM, sessionId: 's' }] as Session[], sessionsStale: false,
      history: { messages: [] as unknown[] } as Record<string, unknown>, refuse: null as string | null,
    };
    const rpc = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'chat.history') return structuredClone(state.history);
      if (method === 'chat.send' && state.refuse) throw new Error(state.refuse);
      return method === 'chat.send' ? { runId: params?.idempotencyKey, status: 'started' } : {};
    });
    const subscribe = (h: (msg: GatewayEvent) => void) => { handler = h; return () => {}; };
    vi.doMock('./GatewayContext', () => ({ useGateway: () => ({ connectionState: state.connectionState, viewerEpoch: state.viewerEpoch, rpc, subscribe }) }));
    vi.doMock('./SessionContext', () => ({ useSessionContext: () => ({ currentSession: state.room, sessions: state.sessions, sessionsStale: state.sessionsStale }) }));
    vi.doMock('./SettingsContext', () => ({ useSettings: () => ({ soundEnabled: false, speak: vi.fn() }) }));
    const { ChatProvider, useChat } = await import('./ChatContext');
    let chat: ChatApi | null = null;
    const stages: string[] = [];
    function Consumer() {
      const value = useChat();
      useEffect(() => { chat = value; stages.push(String(value.processingStage)); }, [value]);
      return null;
    }
    const tree = () => <ChatProvider><Consumer /></ChatProvider>;
    const view = render(tree());
    const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    await pass(1_000);
    const emit = (...frames: GatewayEvent[]) => act(() => { for (const frame of frames) handler!(frame); });
    const get = () => chat!;
    const sends = () => rpc.mock.calls.filter(([method]) => method === 'chat.send').map(([, params]) => params!);
    // Files are read on timers, so the clock runs until the answer is there.
    const settle = async <T,>(start: () => Promise<T>): Promise<T> => {
      let result: { value: T } | null = null;
      await act(async () => {
        void start().then(value => { result = { value }; });
        for (let i = 0; i < 100 && !result; ++i) await vi.advanceTimersByTimeAsync(5);
      });
      return result!.value;
    };
    const again = (withoutMissing?: boolean) => settle(() => get().failedTurn!.send(withoutMissing));
    const send = async (...args: Parameters<ChatApi['handleSend']>) => {
      await settle(() => get().handleSend(...args));
      return failingRun(ROOM, String(sends().at(-1)!.idempotencyKey), 'gateway-run');
    };
    const fail = async (run: ReturnType<typeof failingRun>) => { emit(...run.fail(FAILURE)); await pass(1_000); };
    const set = async (next: Partial<typeof state>) => { Object.assign(state, next); await act(async () => { view.rerender(tree()); }); };
    return { get, emit, pass, send, sends, again, fail, set, state, stages, rpc };
  }

  it('says what the gateway says while it waits, never "Writing", and drops it with the next real frame', async () => {
    const { get, emit, pass, send, stages } = await setup();
    const run = await send('stub:fail 500');
    emit(...run.attempt());
    expect(get()).toMatchObject({ processingStage: 'thinking', retry: null });
    stages.length = 0;
    for (const [n, delay] of [[1, 978], [2, 2_000], [3, 6_000]] as const) {
      emit(...run.wait(n, delay));
      const retry = { message: `Provider temporarily unavailable. Retrying in ${Math.ceil(delay / 1000)}s (${n}/8).`, retryAt: Date.now() + delay };
      expect(get().retry).toMatchObject(retry);
      await pass(delay);
      emit(run.clear());
      expect(get().retry).toMatchObject(retry);
      emit(...run.attempt());
      expect(get().retry).toBeNull();
    }
    expect(new Set(stages)).toEqual(new Set(['thinking']));
    emit(...run.wait(4, 5_000), ...run.write('Here it is'));
    expect(get()).toMatchObject({ processingStage: 'streaming', retry: null });
  });

  it('takes the words back when an attempt that had written some failed', async () => {
    const { get, emit, pass, send } = await setup();
    const run = await send('Hello');
    emit(...run.attempt(), ...run.write('Half a sen'));
    await pass(100);
    expect(get().processingStage).toBe('streaming');
    emit(...run.wait(1, 1_000));
    expect(get()).toMatchObject({ processingStage: 'thinking', retry: { message: expect.stringContaining('Retrying in 1s') } });
  });

  it('says so from the chat frames alone, on a connection that gets no others', async () => {
    const { get, emit, send } = await setup();
    const run = await send('Hello');
    emit(...run.attempt(), run.write('Half a sen')[1]);
    expect(get().processingStage).toBe('streaming');
    emit(run.wait(1, 4_000)[1]);
    expect(get()).toMatchObject({ processingStage: 'thinking', retry: { message: 'Provider temporarily unavailable. Retrying in 4s (1/8).' } });
    // An empty append while a tool runs is no writing either.
    emit(...run.attempt());
    emit({ type: 'event', event: 'agent', payload: { runId: 'gateway-run', sessionKey: ROOM, stream: 'tool', data: { phase: 'start', name: 'exec', toolCallId: 't1' } } });
    emit({ type: 'event', event: 'chat', payload: { runId: (run.final('')[0].payload as { runId: string }).runId, sessionKey: ROOM, seq: 99, state: 'delta', deltaText: '' } });
    expect(get().processingStage).toBe('tool_use');
  });

  it('shows the wait in a room opened during it, from the run’s snapshot', async () => {
    const { get, set, pass, state } = await setup();
    const run = failingRun(ROOM, 'other-tab');
    const wait = run.snapshotEvent(5, 40_000);
    await set({ connectionState: 'reconnecting' });
    state.history = { messages: [], sessionInfo: { hasActiveRun: true }, inFlightRun: { runId: 'other-tab', text: '', startedAt: Date.now(), events: [wait] } };
    await set({ connectionState: 'connected' });
    await pass(1_000);
    expect(get()).toMatchObject({ isGenerating: true, processingStage: 'thinking', retry: { message: 'Provider temporarily unavailable. Retrying in 40s (5/8).', retryAt: wait.data.retryAt } });
    // The gateway tried again and says so in the next snapshot, with no frame in between.
    await pass(40_000);
    state.history = { ...state.history, inFlightRun: { runId: 'other-tab', text: '', startedAt: Date.now(), events: [{ stream: 'run_status', ts: Date.now(), data: { phase: 'starting_model' } }] } };
    await pass(11_000);
    expect(get().retry).toBeNull();
  });

  it('keeps the time of the last real frame while the model hangs, whatever the repairs do', async () => {
    const { get, emit, pass, send, state, rpc } = await setup();
    const run = await send('stub:hang');
    emit(...run.attempt());
    const last = Date.now();
    state.history = { messages: [], sessionInfo: { hasActiveRun: true }, inFlightRun: { runId: 'gateway-run', text: '', startedAt: last, events: [] } };
    const reads = () => rpc.mock.calls.filter(([method]) => method === 'chat.history').length;
    const before = reads();
    await pass(60_000);
    // The run was read again and again, and every read found it going.
    expect(reads()).toBeGreaterThan(before + 3);
    expect(get()).toMatchObject({ isGenerating: true, lastEventTimestamp: last });
    emit(run.clear());
    expect(get().lastEventTimestamp).toBe(last);
    emit(...run.write('At last'));
    expect(get().lastEventTimestamp).toBe(Date.now());
  });

  it('counts a run no frame reaches from the last read that brought something new', async () => {
    const { get, set, pass, state } = await setup();
    await set({ connectionState: 'reconnecting' });
    const snapshot = (text: string) => ({ messages: [], sessionInfo: { hasActiveRun: true }, inFlightRun: { runId: 'cron-run', text, startedAt: Date.now() - 5_000, events: [] } });
    state.history = snapshot('One');
    await set({ connectionState: 'connected' });
    await pass(1_000);
    const opened = get().lastEventTimestamp;
    expect(opened).toBeGreaterThan(0);
    await pass(25_000);
    expect(get().lastEventTimestamp).toBe(opened);
    state.history = snapshot('One two');
    await pass(12_000);
    expect(get().lastEventTimestamp).toBeGreaterThan(opened + 20_000);
  });

  describe('Try again', () => {
    const file = () => new File(['%PDF-1.3'], 'report.pdf', { type: 'application/pdf' });
    const withFile = (files: File[] = [file()]): OutgoingUploadPayload => ({
      descriptors: files.map((item, i) => ({ id: `f${i}`, origin: 'upload', mode: 'gateway_attachment', name: item.name, mimeType: item.type, sizeBytes: item.size, policy: { forwardToSubagents: false } })),
      manifest: { enabled: true, exposeInlineBase64ToAgent: false, allowSubagentForwarding: false },
      gatewayFiles: files.map((item, i) => ({ descriptorId: `f${i}`, file: item, origin: 'file' })),
    });

    it('sends the same message with its files as a new turn', async () => {
      const kit = await setup();
      const run = await kit.send('Read this', undefined, withFile());
      expect(kit.get().failedTurn).toBeNull();
      kit.emit(...run.attempt());
      await kit.fail(run);
      expect(kit.get().messages.at(-1)).toMatchObject({ role: 'system', rawText: `Error: ${FAILURE}` });
      expect(kit.get().failedTurn).not.toBeNull();

      expect(await kit.again()).toEqual({ ok: true });
      const [first, second] = kit.sends();
      expect(second).toMatchObject({ sessionKey: ROOM, message: 'Read this', attachments: first.attachments });
      expect(second.attachments).toHaveLength(1);
      expect(second.idempotencyKey).not.toBe(first.idempotencyKey);
      expect(kit.get()).toMatchObject({ isGenerating: true, failedTurn: null });
      expect(kit.get().messages.filter(msg => msg.role === 'user')).toHaveLength(2);
    });

    it('says which file is gone before anything goes out, and sends the rest only when asked', async () => {
      const kit = await setup();
      const gone = file();
      // The file was moved on disk after it was sent: reading it again fails.
      const unreadable = new Blob(['x']);
      gone.slice = () => unreadable;
      const read = FileReader.prototype.readAsArrayBuffer;
      vi.spyOn(FileReader.prototype, 'readAsArrayBuffer').mockImplementation(function (this: FileReader, blob: Blob) {
        if (blob === unreadable) queueMicrotask(() => this.onerror?.(new ProgressEvent('error') as ProgressEvent<FileReader>));
        else read.call(this, blob);
      });
      const run = await kit.send('Read these', undefined, withFile([gone, new File(['a'], 'notes.txt', { type: 'text/plain' })]));
      await kit.fail(run);
      expect(await kit.again()).toEqual({ ok: false, missing: ['report.pdf'], rest: true });
      expect(kit.sends()).toHaveLength(1);
      expect(await kit.again(true)).toEqual({ ok: true });
      expect(kit.sends()[1]).toMatchObject({ message: 'Read these', attachments: [expect.objectContaining({ fileName: 'notes.txt' })] });
    });

    it('goes by the send key when history replaces the rows while the files are read, and stops when something else came', async () => {
      const kit = await setup();
      const run = await kit.send('Read this', undefined, withFile());
      await kit.fail(run);
      const key = String(kit.sends()[0].idempotencyKey);
      const recorded = [
        { role: 'user', content: 'Read this', timestamp: Date.now() - 1_000, idempotencyKey: `${key}:user`, __openclaw: { id: 'p1', seq: 1 } },
        { role: 'assistant', content: [{ type: 'text', text: FAILURE }], stopReason: 'error', timestamp: Date.now(), __openclaw: { id: 'a1', seq: 2 } },
      ];
      kit.state.history = { messages: recorded };
      const other = { type: 'event', event: 'session.message', payload: { sessionKey: ROOM, message: { role: 'user', content: 'x' } } } as GatewayEvent;
      kit.emit(other);
      await kit.pass(400);
      expect(kit.get().messages.find(msg => msg.role === 'user')?.idempotencyKey).toBe(`${key}:user`);
      const offer = kit.get().failedTurn!;
      expect(offer).not.toBeNull();
      // Another device writes while this one still has the old offer in hand.
      kit.state.history = { messages: [...recorded, { role: 'user', content: 'Never mind', timestamp: Date.now(), idempotencyKey: 'other:user', __openclaw: { id: 'p2', seq: 3 } }] };
      kit.emit(other);
      await kit.pass(400);
      expect(kit.get().failedTurn).toBeNull();
      await act(async () => { expect(await offer.send()).toEqual({ ok: false, error: 'The chat has moved on.' }); });
      expect(kit.sends()).toHaveLength(1);
      kit.state.history = { messages: recorded };
    });

    it.each(['replay', 'other run fails', 'unidentified run fails'])('recovers the exact failed prompt from a keyed terminal error: %s', async (next) => {
      const kit = await setup();
      await kit.send('Read the report');
      const key = String(kit.sends()[0].idempotencyKey);
      const messages = [
        { role: 'user', content: 'Read the report', timestamp: Date.now(), idempotencyKey: `${key}:user`, __openclaw: { id: 'p1', seq: 1 } },
        { role: 'assistant', content: FAILURE, stopReason: 'error', timestamp: Date.now(), __openclaw: { id: 'a1', seq: 2, runId: key, runTerminal: true } },
      ];
      await kit.set({ room: 'agent:ada:main' });
      await kit.set({ history: { messages }, room: ROOM });
      await kit.pass(400);
      const offer = kit.get().failedTurn!;
      expect(offer).toMatchObject({ sessionKey: ROOM, key });
      if (next === 'replay') {
        await kit.again();
        expect(kit.sends()[1]).toMatchObject({ sessionKey: ROOM, message: 'Read the report' });
      } else {
        // The newer error has the same words and no prompt in the transcript.
        const runId = next === 'other run fails' ? 'other' : undefined;
        kit.emit({ type: 'event', event: 'chat', payload: { sessionKey: ROOM, runId, state: 'error', errorMessage: FAILURE } });
        expect(kit.get().failedTurn).toBeNull();
        expect((await offer.send()).ok).toBe(false);
        expect(kit.sends()).toHaveLength(1);
      }
    });

    it.each(['other', undefined])('takes back an offer known only from history when another run fails (%s)', async (runId) => {
      const kit = await setup();
      kit.state.history = { messages: [
        { role: 'user', content: 'Send the invoice', timestamp: Date.now() - 1_000, idempotencyKey: 'elsewhere:user', __openclaw: { id: 'p1', seq: 1 } },
        { role: 'assistant', content: FAILURE, stopReason: 'error', timestamp: Date.now(), __openclaw: { id: 'a1', seq: 2, runId: 'elsewhere', runTerminal: true } },
      ] };
      await kit.set({ room: 'agent:ada:main' });
      await kit.set({ room: ROOM });
      await kit.pass(400);
      const offer = kit.get().failedTurn!;
      expect(offer).toMatchObject({ sessionKey: ROOM, key: 'elsewhere' });
      kit.emit({ type: 'event', event: 'chat', payload: { sessionKey: ROOM, runId, state: 'error', errorMessage: FAILURE } });
      expect(kit.get().failedTurn).toBeNull();
      expect((await offer.send()).ok).toBe(false);
      expect(kit.sends()).toHaveLength(0);
    });

    it('consumes the offer only once when both Retry and Try again are pressed', async () => {
      const kit = await setup();
      await kit.fail(await kit.send('Read this', undefined, withFile()));
      const offer = kit.get().failedTurn!;
      await act(async () => {
        const both = Promise.all([offer.send(), offer.send()]);
        await vi.advanceTimersByTimeAsync(500);
        expect((await both).filter(reply => reply.ok)).toHaveLength(1);
      });
      expect(kit.sends()).toHaveLength(2);
    });

    it('revokes a held retry on disconnect, session replacement, a switch or another failed run', async () => {
      const kit = await setup();
      await kit.fail(await kit.send('Read this'));
      const offer = kit.get().failedTurn!;
      await kit.set({ connectionState: 'reconnecting' });
      expect((await offer.send()).ok).toBe(false);
      await kit.set({ connectionState: 'connected', sessions: [{ key: ROOM, sessionId: 'new' }] });
      expect(kit.get().failedTurn).toBeNull();
      expect((await offer.send()).ok).toBe(false);
      await kit.set({ room: 'agent:ada:main' });
      expect((await offer.send()).ok).toBe(false);
      await kit.set({ room: ROOM, sessions: [{ key: ROOM, sessionId: 's' }] });
      await kit.fail(failingRun(ROOM, 'other'));
      expect(kit.get().failedTurn).toBeNull();
      expect((await offer.send()).ok).toBe(false);
      expect(kit.sends()).toHaveLength(1);
    });

    it('sends nothing when a run starts while the files are read', async () => {
      const kit = await setup();
      const run = await kit.send('Read this', undefined, withFile());
      await kit.fail(run);
      const offer = kit.get().failedTurn!;
      let result: unknown;
      act(() => { void offer.send().then(value => { result = value; }); });
      kit.emit(...failingRun(ROOM, 'from-another-tab').attempt());
      await kit.pass(500);
      expect(result).toEqual({ ok: false, error: 'The chat has moved on.' });
      expect(kit.sends()).toHaveLength(1);
    });

    it('is not offered for a run the operator stopped, whatever it ends in', async () => {
      const kit = await setup();
      await kit.set({ sessions: [] });
      const run = await kit.send('Hello');
      kit.emit(...run.attempt());
      expect(kit.get().intervention?.canStop).toBe(true);
      await act(async () => { await kit.get().handleAbort(); });
      await kit.fail(run);
      expect(kit.get().messages.at(-1)?.rawText).toContain(FAILURE);
      expect(kit.get().failedTurn).toBeNull();
    });

    it('says that you stopped it, once per press', async () => {
      const kit = await setup();
      await kit.set({ sessions: [] });
      const run = await kit.send('Hello');
      kit.emit(...run.attempt());
      await act(async () => { await kit.get().handleAbort(); });
      kit.emit(...run.abort());
      await kit.pass(100);
      expect(kit.get().messages.at(-1)).toMatchObject({ rawText: 'You stopped it', stopped: 'you' });
      const next = await kit.send('Again');
      kit.emit(...next.attempt(), ...next.abort());
      await kit.pass(100);
      expect(kit.get().messages.at(-1)).toMatchObject({ rawText: 'Stopped', stopped: 'elsewhere' });
    });

    it('is not offered while something runs, on an older turn or with the line down', async () => {
      const kit = await setup();
      await kit.fail(await kit.send('Hello'));
      const offered = () => kit.get().failedTurn !== null;
      expect(offered()).toBe(true);
      await kit.set({ sessions: [{ key: ROOM, sessionId: 's', hasActiveRun: true, status: 'running' }] });
      expect(offered()).toBe(false);
      await kit.set({ sessions: [{ key: ROOM, sessionId: 's', sendDisabledReason: 'read only' }] });
      expect(offered()).toBe(false);
      await kit.set({ sessions: [{ key: ROOM, sessionId: 's' }], sessionsStale: true });
      expect(offered()).toBe(false);
      await kit.set({ sessionsStale: false, connectionState: 'reconnecting' });
      expect(offered()).toBe(false);
      await kit.set({ connectionState: 'connected' });
      expect(offered()).toBe(true);

      const next = await kit.send('Something else');
      expect(offered()).toBe(false);
      kit.emit(...next.final('Done.'));
      await kit.pass(100);
      expect(kit.get().isGenerating).toBe(false);
      expect(offered()).toBe(false);
    });

    it("is not offered for a message this tab did not send, though the transcript gives it a key as well", async () => {
      const kit = await setup();
      const recorded = (text: string, provenance?: object) => ({ role: 'user', content: text, timestamp: Date.now(), idempotencyKey: 'recorder-1:user', ...(provenance ? { provenance } : {}), __openclaw: { id: 'p1', seq: 1 } });
      for (const row of [recorded('From a group chat', { kind: 'external_user', sourceChannel: 'telegram' }), recorded('The task of a subagent')]) {
        kit.state.history = { messages: [row] };
        kit.emit({ type: 'event', event: 'session.message', payload: { sessionKey: ROOM, message: { role: 'user', content: 'x' } } } as GatewayEvent);
        await kit.pass(400);
        await kit.fail(failingRun(ROOM, `run-of-${row.content.length}`));
        expect(kit.get().messages.some(msg => msg.rawText.includes(row.content))).toBe(true);
        expect(kit.get().failedTurn).toBeNull();
      }
    });

    it('is not offered for an answered message when another run fails later', async () => {
      const kit = await setup();
      const run = await kit.send('Publish the release');
      // The answer comes while another chat is open.
      await kit.set({ room: 'agent:ada:main' });
      kit.emit(...run.final('Published.'));
      await kit.pass(100);
      await kit.set({ room: ROOM });
      const automation = failingRun(ROOM, 'automation-run');
      kit.emit(...automation.attempt());
      await kit.fail(automation);
      expect(kit.get().failedTurn).toBeNull();
    });

    it('is offered on the way back to a chat whose run failed meanwhile, and to no other viewer', async () => {
      const kit = await setup();
      const run = await kit.send('Hello');
      await kit.set({ room: 'agent:ada:main' });
      await kit.fail(run);
      expect(kit.get().failedTurn).toBeNull();
      const key = String(kit.sends()[0].idempotencyKey);
      kit.state.history = { messages: [{ role: 'user', content: 'Hello', timestamp: Date.now(), idempotencyKey: `${key}:user`, __openclaw: { id: 'p1', seq: 1 } }] };
      await kit.set({ room: ROOM });
      await kit.pass(400);
      expect(kit.get().failedTurn).not.toBeNull();
      await kit.set({ viewerEpoch: 1, connectionState: 'reconnecting' });
      await kit.set({ connectionState: 'connected' });
      await kit.pass(400);
      expect(kit.get().failedTurn).toBeNull();
    });

    /** A turn as the gateway records it: the prompt under its send key, and how its run ended. */
    let entrySeq = 0;
    const recordedTurn = (key: string, text: string, more: { end?: 'error' | 'stop' | null; prompt?: Record<string, unknown>; meta?: Record<string, unknown> } = {}) => {
      const { end = 'error', prompt = {}, meta = {} } = more;
      const entry = () => ({ id: `e${++entrySeq}`, seq: entrySeq });
      return [
        { role: 'user', content: text, timestamp: Date.now(), idempotencyKey: `${key}:user`, ...prompt, __openclaw: { ...entry(), ...meta } },
        ...(end ? [{ role: 'assistant', content: end === 'error' ? FAILURE : 'Done.', stopReason: end, timestamp: Date.now(), __openclaw: { ...entry(), runId: key, runTerminal: true } }] : []),
      ];
    };
    const AWAY = 'agent:ada:main';
    type Kit = Awaited<ReturnType<typeof setup>>;
    /** Leave the chat, let something happen, and come back to what the transcript then holds. */
    const away = async (kit: Kit, messages: unknown[], meanwhile?: () => void | Promise<void>) => {
      await kit.set({ room: AWAY });
      await meanwhile?.();
      await kit.set({ history: { messages }, room: ROOM });
      await kit.pass(400);
    };

    describe('goes by the newest outcome', () => {
      it('offers no older prompt after another run failed in the background, and the newer one once it is recorded', async () => {
        const kit = await setup();
        const first = recordedTurn('first', 'Send the invoice');
        await away(kit, first);
        expect(kit.get().failedTurn).toMatchObject({ key: 'first' });
        await away(kit, first, () => kit.emit(...failingRun(ROOM, 'second').fail(FAILURE)));
        expect(kit.get().messages.some(msg => msg.rawText === 'Send the invoice')).toBe(true);
        expect(kit.get().failedTurn).toBeNull();
        await away(kit, [...first, ...recordedTurn('second', 'Send the reminder')]);
        expect(kit.get().failedTurn).toMatchObject({ key: 'second' });
        expect(await kit.again()).toEqual({ ok: true });
        expect(kit.sends().map(sent => sent.message)).toEqual(['Send the reminder']);
      });

      it.each(['first', 'automation-run'])('offers a newer failure learned from history alone, after %s failed live', async (heard) => {
        const kit = await setup();
        const first = recordedTurn('first', 'Send the invoice');
        await away(kit, first);
        await kit.fail(failingRun(ROOM, heard));
        // The computer sleeps meanwhile: no frame of the second run comes.
        await kit.set({ connectionState: 'reconnecting' });
        await kit.pass(5 * 60_000);
        await kit.set({ history: { messages: [...first, ...recordedTurn('second', 'Send the reminder')] }, connectionState: 'connected' });
        await kit.pass(400);
        expect(kit.get().failedTurn).toMatchObject({ key: 'second' });
        expect(await kit.again()).toEqual({ ok: true });
        expect(kit.sends().map(sent => sent.message)).toEqual(['Send the reminder']);
      });

      it.each(['final', 'abort'] as const)('offers no older prompt after another run’s %s in the background', async (end) => {
        const kit = await setup();
        const first = recordedTurn('first', 'Send the invoice');
        await away(kit, first);
        expect(kit.get().failedTurn).not.toBeNull();
        const other = failingRun(ROOM, 'second');
        await away(kit, first, () => kit.emit(...(end === 'final' ? other.final('Sent.') : other.abort())));
        expect(kit.get().failedTurn).toBeNull();
      });

      it('offers nothing when the transcript holds an answer of the same run after its error', async () => {
        const kit = await setup();
        const answer = { role: 'assistant', content: 'Here it is.', stopReason: 'stop', timestamp: Date.now(), __openclaw: { id: 'late', seq: 99, runId: 'first', runTerminal: true } };
        await away(kit, [...recordedTurn('first', 'Send the invoice'), answer]);
        expect(kit.get().messages.at(-1)?.rawText).toBe('Here it is.');
        expect(kit.get().failedTurn).toBeNull();
      });

      it.each(['on screen', 'in the background'])('takes the offer back when the same run answers after all, %s', async (where) => {
        const kit = await setup();
        const run = await kit.send('Send the invoice');
        const key = String(kit.sends()[0].idempotencyKey);
        await kit.fail(run);
        expect(kit.get().failedTurn).toMatchObject({ key });
        const behind = recordedTurn(key, 'Send the invoice');
        kit.state.history = { messages: behind };
        if (where === 'on screen') {
          kit.emit(...run.final('Sent after all.'));
          await kit.pass(400);
        } else await away(kit, behind, () => kit.emit(...run.final('Sent after all.')));
        expect(kit.get().failedTurn).toBeNull();
      });

      it('offers nothing for a run the operator stopped once history records its error', async () => {
        const kit = await setup();
        await kit.set({ sessions: [] });
        const run = await kit.send('Hello');
        const key = String(kit.sends()[0].idempotencyKey);
        kit.emit(...run.attempt());
        await act(async () => { await kit.get().handleAbort(); });
        await kit.fail(run);
        await kit.set({ sessions: [{ key: ROOM, sessionId: 's' }] });
        await away(kit, recordedTurn(key, 'Hello'));
        expect(kit.get().failedTurn).toBeNull();
      });

      it('keeps the offer when a frame says late that the failed run was aborted', async () => {
        const kit = await setup();
        const run = await kit.send('Hello');
        await kit.fail(run);
        kit.emit(...run.abort());
        await kit.pass(100);
        expect(kit.get().failedTurn).not.toBeNull();
      });

      it('offers nothing read from a conversation a reset has replaced', async () => {
        const kit = await setup();
        await kit.set({ room: AWAY });
        await kit.set({ history: { sessionId: 's', messages: recordedTurn('first', 'Send the invoice') }, room: ROOM });
        await kit.pass(400);
        const offer = kit.get().failedTurn!;
        expect(offer).toMatchObject({ key: 'first' });
        await kit.set({ sessions: [{ key: ROOM, sessionId: 'new' }] });
        expect(kit.get().failedTurn).toBeNull();
        expect(await offer.send()).toEqual({ ok: false, error: 'The chat has moved on.' });
        expect(kit.sends()).toHaveLength(0);
      });

      it('reads the chat again before it sends, and sends nothing once that has gone on unheard', async () => {
        const kit = await setup();
        const first = recordedTurn('first', 'Send the invoice');
        await away(kit, first);
        kit.state.history = { messages: [...first, ...recordedTurn('second', 'Never mind', { end: 'stop' })] };
        expect(await kit.again()).toEqual({ ok: false, error: 'The chat has moved on.' });
        await kit.pass(400);
        expect(kit.sends()).toHaveLength(0);
        expect(kit.get().messages.some(msg => msg.rawText === 'Never mind')).toBe(true);
        expect(kit.get().failedTurn).toBeNull();
      });

      it('does so for a message of its own as well', async () => {
        const kit = await setup();
        await kit.fail(await kit.send('Send the invoice'));
        const key = String(kit.sends()[0].idempotencyKey);
        kit.state.history = { messages: [...recordedTurn(key, 'Send the invoice'), ...recordedTurn('phone', 'Never mind', { end: 'stop' })] };
        expect(await kit.again()).toEqual({ ok: false, error: 'The chat has moved on.' });
        expect(kit.sends()).toHaveLength(1);
      });
    });

    describe('with the files history records', () => {
      afterEach(() => { vi.unstubAllGlobals(); });
      const serve = (status: number) => {
        const mock = vi.fn(async (url: string) => { void url; return new Response(status === 200 ? new Uint8Array([1, 2, 3]) : null, { status }); });
        vi.stubGlobal('fetch', mock);
        return mock;
      };
      const manifest = (path: string) => `\n\n<nerve-upload-manifest>${JSON.stringify({ version: 1, attachments: [{
        id: 'r', origin: 'server_path', mode: 'file_reference', name: 'plan.md', mimeType: 'text/markdown', sizeBytes: 3,
        reference: { kind: 'local_path', path }, policy: { forwardToSubagents: true },
      }] })}</nerve-upload-manifest>`;
      const media = [{ url: 'media://inbound/shot', contentType: 'image/png', kind: 'image', fileName: 'shot.png' }];
      const omitted = { content: [{ type: 'text', text: 'Use this' }, { type: 'image', omitted: true, mimeType: 'image/png', bytes: 3, artifactId: 'artifact_1' }] };
      const cases = {
        'a workspace file': { turn: () => recordedTurn('k', `Use this${manifest('/work/plan.md')}`), name: 'plan.md' },
        'an image left out': { turn: () => recordedTurn('k', 'Use this', { prompt: omitted }), name: 'image-1.png' },
        'an image only the metadata names': { turn: () => recordedTurn('k', 'Use this', { meta: { media } }), name: 'shot.png' },
      };

      it.each(Object.keys(cases) as (keyof typeof cases)[])('sends %s again', async (kind) => {
        const kit = await setup();
        await away(kit, cases[kind].turn());
        const fetched = serve(200);
        expect(await kit.again()).toEqual({ ok: true });
        const [sent] = kit.sends();
        if (kind === 'a workspace file') {
          expect(sent.message).toMatch(/^Use this\n\n<nerve-upload-manifest>/);
          expect(sent.message).toContain('"path":"/work/plan.md"');
          expect(sent.attachments).toBeUndefined();
        } else {
          expect(sent).toMatchObject({ message: 'Use this', attachments: [{ fileName: cases[kind].name, mimeType: 'image/png', content: 'AQID' }] });
          expect(fetched.mock.calls[0][0]).toContain(kind === 'an image left out' ? '/api/sessions/media?' : '/api/chat-attachment?ref=media%3A%2F%2Finbound%2Fshot');
        }
      });

      it.each(Object.keys(cases) as (keyof typeof cases)[])('sends nothing when %s is gone, says which, and goes without it only when asked', async (kind) => {
        const kit = await setup();
        await away(kit, cases[kind].turn());
        serve(404);
        expect(await kit.again()).toEqual({ ok: false, missing: [cases[kind].name], rest: true });
        expect(kit.sends()).toHaveLength(0);
        expect(await kit.again(true)).toEqual({ ok: true });
        expect(kit.sends()).toHaveLength(1);
        expect(kit.sends()[0].message).toBe('Use this');
        expect(kit.sends()[0].attachments).toBeUndefined();
      });

      it('sends nothing while the prompt cannot be read back whole', async () => {
        const kit = await setup();
        const turn = recordedTurn('k', 'The start...(truncated)...', { meta: { truncated: true, reason: 'display-cap' } });
        await away(kit, turn);
        expect(kit.get().failedTurn).not.toBeNull();
        expect(await kit.again()).toEqual({ ok: false, error: expect.stringContaining('could not be read back') });
        const answer = kit.rpc.getMockImplementation()!;
        kit.rpc.mockImplementation(async (method, params) => {
          if (method === 'chat.history') throw new Error('timeout');
          return answer(method, params);
        });
        expect(await kit.again()).toEqual({ ok: false, error: expect.stringContaining('could not be read to check') });
        expect(kit.sends()).toHaveLength(0);
        // The gateway gives the rest of it.
        kit.rpc.mockImplementation(async (method, params) => (method === 'chat.message.get'
          ? { message: { ...turn[0], content: 'The start and the end', __openclaw: { id: 'whole' } } } : answer(method, params)));
        expect(await kit.again()).toEqual({ ok: true });
        expect(kit.sends()[0].message).toBe('The start and the end');
      });

      it('has the files again after the gateway refused it', async () => {
        const kit = await setup();
        await away(kit, cases['an image only the metadata names'].turn());
        serve(200);
        kit.state.refuse = 'agent is busy';
        expect(await kit.again()).toEqual({ ok: false, error: 'agent is busy' });
        expect(kit.get().failedTurn).toMatchObject({ key: 'k', refused: 'agent is busy' });
        kit.state.refuse = null;
        expect(await kit.again()).toEqual({ ok: true });
        expect(kit.sends().at(-1)!.attachments).toHaveLength(1);
      });
    });

    it('leaves no "Not sent" copy when the gateway refuses it, says why and offers it again', async () => {
      const kit = await setup();
      await kit.fail(await kit.send('Hello', undefined, withFile()));
      const before = kit.get().messages.map(msg => msg.rawText);
      kit.state.refuse = 'agent is busy';
      expect(await kit.again()).toEqual({ ok: false, error: 'agent is busy' });
      expect(kit.get().messages.map(msg => msg.rawText)).toEqual(before);
      expect(kit.get()).toMatchObject({ isGenerating: false });
      // The button was gone while it was sent, so the new one says why, and still has the file.
      expect(kit.get().failedTurn).toMatchObject({ refused: 'agent is busy' });
      kit.state.refuse = null;
      expect(await kit.again()).toEqual({ ok: true });
      expect(kit.sends().at(-1)!.attachments).toHaveLength(1);
    });
  });
});
