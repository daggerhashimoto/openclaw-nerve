import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeCliTranscript, embeddedTranscript } from '@/test/fixtures/historyTranscripts';
import type { ChatMessage, GatewayEvent } from '@/types';
import {
  REPLY_TIMEOUT_MS,
  STOPPED_MESSAGE,
  TIMEOUT_MESSAGE,
  createInlineReplies,
  useInlineReplies,
  useInlineReply,
  type InlineReplies,
} from './useInlineReplies';

const MAIN = 'agent:main:main';
const OTHER = 'agent:forge:subagent:fix';

/** What `chat.history` answers: the entries, and whether the gateway has a run going on the session. */
function historyOf(messages: ChatMessage[], active?: boolean) {
  return { messages, ...(active === undefined ? {} : { sessionInfo: { hasActiveRun: active } }) };
}

function fakeGateway(
  ack: (params: Record<string, unknown>) => Promise<unknown> = async (params) => ({
    runId: params.idempotencyKey,
    status: 'started',
  }),
  history: () => Promise<unknown> = async () => historyOf([]),
) {
  const handlers = new Set<(event: GatewayEvent) => void>();
  const rpc = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (method === 'chat.history') return history();
    if (method !== 'chat.send') throw new Error(`unexpected ${method}`);
    return ack(params);
  });
  const subscribe = vi.fn((handler: (event: GatewayEvent) => void) => {
    handlers.add(handler);
    return () => { handlers.delete(handler); };
  });
  const emit = (event: string, payload: Record<string, unknown>) => {
    for (const handler of [...handlers]) handler({ type: 'event', event, payload });
  };
  return { rpc, subscribe, emit, handlers };
}

/** The idempotency key (and so the gateway run id) of the nth chat.send. */
function runIdOf(rpc: ReturnType<typeof fakeGateway>['rpc'], index = 0): string {
  return rpc.mock.calls[index][1].idempotencyKey as string;
}

async function sendAndAck(store: InlineReplies, sessionKey: string, text: string) {
  await act(async () => {
    await store.send(sessionKey, text, 'board');
  });
}

/** The ack of a gateway that names the run as its transcript does (the fixtures' runs are `r1`, `r2`, ... and `run-1`, ...). */
function ackRun(runId: string, status = 'started') {
  return async () => ({ runId, status });
}

/** The next send carries this key, so the prompt the fixtures record under `<key>:user` is the one just sent. */
function sendsWithKey(key: string) {
  vi.spyOn(crypto, 'randomUUID').mockReturnValue(key as ReturnType<typeof crypto.randomUUID>);
}

/** Lets the clock run for `ms`, and what it starts (a history read) finish. */
async function runClock(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('createInlineReplies', () => {
  it('sends with chat.send into the given session', async () => {
    const gateway = fakeGateway();
    const store = createInlineReplies(gateway);

    await sendAndAck(store, MAIN, '  What is blocking the release?  ');

    expect(gateway.rpc).toHaveBeenCalledTimes(1);
    const [method, params] = gateway.rpc.mock.calls[0];
    expect(method).toBe('chat.send');
    expect(params).toMatchObject({ sessionKey: MAIN, message: 'What is blocking the release?', deliver: false });
    expect(typeof params.idempotencyKey).toBe('string');
    expect(store.get(MAIN)).toMatchObject({ prompt: 'What is blocking the release?', status: 'working', origin: 'board' });
    expect(store.isBusy(MAIN)).toBe(true);
  });

  it('lets what was decided for that chat go out first, and sends nothing when that failed', async () => {
    const gateway = fakeGateway();
    const store = createInlineReplies(gateway);
    let through: (why: string | null) => void = () => {};
    store.setBefore((chat) => (chat === MAIN ? new Promise((resolve) => { through = resolve; }) : null));
    const first = store.send(MAIN, 'And note it down.', 'board');
    expect(gateway.rpc).not.toHaveBeenCalled();
    // The chat is taken until then, so nothing is sent twice
    expect(await store.send(MAIN, 'And note it down.', 'board')).toBe(false);
    through(null);
    await act(async () => { expect(await first).toBe(true); });
    expect(gateway.rpc).toHaveBeenCalledTimes(1);

    store.dismiss(MAIN);
    const second = store.send(MAIN, 'And one more.', 'board');
    through('Could not answer: refused');
    expect(await second).toBe(false);
    expect(gateway.rpc).toHaveBeenCalledTimes(1);
    expect(store.get(MAIN)).toMatchObject({ status: 'error', error: 'This was not sent, because what you decided before it did not go through. Could not answer: refused' });
  });

  it('refuses empty text and a second send while one is in flight', async () => {
    const gateway = fakeGateway();
    const store = createInlineReplies(gateway);

    expect(await store.send(MAIN, '   ', 'board')).toBe(false);
    await sendAndAck(store, MAIN, 'First');
    expect(await store.send(MAIN, 'Second', 'item')).toBe(false);
    expect(gateway.rpc).toHaveBeenCalledTimes(1);
    expect(store.get(MAIN)?.prompt).toBe('First');
  });

  it('accumulates deltas and completes on the final', async () => {
    const gateway = fakeGateway();
    const store = createInlineReplies(gateway);
    await sendAndAck(store, MAIN, 'Status?');
    const runId = runIdOf(gateway.rpc);

    gateway.emit('chat', { sessionKey: MAIN, runId, state: 'delta', seq: 1, deltaText: 'Two tasks ' });
    gateway.emit('chat', { sessionKey: MAIN, runId, state: 'delta', seq: 2, deltaText: 'wait on you.' });
    expect(store.get(MAIN)).toMatchObject({ status: 'working', text: 'Two tasks wait on you.' });

    gateway.emit('chat', {
      sessionKey: MAIN,
      runId,
      state: 'final',
      seq: 3,
      message: { role: 'assistant', content: [{ type: 'text', text: 'Two tasks wait on you.\n\n[tts: Two tasks wait on you.]' }] },
    });
    expect(store.get(MAIN)).toMatchObject({ status: 'done', text: 'Two tasks wait on you.', error: null });
    expect(store.isBusy(MAIN)).toBe(false);
    // Nothing in flight, so the store stops listening.
    expect(gateway.handlers.size).toBe(0);
  });

  it('keeps the streamed text when the final carries none', async () => {
    const gateway = fakeGateway();
    const store = createInlineReplies(gateway);
    await sendAndAck(store, MAIN, 'Status?');
    const runId = runIdOf(gateway.rpc);

    gateway.emit('chat', { sessionKey: MAIN, runId, state: 'delta', seq: 1, deltaText: 'All clear.' });
    gateway.emit('chat', { sessionKey: MAIN, runId, state: 'final', seq: 2 });
    expect(store.get(MAIN)).toMatchObject({ status: 'done', text: 'All clear.' });
  });

  it('ignores frames for other sessions and other runs', async () => {
    const gateway = fakeGateway();
    const store = createInlineReplies(gateway);
    await sendAndAck(store, MAIN, 'Status?');
    const runId = runIdOf(gateway.rpc);

    gateway.emit('chat', { sessionKey: OTHER, runId, state: 'delta', seq: 1, deltaText: 'other session' });
    gateway.emit('chat', { sessionKey: MAIN, runId: 'hb-1', state: 'delta', seq: 1, deltaText: 'heartbeat' });
    gateway.emit('chat', { sessionKey: MAIN, runId: 'hb-1', state: 'final', seq: 2, message: 'HEARTBEAT_OK' });
    gateway.emit('chat', { sessionKey: MAIN, state: 'delta', seq: 1, deltaText: 'no run id' });

    expect(store.get(MAIN)).toMatchObject({ status: 'working', text: '' });
  });

  it('takes frames that arrive before the ack, since the run id is the send key', async () => {
    let resolveAck: (value: unknown) => void = () => {};
    const gateway = fakeGateway(() => new Promise((resolve) => { resolveAck = resolve; }));
    const store = createInlineReplies(gateway);

    let sent: Promise<boolean> = Promise.resolve(false);
    act(() => { sent = store.send(MAIN, 'Quick one', 'board'); });
    const runId = runIdOf(gateway.rpc);
    gateway.emit('chat', { sessionKey: MAIN, runId, state: 'final', seq: 1, message: 'Done already.' });
    expect(store.get(MAIN)).toMatchObject({ status: 'done', text: 'Done already.' });

    await act(async () => {
      resolveAck({ runId, status: 'started' });
      await sent;
    });
    expect(store.get(MAIN)?.status).toBe('done');
  });

  it('follows the ack run id when the gateway names a different one', async () => {
    const gateway = fakeGateway(async () => ({ runId: 'gateway-run', status: 'started' }));
    const store = createInlineReplies(gateway);
    await sendAndAck(store, MAIN, 'Status?');

    gateway.emit('chat', { sessionKey: MAIN, runId: 'gateway-run', state: 'final', seq: 1, message: 'Fine.' });
    expect(store.get(MAIN)).toMatchObject({ status: 'done', text: 'Fine.' });
  });

  it('surfaces a run error with its reason', async () => {
    const gateway = fakeGateway();
    const store = createInlineReplies(gateway);
    await sendAndAck(store, MAIN, 'Status?');
    const runId = runIdOf(gateway.rpc);

    gateway.emit('chat', { sessionKey: MAIN, runId, state: 'error', seq: 1, errorMessage: 'rate limited' });
    expect(store.get(MAIN)).toMatchObject({ status: 'error', error: 'rate limited' });
    expect(store.isBusy(MAIN)).toBe(false);
  });

  it('surfaces an abort as stopped', async () => {
    const gateway = fakeGateway();
    const store = createInlineReplies(gateway);
    await sendAndAck(store, MAIN, 'Status?');

    gateway.emit('chat', { sessionKey: MAIN, runId: runIdOf(gateway.rpc), state: 'aborted', seq: 1 });
    expect(store.get(MAIN)).toMatchObject({ status: 'error', error: STOPPED_MESSAGE });
  });

  it('surfaces a rejected send, and says it was not taken so the composer keeps the text', async () => {
    const gateway = fakeGateway(async () => { throw new Error('Disconnected'); });
    const store = createInlineReplies(gateway);
    expect(await store.send(MAIN, 'Status?', 'board')).toBe(false);

    expect(store.get(MAIN)).toMatchObject({ status: 'error', error: 'Could not send: Disconnected' });
    expect(store.isBusy(MAIN)).toBe(false);
  });

  it('times out after 90 seconds without a frame, and any frame of the run resets the clock', async () => {
    const gateway = fakeGateway();
    const store = createInlineReplies(gateway);
    await sendAndAck(store, MAIN, 'Run the audit');
    const runId = runIdOf(gateway.rpc);

    await runClock(REPLY_TIMEOUT_MS - 1_000);
    gateway.emit('agent', { sessionKey: MAIN, runId, stream: 'tool', data: { phase: 'start', name: 'exec', toolCallId: 't1' } });
    await runClock(REPLY_TIMEOUT_MS - 1_000);
    expect(store.get(MAIN)?.status).toBe('working');

    // History, read when the clock runs out, holds no reply
    await runClock(1_000);
    expect(store.get(MAIN)).toMatchObject({ status: 'error', error: TIMEOUT_MESSAGE });
    expect(store.isBusy(MAIN)).toBe(false);
  });

  it('keeps waiting through a long command, which sends no frame, and shows the answer that comes after it', async () => {
    // What the gateway answers inside the tool call: the prompt and the call so far, and the run going
    const inTheCall = embeddedTranscript().slice(0, 3);
    let runId = '';
    const gateway = fakeGateway(undefined, async () => ({
      messages: inTheCall,
      sessionInfo: { hasActiveRun: true, activeRunIds: [runId], status: 'running' },
      inFlightRun: { runId, text: '', startedAt: 0 },
    }));
    const store = createInlineReplies(gateway);
    await sendAndAck(store, MAIN, 'Run the tests');
    runId = runIdOf(gateway.rpc);
    gateway.emit('agent', { sessionKey: MAIN, runId, stream: 'tool', data: { phase: 'start', name: 'exec', toolCallId: 't1' } });

    // Each time the clock runs out the gateway still has the run going
    await runClock(REPLY_TIMEOUT_MS * 3);
    expect(gateway.rpc.mock.calls.filter(([method]) => method === 'chat.history')).toHaveLength(3);
    expect(store.get(MAIN)).toMatchObject({ status: 'working', error: null });
    expect(store.isBusy(MAIN)).toBe(true);

    gateway.emit('agent', { sessionKey: MAIN, runId, stream: 'tool', data: { phase: 'result', name: 'exec', toolCallId: 't1' } });
    gateway.emit('chat', { sessionKey: MAIN, runId, state: 'delta', seq: 5, deltaText: 'All tests ' });
    expect(store.get(MAIN)).toMatchObject({ status: 'working', text: 'All tests' });
    gateway.emit('chat', { sessionKey: MAIN, runId, state: 'final', seq: 6, message: 'All tests passed.' });
    expect(store.get(MAIN)).toMatchObject({ status: 'done', text: 'All tests passed.', error: null });
  });

  it('gives a quiet run up once the gateway reports it over without a reply', async () => {
    let active = true;
    const gateway = fakeGateway(undefined, async () => ({
      messages: [],
      sessionInfo: { hasActiveRun: active, activeRunIds: active ? ['some-run'] : [] },
    }));
    const store = createInlineReplies(gateway);
    await sendAndAck(store, MAIN, 'Run the tests');

    await runClock(REPLY_TIMEOUT_MS);
    expect(store.get(MAIN)?.status).toBe('working');
    active = false;
    await runClock(REPLY_TIMEOUT_MS);
    expect(store.get(MAIN)).toMatchObject({ status: 'error', error: TIMEOUT_MESSAGE });
    expect(gateway.handlers.size).toBe(0);
  });

  it('follows the active run when the send is steered into it', async () => {
    let resolveAck: (value: unknown) => void = () => {};
    const gateway = fakeGateway(() => new Promise((resolve) => { resolveAck = resolve; }));
    const store = createInlineReplies(gateway);

    let sent: Promise<boolean> = Promise.resolve(false);
    act(() => { sent = store.send(MAIN, 'Also check the logs', 'board'); });
    const runId = runIdOf(gateway.rpc);
    // The gateway finishes the steered send at once, before its ack.
    gateway.emit('chat', { sessionKey: MAIN, runId, state: 'final', seq: 1 });
    expect(store.get(MAIN)?.status).toBe('working');
    await act(async () => {
      resolveAck({ runId, status: 'ok' });
      await sent;
    });
    expect(store.get(MAIN)?.status).toBe('working');

    gateway.emit('chat', { sessionKey: MAIN, runId: 'active-run', state: 'delta', seq: 7, deltaText: 'The logs show ' });
    gateway.emit('chat', { sessionKey: MAIN, runId: 'active-run', state: 'delta', seq: 8, deltaText: 'a timeout.' });
    expect(store.get(MAIN)?.text).toBe('The logs show a timeout.');
    gateway.emit('chat', { sessionKey: MAIN, runId: 'active-run', state: 'final', seq: 9, message: 'The logs show a timeout.' });
    expect(store.get(MAIN)).toMatchObject({ status: 'done', text: 'The logs show a timeout.' });
    // Other sessions stay ignored even while following any run.
    expect(gateway.handlers.size).toBe(0);
  });

  it('an empty final of a run that was not steered completes with no text', async () => {
    let resolveAck: (value: unknown) => void = () => {};
    const gateway = fakeGateway(() => new Promise((resolve) => { resolveAck = resolve; }));
    const store = createInlineReplies(gateway);

    let sent: Promise<boolean> = Promise.resolve(false);
    act(() => { sent = store.send(MAIN, 'Nothing to say?', 'board'); });
    const runId = runIdOf(gateway.rpc);
    gateway.emit('chat', { sessionKey: MAIN, runId, state: 'final', seq: 1 });
    await act(async () => {
      resolveAck({ runId, status: 'started' });
      await sent;
    });
    expect(store.get(MAIN)).toMatchObject({ status: 'done', text: '' });
  });

  it('dismiss forgets the reply', async () => {
    const gateway = fakeGateway();
    const store = createInlineReplies(gateway);
    await sendAndAck(store, MAIN, 'Status?');
    gateway.emit('chat', { sessionKey: MAIN, runId: runIdOf(gateway.rpc), state: 'final', seq: 1, message: 'Fine.' });

    store.dismiss(MAIN);
    expect(store.get(MAIN)).toBeUndefined();
  });
});

/**
 * A reply that finishes while the connection is down leaves no frame to see: the gateway does not
 * send again what a connection missed, so the reply is found in history. The prompts of the
 * transcripts are recorded under `s1`, `s2`, ... with runs `r1`, `r2`, ... (embedded agent), and under
 * `k1`, `k2`, ... with runs `run-1`, `run-2`, ... (Claude CLI).
 */
describe('a reply that finishes while the connection is down', () => {
  const ASKED = 'Thanks. Is the build green?';
  const REPLY = 'Yes, the build is green.';

  it('shows the reply when the connection is back, though the clock ran out while it was down', async () => {
    // The overdue clock fires as the phone wakes, before the socket is up again: nothing can be read yet
    let history: () => Promise<unknown> = async () => { throw new Error('Not connected'); };
    const gateway = fakeGateway(ackRun('r2'), () => history());
    const store = createInlineReplies(gateway);
    sendsWithKey('s2');
    await sendAndAck(store, MAIN, ASKED);
    gateway.emit('chat', { sessionKey: MAIN, runId: 's2', state: 'delta', seq: 1, deltaText: 'Let me look' });

    await runClock(REPLY_TIMEOUT_MS);
    expect(store.get(MAIN)).toMatchObject({ status: 'working', text: 'Let me look', error: null });
    expect(store.isBusy(MAIN)).toBe(true);

    // Still down a minute and a half later
    await runClock(REPLY_TIMEOUT_MS);
    expect(store.get(MAIN)).toMatchObject({ status: 'working', error: null });

    // The transcript goes on after the reply (a heartbeat, a cron result): they are not the reply
    history = async () => historyOf(embeddedTranscript(), false);
    await act(async () => { store.recover(); });
    expect(store.get(MAIN)).toMatchObject({ status: 'done', text: REPLY, error: null });
    expect(store.get(MAIN)?.endedAt).toBeDefined();
    expect(store.isBusy(MAIN)).toBe(false);
    expect(gateway.handlers.size).toBe(0);
  });

  it('reads history when the clock runs out with the connection up, and a reply there ends the run as done', async () => {
    const gateway = fakeGateway(ackRun('r2'), async () => historyOf(embeddedTranscript(), false));
    const store = createInlineReplies(gateway);
    sendsWithKey('s2');
    await sendAndAck(store, MAIN, ASKED);

    await runClock(REPLY_TIMEOUT_MS);
    expect(store.get(MAIN)).toMatchObject({ status: 'done', text: REPLY, error: null });
    expect(gateway.rpc).toHaveBeenCalledWith('chat.history', expect.objectContaining({ sessionKey: MAIN }));
  });

  it('finds the reply of a Claude CLI agent, among the turns before and after it', async () => {
    const gateway = fakeGateway(ackRun('run-2'), async () => historyOf(claudeCliTranscript(), false));
    const store = createInlineReplies(gateway);
    sendsWithKey('k2');
    await sendAndAck(store, MAIN, 'Is the preview up, and what port is it on');

    await runClock(REPLY_TIMEOUT_MS);
    expect(store.get(MAIN)).toMatchObject({ status: 'done', text: 'The preview is up on port 3197.' });
  });

  it('leaves a run that is still going alone on a reconnect, and gives it a whole clock again', async () => {
    // The run's turn so far: its prompt, narration, two tool calls and their results; no reply yet
    const going = embeddedTranscript().slice(0, 6);
    const gateway = fakeGateway(undefined, async () => historyOf(going, true));
    const store = createInlineReplies(gateway);
    sendsWithKey('s1');
    await sendAndAck(store, MAIN, 'List the open pull requests');

    await runClock(REPLY_TIMEOUT_MS - 10_000);
    await act(async () => { store.recover(); });
    expect(store.get(MAIN)).toMatchObject({ status: 'working', text: '' });

    // The clock started again at the reconnect, so the time before it does not count
    await runClock(REPLY_TIMEOUT_MS - 10_000);
    expect(store.get(MAIN)?.status).toBe('working');

    // Its frames come again, and the final ends it
    gateway.emit('chat', { sessionKey: MAIN, runId: 's1', state: 'final', seq: 9, message: 'Two pull requests are open.' });
    expect(store.get(MAIN)).toMatchObject({ status: 'done', text: 'Two pull requests are open.' });
  });

  it('does not take narration between tool calls for the reply, even when no run is reported going', async () => {
    const stopped = embeddedTranscript().slice(0, 6);
    const gateway = fakeGateway(undefined, async () => historyOf(stopped, false));
    const store = createInlineReplies(gateway);
    sendsWithKey('s1');
    await sendAndAck(store, MAIN, 'List the open pull requests');

    await act(async () => { store.recover(); });
    expect(store.get(MAIN)?.status).toBe('working');
    // A read after the reconnect never gives the run up; the clock does
    await runClock(REPLY_TIMEOUT_MS);
    expect(store.get(MAIN)).toMatchObject({ status: 'error', error: TIMEOUT_MESSAGE });
  });

  describe('for an agent whose replies the gateway does not mark as ending their run', () => {
    /** The run's entries up to `count`, none of them marked. */
    const unmarked = (count: number) => embeddedTranscript().slice(0, count).map((entry) => {
      const meta = { ...entry.__openclaw };
      delete meta.runTerminal;
      return { ...entry, __openclaw: meta };
    });
    const ANSWER = 'Two pull requests are open: 12 and 13.';
    const start = async (history: () => Promise<unknown>) => {
      const gateway = fakeGateway(ackRun('r1'), history);
      const store = createInlineReplies(gateway);
      sendsWithKey('s1');
      await sendAndAck(store, MAIN, 'List the open pull requests');
      return { gateway, store };
    };

    it('takes the last words of the run once the gateway says none is going', async () => {
      const { store } = await start(async () => historyOf(unmarked(7), false));
      await act(async () => { store.recover(); });
      expect(store.get(MAIN)).toMatchObject({ status: 'done', text: ANSWER });
    });

    it.each([['is going', true], ['may be going', undefined]])('waits while a run %s, with nothing read after the words it stopped on', async (_name, active) => {
      const { gateway, store } = await start(async () => historyOf(unmarked(2), active));
      await act(async () => { store.recover(); });
      expect(store.get(MAIN)).toMatchObject({ status: 'working', text: '' });

      gateway.emit('chat', { sessionKey: MAIN, runId: 'r1', state: 'final', seq: 9, message: ANSWER });
      expect(store.get(MAIN)).toMatchObject({ status: 'done', text: ANSWER });
    });

    it('reads once more when the run ended between the transcript and the run state of a read', async () => {
      const reads = [unmarked(2), unmarked(7)];
      const { gateway, store } = await start(async () => historyOf(reads.shift() ?? unmarked(7), false));
      await act(async () => { store.recover(); });
      expect(store.get(MAIN)).toMatchObject({ status: 'done', text: ANSWER });
      expect(gateway.rpc.mock.calls.filter(([method]) => method === 'chat.history')).toHaveLength(2);
    });
  });

  it('gives the run up as an error only when the history it reads holds no reply to the send', async () => {
    const gateway = fakeGateway(undefined, async () => historyOf(embeddedTranscript(), false));
    const store = createInlineReplies(gateway);
    // Its prompt is not in the read: other turns are not its reply
    sendsWithKey('s9');
    await sendAndAck(store, MAIN, 'Something else entirely');

    await act(async () => { store.recover(); });
    expect(store.get(MAIN)?.status).toBe('working');
    await runClock(REPLY_TIMEOUT_MS);
    expect(store.get(MAIN)).toMatchObject({ status: 'error', error: TIMEOUT_MESSAGE });
  });

  it('does not take the reply of a run the send queued behind for its own', async () => {
    // The prompt is recorded when it is sent, before the reply of the run it waits for; its own run has not started
    const embedded = embeddedTranscript();
    const queued = {
      role: 'user',
      content: 'Also check the logs',
      timestamp: Date.now(),
      idempotencyKey: 'q1:user',
      __openclaw: { id: 'q1-prompt', idempotencyKey: 'q1:user' },
    } as ChatMessage;
    const waiting = [...embedded.slice(0, 6), queued, embedded[6]];
    let history = historyOf(waiting, true);
    const gateway = fakeGateway(ackRun('q1'), async () => history);
    const store = createInlineReplies(gateway);
    sendsWithKey('q1');
    await sendAndAck(store, MAIN, 'Also check the logs');

    await act(async () => { store.recover(); });
    expect(store.get(MAIN)).toMatchObject({ status: 'working', text: '' });

    // Its own run starts and ends: the second reply after its prompt is the one
    const answer = {
      role: 'assistant',
      content: [{ type: 'text', text: 'The logs are clean.' }],
      timestamp: Date.now(),
      __openclaw: { id: 'q1-final', runId: 'q1', runTerminal: true },
    } as ChatMessage;
    history = historyOf([...waiting, answer], false);
    await act(async () => { store.recover(); });
    expect(store.get(MAIN)).toMatchObject({ status: 'done', text: 'The logs are clean.' });
  });

  it('takes the reply of the run a send was steered into, the first after its prompt', async () => {
    const gateway = fakeGateway(ackRun('s2', 'ok'), async () => historyOf(embeddedTranscript(), false));
    const store = createInlineReplies(gateway);
    sendsWithKey('s2');
    await sendAndAck(store, MAIN, ASKED);

    await act(async () => { store.recover(); });
    expect(store.get(MAIN)).toMatchObject({ status: 'done', text: REPLY });
  });

  it('takes the only reply after the prompt when the gateway names the run differently', async () => {
    // The last turn of the transcript: its prompt and its reply, nothing after
    const gateway = fakeGateway(undefined, async () => historyOf(embeddedTranscript(), false));
    const store = createInlineReplies(gateway);
    sendsWithKey('s4');
    await sendAndAck(store, MAIN, 'Show me the diff');

    await act(async () => { store.recover(); });
    expect(store.get(MAIN)).toMatchObject({ status: 'done', text: 'The diff touches a.ts only.' });
  });

  it('does not choose between two replies when the run it names is not the send\'s', async () => {
    // A heartbeat ended a run after the reply: which of them answers the prompt cannot be told
    const gateway = fakeGateway(undefined, async () => historyOf(embeddedTranscript(), false));
    const store = createInlineReplies(gateway);
    sendsWithKey('s2');
    await sendAndAck(store, MAIN, ASKED);

    await act(async () => { store.recover(); });
    expect(store.get(MAIN)?.status).toBe('working');
    await runClock(REPLY_TIMEOUT_MS);
    expect(store.get(MAIN)).toMatchObject({ status: 'error', error: TIMEOUT_MESSAGE });
  });

  it('keeps a run going that speaks while its history is being read', async () => {
    let answer: (value: unknown) => void = () => {};
    const gateway = fakeGateway(undefined, () => new Promise((resolve) => { answer = resolve; }));
    const store = createInlineReplies(gateway);
    sendsWithKey('s2');
    await sendAndAck(store, MAIN, ASKED);

    await runClock(REPLY_TIMEOUT_MS);
    gateway.emit('chat', { sessionKey: MAIN, runId: 's2', state: 'delta', seq: 1, deltaText: 'Looking now' });
    await act(async () => { answer(historyOf([], false)); });
    expect(store.get(MAIN)).toMatchObject({ status: 'working', text: 'Looking now', error: null });

    gateway.emit('chat', { sessionKey: MAIN, runId: 's2', state: 'final', seq: 2, message: 'Looking now. All green.' });
    expect(store.get(MAIN)).toMatchObject({ status: 'done', text: 'Looking now. All green.' });
  });

  it('asks the gateway for nothing on a reconnect when no reply is in flight', async () => {
    const gateway = fakeGateway();
    const store = createInlineReplies(gateway);

    await act(async () => { store.recover(); });
    expect(gateway.rpc).not.toHaveBeenCalled();
  });
});

const gatewayMock = vi.fn();
vi.mock('@/contexts/GatewayContext', () => ({
  useGateway: () => gatewayMock(),
}));

describe('useInlineReplies', () => {
  it('re-renders the surface for its session and origin as the reply streams', async () => {
    const gateway = fakeGateway();
    gatewayMock.mockReturnValue({ ...gateway, connectionState: 'connected' });
    const { result } = renderHook(() => {
      const store = useInlineReplies();
      return {
        store,
        board: useInlineReply(store, MAIN, 'board'),
        item: useInlineReply(store, MAIN, 'item'),
        other: useInlineReply(store, OTHER, 'board'),
      };
    });

    await act(async () => {
      await result.current.store.send(MAIN, 'Status?', 'board');
    });
    act(() => {
      gateway.emit('chat', { sessionKey: MAIN, runId: runIdOf(gateway.rpc), state: 'delta', seq: 1, deltaText: 'Working on it' });
    });

    expect(result.current.board).toMatchObject({ status: 'working', text: 'Working on it' });
    expect(result.current.item).toBeUndefined();
    expect(result.current.other).toBeUndefined();
  });

  it('reads a reply in flight from history each time the connection comes back, and not before', async () => {
    const gateway = fakeGateway(ackRun('r2'), async () => historyOf(embeddedTranscript(), false));
    gatewayMock.mockReturnValue({ ...gateway, connectionState: 'connected' });
    const { result, rerender } = renderHook(() => {
      const store = useInlineReplies();
      return { store, board: useInlineReply(store, MAIN, 'board') };
    });
    sendsWithKey('s2');
    await act(async () => {
      await result.current.store.send(MAIN, 'Thanks. Is the build green?', 'board');
    });
    const reads = () => gateway.rpc.mock.calls.filter(([method]) => method === 'chat.history').length;
    expect(reads()).toBe(0);

    gatewayMock.mockReturnValue({ ...gateway, connectionState: 'reconnecting' });
    await act(async () => { rerender(); });
    expect(reads()).toBe(0);
    expect(result.current.board?.status).toBe('working');

    gatewayMock.mockReturnValue({ ...gateway, connectionState: 'connected' });
    await act(async () => { rerender(); });
    expect(reads()).toBe(1);
    expect(result.current.board).toMatchObject({ status: 'done', text: 'Yes, the build is green.' });
  });
});
