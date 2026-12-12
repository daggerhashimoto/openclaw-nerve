/**
 * The chat core end to end: a protocol client, the sidecar, and a fake Hermes.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { CANNED_STOP_REPLY, type Step } from '../fake-hermes/index.js';
import { RpcError, sleep, startHarness, type GatewayClient, type Harness, type HarnessOptions } from '../helpers/harness.js';

const MAIN = 'agent:hermes:main';

type History = {
  sessionId?: string;
  messages: Array<Record<string, unknown> & { role: string; __openclaw: { id: string; runId?: string; runTerminal?: boolean } }>;
  olderCursor?: string;
  hasMore?: boolean;
  windowReset?: boolean;
  sessionInfo: { hasActiveRun: boolean };
  inFlightRun?: { runId: string; text: string; startedAt: number; events: unknown[] };
};

let h: Harness;
afterEach(async () => {
  await h?.close();
});

async function setup(options: HarnessOptions = {}): Promise<GatewayClient> {
  h = await startHarness(options);
  return h.client();
}

function script(...steps: Step[]): void {
  h.fake.store.scripts.push(steps);
}

const history = (c: GatewayClient, params: Record<string, unknown> = {}) =>
  c.request('chat.history', { sessionKey: MAIN, limit: 100, ...params }) as Promise<History>;

const runPosts = () => h.fake.requests.filter((r) => r.method === 'POST' && r.path === '/v1/runs');

describe('chat.send and the run it starts', () => {
  it('streams a tool turn and records it so Nerve can match the send and its reply', async () => {
    const c = await setup();
    script(
      { tool: 'terminal', preview: 'uname -sr', args: { command: 'uname -sr' }, result: 'Linux 7.0', ms: 10 },
      { delta: 'Linux ' },
      { delta: '7.0' },
      { complete: 'Linux 7.0' },
    );
    const ack = await c.request('chat.send', { sessionKey: MAIN, message: 'What kernel is this?', idempotencyKey: 'turn-1', deliver: false });
    expect(ack).toEqual({ runId: 'turn-1', status: 'started' });
    await c.waitForRunEnd('turn-1');
    expect(c.streamKinds('turn-1')).toEqual([
      'agent:lifecycle:start', 'chat:status', 'agent:tool:start', 'agent:tool:result',
      'chat:delta', 'chat:delta', 'agent:lifecycle:end', 'chat:final',
    ]);
    const tool = c.streamEvents('turn-1')[2].payload as { sessionKey: string; data: { name: string; toolCallId: string; args: unknown } };
    expect(tool.sessionKey).toBe(MAIN);
    expect(tool.data).toMatchObject({ name: 'terminal', args: { command: 'uname -sr' } });
    expect(tool.data.toolCallId).toMatch(/^call_/);
    const firstDelta = c.streamEvents('turn-1')[4].payload as Record<string, unknown>;
    expect(firstDelta).toMatchObject({ state: 'delta', deltaText: 'Linux ', message: { role: 'assistant' } });
    const final = c.streamEvents('turn-1')[7].payload as { message: { content: Array<{ text: string }> } };
    expect(final.message.content[0].text).toBe('Linux 7.0');

    // The POST carried the key and the session; the key came back as the run id Nerve sees
    expect(runPosts()).toHaveLength(1);
    expect(runPosts()[0].headers['idempotency-key']).toBe('turn-1');
    expect(runPosts()[0].body).toMatchObject({ input: 'What kernel is this?' });
    expect(runPosts()[0].authorized).toBe(true);

    await c.waitFor(() => c.runKinds('turn-1').includes('sessions.changed'));
    const read = await history(c);
    expect(read.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'toolResult', 'assistant']);
    const [prompt, call, result, reply] = read.messages;
    expect(prompt.idempotencyKey).toBe('turn-1:user');
    expect(call.__openclaw.runId).toBe('turn-1');
    expect((call.content as Array<{ type: string }>).map((b) => b.type)).toEqual(['toolCall']);
    expect(result).toMatchObject({ toolName: 'terminal', isError: false });
    expect(reply.__openclaw).toMatchObject({ runId: 'turn-1', runTerminal: true });
    expect(read.sessionInfo.hasActiveRun).toBe(false);
    expect(read.inFlightRun).toBeUndefined();
  });

  it('answers a duplicate key with in_flight while the run goes and ok after, and posts it once', async () => {
    const c = await setup();
    script({ delay: 150 }, { complete: 'done' });
    await c.request('chat.send', { sessionKey: MAIN, message: 'once', idempotencyKey: 'dup' });
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'once', idempotencyKey: 'dup' })).toEqual({ runId: 'dup', status: 'in_flight' });
    await c.waitForRunEnd('dup');
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'once', idempotencyKey: 'dup' })).toEqual({ runId: 'dup', status: 'ok' });
    expect(runPosts()).toHaveLength(1);
    await expect(c.request('chat.send', { sessionKey: 'agent:hermes:other', message: 'once', idempotencyKey: 'dup' }))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('queues a send while a run goes and starts it when that run ends', async () => {
    const c = await setup();
    script({ delay: 120 }, { complete: 'first done' });
    script({ complete: 'second done' });
    const [a, b] = await Promise.all([
      c.request('chat.send', { sessionKey: MAIN, message: 'first', idempotencyKey: 'q1' }),
      c.request('chat.send', { sessionKey: MAIN, message: 'second', idempotencyKey: 'q2' }),
    ]);
    expect(a).toEqual({ runId: 'q1', status: 'started' });
    expect(b).toEqual({ runId: 'q2', status: 'started' });
    expect(runPosts()).toHaveLength(1);
    await c.waitForRunEnd('q2');
    expect(runPosts()).toHaveLength(2);
    // q2 began only after q1 ended
    const order = c.events.map((e) => `${(e.payload as { runId?: string }).runId}:${e.event}:${(e.payload as { state?: string }).state ?? (e.payload as { data?: { phase?: string } }).data?.phase}`);
    expect(order.indexOf('q2:agent:start')).toBeGreaterThan(order.indexOf('q1:chat:final'));
    const read = await history(c);
    expect(read.messages.filter((m) => m.role === 'user').map((m) => m.idempotencyKey)).toEqual(['q1:user', 'q2:user']);
    expect(read.messages.filter((m) => m.__openclaw.runTerminal).map((m) => m.__openclaw.runId)).toEqual(['q1', 'q2']);
  });

  it('refuses more queued sends than the bound', async () => {
    const c = await setup({ timing: { maxQueuedPerSession: 2 } });
    script({ hang: true });
    await c.request('chat.send', { sessionKey: MAIN, message: 'long', idempotencyKey: 'b0' });
    await c.request('chat.send', { sessionKey: MAIN, message: 'w1', idempotencyKey: 'b1' });
    await c.request('chat.send', { sessionKey: MAIN, message: 'w2', idempotencyKey: 'b2' });
    await expect(c.request('chat.send', { sessionKey: MAIN, message: 'w3', idempotencyKey: 'b3' })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await c.request('chat.abort', { sessionKey: MAIN });
  });

  it('refuses attachments, an empty message, a bad key and another agent\'s session', async () => {
    const c = await setup();
    await expect(c.request('chat.send', { sessionKey: MAIN, message: 'x', idempotencyKey: 'a1', attachments: [{ mimeType: 'image/png', content: 'AAAA' }] }))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringMatching(/attachments/) });
    await expect(c.request('chat.send', { sessionKey: MAIN, message: '   ', idempotencyKey: 'a2' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(c.request('chat.send', { sessionKey: 'not a key', message: 'x', idempotencyKey: 'a3' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(c.request('chat.send', { sessionKey: 'agent:main:main', message: 'x', idempotencyKey: 'a4' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(c.request('chat.send', { sessionKey: MAIN, message: 'x' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(runPosts()).toHaveLength(0);
    // Another agent's session has no history here
    expect(await c.request('chat.history', { sessionKey: 'agent:main:main' })).toMatchObject({ messages: [], hasMore: false });
  });

  it('sends a key Hermes would refuse as a digest', async () => {
    const c = await setup();
    await c.request('chat.send', { sessionKey: MAIN, message: 'hi', idempotencyKey: 'clé avec espaces' });
    await c.waitForRunEnd('clé avec espaces');
    expect(runPosts()[0].headers['idempotency-key']).toMatch(/^nerve-[0-9a-f]{32}$/);
  });

  it('ends a failed run with an error frame and the lifecycle error', async () => {
    const c = await setup();
    script({ delta: 'partial' }, { fail: 'provider said no' });
    await c.request('chat.send', { sessionKey: MAIN, message: 'fail please', idempotencyKey: 'f1' });
    await c.waitForRunEnd('f1');
    expect(c.streamKinds('f1').slice(-2)).toEqual(['agent:lifecycle:error', 'chat:error']);
    expect(c.streamEvents('f1').at(-1)?.payload).toMatchObject({ state: 'error', errorMessage: 'provider said no' });
  });

  it('sends the model a card supplies for the session in the run body (HS-01\'s seam)', async () => {
    const c = await setup();
    h.sidecar.ctx.runs.setRunOptions((key) => (key === MAIN ? { model: 'deepseek-v4.1-flash', provider: 'opencode-go' } : null));
    await c.request('chat.send', { sessionKey: MAIN, message: 'pinned', idempotencyKey: 'pin' });
    await c.waitForRunEnd('pin');
    expect(runPosts()[0].body).toEqual({ input: 'pinned', session_id: expect.any(String), model: 'deepseek-v4.1-flash', provider: 'opencode-go' });
  });

  it('asks the card for the options while the send is on record as being posted, and keeps what it gave', async () => {
    const c = await setup();
    const seen: Array<string | undefined> = [];
    h.sidecar.ctx.runs.setRunOptions((key) => {
      seen.push(h.sidecar.ctx.state.sendsForSession(key).find((s) => s.key === 'asked')?.status);
      return { model: 'deepseek-v4.1-flash', provider: 'opencode-go' };
    });
    await c.request('chat.send', { sessionKey: MAIN, message: 'asked', idempotencyKey: 'asked' });
    await c.waitForRunEnd('asked');
    expect(seen).toEqual(['posting']);
    expect(h.sidecar.ctx.state.send('asked')?.posted).toEqual({ sessionId: expect.any(String), model: 'deepseek-v4.1-flash', provider: 'opencode-go' });
  });

  it('keeps a steer inside its run: the reply after it still ends the run', async () => {
    const c = await setup();
    script({ tool: 'terminal', preview: 'sleep 1', result: '' }, { steer: 'also say why' }, { complete: 'done, because you asked' });
    await c.request('chat.send', { sessionKey: MAIN, message: 'sleep then explain', idempotencyKey: 'steered' });
    await c.waitForRunEnd('steered');
    const read = await history(c);
    expect(read.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'toolResult', 'user', 'assistant']);
    expect(read.messages[3].__openclaw.runId).toBe('steered');
    expect(read.messages[4].__openclaw).toMatchObject({ runId: 'steered', runTerminal: true });
  });

  it('pairs tool events Hermes sent without a tool_call_id', async () => {
    const c = await setup();
    script({ tool: 'read_file', preview: '/etc/hostname', noCallId: true, result: 'box' }, { complete: 'box' });
    await c.request('chat.send', { sessionKey: MAIN, message: 'read it', idempotencyKey: 'nc' });
    await c.waitForRunEnd('nc');
    const tools = c.runEvents('nc').filter((e) => e.event === 'agent' && (e.payload as { stream: string }).stream === 'tool');
    const ids = tools.map((e) => (e.payload as { data: { toolCallId: string } }).data.toolCallId);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
    expect((tools[0].payload as { data: { args: unknown } }).data.args).toEqual({ path: '/etc/hostname' });
  });
});

describe('chat.abort', () => {
  it('answers nothing to abort when the session is idle', async () => {
    const c = await setup();
    expect(await c.request('chat.abort', { sessionKey: MAIN })).toEqual({ ok: true, aborted: false, runIds: [] });
  });

  it('stops the run and drops what is queued, each queued send ending as aborted', async () => {
    const c = await setup();
    script({ hang: true });
    await c.request('chat.send', { sessionKey: MAIN, message: 'long', idempotencyKey: 'x0' });
    await c.request('chat.send', { sessionKey: MAIN, message: 'later 1', idempotencyKey: 'x1' });
    await c.request('chat.send', { sessionKey: MAIN, message: 'later 2', idempotencyKey: 'x2' });
    await c.waitFor(() => c.runKinds('x0').includes('chat:status'));
    // Only the queued x1
    expect(await c.request('chat.abort', { sessionKey: MAIN, runId: 'x1' })).toEqual({ ok: true, aborted: true, runIds: ['x1'] });
    expect(c.streamKinds('x1')).toEqual(['agent:lifecycle:end', 'chat:aborted']);
    // Everything else
    const all = await c.request('chat.abort', { sessionKey: MAIN }) as { runIds: string[] };
    expect(all.runIds.sort()).toEqual(['x0', 'x2']);
    await c.waitForRunEnd('x0');
    expect(c.runKinds('x0')).toContain('chat:aborted');
    await sleep(50);
    expect(runPosts()).toHaveLength(1);
    // The canned reply Hermes stores for a stop before any tool is the aborted frame's message
    const aborted = c.runEvents('x0').find((e) => (e.payload as { state?: string }).state === 'aborted')!;
    expect((aborted.payload as { message: { content: Array<{ text: string }> } }).message.content[0].text).toBe(CANNED_STOP_REPLY);
  });
});

describe('connections come and go; runs do not', () => {
  it('gives two tabs the same turn, each with its own gap-free frame seq', async () => {
    const a = await setup();
    const b = await h.client();
    script({ delta: 'one ' }, { delta: 'two' }, { complete: 'one two' });
    await a.request('chat.send', { sessionKey: MAIN, message: 'count', idempotencyKey: 'two-tabs' });
    await a.waitForRunEnd('two-tabs');
    await b.waitForRunEnd('two-tabs');
    await a.waitFor(() => a.runKinds('two-tabs').includes('sessions.changed'));
    await b.waitFor(() => b.runKinds('two-tabs').includes('sessions.changed'));
    expect(b.runKinds('two-tabs')).toEqual(a.runKinds('two-tabs'));
    for (const client of [a, b]) {
      const seqs = client.events.map((e) => e.seq);
      expect(seqs[0]).toBe(1);
      expect(seqs).toEqual(seqs.map((_, i) => i + 1));
    }
  });

  it('keeps a run going when its tab drops; the tab that comes back sees it in history and gets its end', async () => {
    const first = await setup();
    script({ delta: 'thinking out loud' }, { tool: 'terminal', preview: 'sleep 1', ms: 250 }, { complete: 'back' });
    await first.request('chat.send', { sessionKey: MAIN, message: 'go', idempotencyKey: 'drop-1' });
    await first.waitFor(() => first.runKinds('drop-1').includes('agent:tool:start'));
    first.close();
    const again = await h.client();
    const read = await history(again);
    expect(read.sessionInfo.hasActiveRun).toBe(true);
    expect(read.inFlightRun).toMatchObject({ runId: 'drop-1', text: 'thinking out loud' });
    expect(read.inFlightRun?.events).toHaveLength(1);
    expect(read.messages.find((m) => m.role === 'user')?.idempotencyKey).toBe('drop-1:user');
    await again.waitForRunEnd('drop-1');
    expect(again.runKinds('drop-1')).toContain('chat:final');
  });

  it('resumes a dropped Hermes stream from the last event, without repeating or losing one', async () => {
    const c = await setup();
    script({ delta: 'a' }, { delay: 20 }, { dropStream: true }, { delay: 40 }, { delta: 'b' }, { complete: 'ab' });
    await c.request('chat.send', { sessionKey: MAIN, message: 'drop it', idempotencyKey: 'resume' });
    await c.waitForRunEnd('resume');
    const deltas = c.runEvents('resume').filter((e) => (e.payload as { state?: string }).state === 'delta').map((e) => (e.payload as { deltaText: string }).deltaText);
    expect(deltas).toEqual(['a', 'b']);
    const opens = h.fake.requests.filter((r) => r.path.endsWith('/events'));
    expect(opens.length).toBeGreaterThanOrEqual(2);
    expect(opens[1].headers['last-event-id']).toBe('0');
  });

  it('polls the run status when Hermes no longer has its stream, and ends the run from it', async () => {
    const c = await setup();
    script({ delta: 'x' }, { forgetStream: true }, { delay: 60 }, { complete: 'from status' });
    await c.request('chat.send', { sessionKey: MAIN, message: 'sweep it', idempotencyKey: 'swept' });
    await c.waitForRunEnd('swept');
    const final = c.runEvents('swept').find((e) => (e.payload as { state?: string }).state === 'final')!;
    expect((final.payload as { message: { content: Array<{ text: string }> } }).message.content[0].text).toBe('from status');
    expect(h.fake.requests.some((r) => r.method === 'GET' && /^\/v1\/runs\/[^/]+$/.test(r.path))).toBe(true);
  });

  it('gives a run up as lost when Hermes stays unreachable, and says so', async () => {
    const c = await setup();
    script({ delta: 'x' }, { hang: true });
    await c.request('chat.send', { sessionKey: MAIN, message: 'lose it', idempotencyKey: 'lost' });
    await c.waitFor(() => c.runKinds('lost').includes('chat:delta'));
    await h.fake.down();
    await c.waitForRunEnd('lost', 8_000);
    expect(c.streamEvents('lost').at(-1)?.payload).toMatchObject({ state: 'error', errorMessage: expect.stringMatching(/Lost contact with Hermes/) });
    await h.fake.up();
  });
});

describe('when Hermes refuses or cannot be reached at send time', () => {
  it('answers UNAVAILABLE for a failing Hermes and keeps nothing, so a resend posts again', async () => {
    const c = await setup();
    await c.request('chat.history', { sessionKey: MAIN });
    // The session exists after a first turn
    await c.request('chat.send', { sessionKey: MAIN, message: 'warm', idempotencyKey: 'warm' });
    await c.waitForRunEnd('warm');
    h.fake.failWith = 503;
    await expect(c.request('chat.send', { sessionKey: MAIN, message: 'try', idempotencyKey: 'retry' })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    h.fake.failWith = null;
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'try', idempotencyKey: 'retry' })).toEqual({ runId: 'retry', status: 'started' });
    await c.waitForRunEnd('retry');
  });

  it('keeps a send whose POST got no answer, and sends it again under the same key: Hermes replays the run it took', async () => {
    const c = await setup({ env: { HERMES_SIDECAR_HERMES_TIMEOUT_MS: '300' } });
    await c.request('chat.send', { sessionKey: MAIN, message: 'warm', idempotencyKey: 'warm2' });
    await c.waitForRunEnd('warm2');
    // Hermes takes the run at once, but its answer comes after the sidecar stopped waiting
    h.fake.delayNext('POST', '/v1/runs', 600, { mode: 'after' });
    const err = await c.request('chat.send', { sessionKey: MAIN, message: 'again', idempotencyKey: 'net' }).catch((e: RpcError) => e);
    expect(err).toBeInstanceOf(RpcError);
    expect((err as RpcError).code).toBe('UNAVAILABLE');
    expect(h.sidecar.ctx.state.send('net')).toMatchObject({ status: 'lost', pendingText: 'again', hermesRunId: null, postAttempted: true });
    const taken = [...h.fake.store.runs.values()].filter((r) => r.input === 'again');
    expect(taken).toHaveLength(1);
    await sleep(700);
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'again', idempotencyKey: 'net' })).toEqual({ runId: 'net', status: 'started' });
    await c.waitForRunEnd('net');
    // Two POSTs with the same key and body, one run in Hermes: the second POST was its replay
    expect(h.sidecar.ctx.state.send('net')).toMatchObject({ status: 'completed', pendingText: null, hermesRunId: taken[0].id });
    const posts = runPosts().filter((r) => r.headers['idempotency-key'] === 'net');
    expect(posts).toHaveLength(2);
    expect(new Set(posts.map((r) => JSON.stringify(r.body))).size).toBe(1);
    expect([...h.fake.store.runs.values()].filter((r) => r.input === 'again')).toHaveLength(1);
  });

  it('keeps nothing of a send that never reached Hermes (Hermes down), so a resend posts it', async () => {
    const c = await setup();
    await c.request('chat.send', { sessionKey: MAIN, message: 'warm', idempotencyKey: 'warm3' });
    await c.waitForRunEnd('warm3');
    await h.fake.down();
    await expect(c.request('chat.send', { sessionKey: MAIN, message: 'later', idempotencyKey: 'down' })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(h.sidecar.ctx.state.send('down')).toBeNull();
    await h.fake.up();
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'later', idempotencyKey: 'down' })).toEqual({ runId: 'down', status: 'started' });
    await c.waitForRunEnd('down');
  });
});

describe('a sidecar restart', () => {
  it('resumes a run it was streaming, and starts the send that was queued', async () => {
    const c = await setup();
    // The run waits at a gate until the new client is connected: however long the restart takes
    script({ delta: 'before ' }, { gate: 'restarted' }, { delta: 'after' }, { complete: 'before after' });
    script({ complete: 'queued one done' });
    await c.request('chat.send', { sessionKey: MAIN, message: 'survive', idempotencyKey: 'r1' });
    await c.request('chat.send', { sessionKey: MAIN, message: 'queued', idempotencyKey: 'r2' });
    await c.waitFor(() => c.runKinds('r1').includes('chat:delta'));
    await h.restart();
    const next = await h.client();
    h.fake.store.openGate('restarted');
    await next.waitForRunEnd('r1');
    await next.waitForRunEnd('r2');
    expect(next.runKinds('r1')).toContain('chat:final');
    expect(next.runKinds('r2')).toContain('chat:final');
    const deltas = next.runEvents('r1').filter((e) => (e.payload as { state?: string }).state === 'delta').map((e) => (e.payload as { deltaText: string }).deltaText);
    expect(deltas).toEqual(['after']);
    expect(runPosts()).toHaveLength(2);
    const read = await history(next);
    expect(read.messages.filter((m) => m.__openclaw.runTerminal).map((m) => m.__openclaw.runId)).toEqual(['r1', 'r2']);
  });
});

describe('a session deleted in Hermes', () => {
  it('starts the main conversation over in a new Hermes session', async () => {
    const c = await setup();
    await c.request('chat.send', { sessionKey: MAIN, message: 'first life', idempotencyKey: 'life-1' });
    await c.waitForRunEnd('life-1');
    const old = h.sidecar.ctx.state.session(MAIN)!.sessionId!;
    h.fake.store.deleteSession(old);
    // History reads as empty, as a reset conversation does, under a session id of its own, so a
    // tab still holding the deleted transcript lets it go
    expect(await history(c)).toMatchObject({ sessionId: `hermes-deleted:${old}`, messages: [], hasMore: false });
    expect(await history(c)).toMatchObject({ sessionId: `hermes-deleted:${old}`, messages: [] });
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'second life', idempotencyKey: 'life-2' })).toEqual({ runId: 'life-2', status: 'started' });
    await c.waitForRunEnd('life-2');
    const now = h.sidecar.ctx.state.session(MAIN)!.sessionId!;
    expect(now).not.toBe(old);
    const read = await history(c);
    expect(read.sessionId).toBe(now);
    expect(read.messages.map((m) => m.idempotencyKey).filter(Boolean)).toEqual(['life-2:user']);
  });

  it('refuses a send to another conversation that is gone, and reads it as empty', async () => {
    h = await startHarness({ seed: (fake) => fake.store.seedTurn(fake.store.createSession({ id: 'doomed' }).id, 'q', 'a') });
    const c = await h.client();
    const key = 'agent:hermes:direct:doomed';
    expect((await history(c, { sessionKey: key })).messages).toHaveLength(2);
    h.fake.store.deleteSession('doomed');
    await expect(c.request('chat.send', { sessionKey: key, message: 'hello?', idempotencyKey: 'gone-1' }))
      .rejects.toMatchObject({ code: 'NOT_FOUND', message: 'this Hermes session was deleted' });
    expect(h.sidecar.ctx.state.send('gone-1')).toBeNull();
    expect(await history(c, { sessionKey: key })).toMatchObject({ sessionId: 'hermes-deleted:doomed', messages: [], hasMore: false });
  });
});

describe('chat.history and chat.message.get', () => {
  it('reports a compression rotation under a cursor as windowReset with the new session id', async () => {
    const c = await setup();
    for (let i = 0; i < 4; i++) {
      await c.request('chat.send', { sessionKey: MAIN, message: `turn ${i}`, idempotencyKey: `t${i}` });
      await c.waitForRunEnd(`t${i}`);
    }
    const tail = await history(c, { limit: 2 });
    expect(tail.olderCursor).toBeTruthy();
    const before = tail.sessionId!;
    const rotated = h.fake.store.rotate(before);
    const page = await history(c, { limit: 2, cursor: tail.olderCursor });
    expect(page.windowReset).toBe(true);
    expect(page.sessionId).toBe(rotated.id);
    expect(page.messages.length).toBeGreaterThan(0);
    expect(page.hasMore).toBe(true);
    // The map follows the rotation
    expect(h.sidecar.ctx.state.session(MAIN)?.sessionId).toBe(rotated.id);
  });

  it('refuses a cursor that is not one, and answers not_found for unknown messages', async () => {
    const c = await setup();
    await c.request('chat.send', { sessionKey: MAIN, message: 'hello', idempotencyKey: 'm1' });
    await c.waitForRunEnd('m1');
    await expect(history(c, { cursor: 'garbage' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(await c.request('chat.message.get', { sessionKey: MAIN, messageId: 'h999999' })).toEqual({ ok: false, unavailableReason: 'not_found' });
    expect(await c.request('chat.message.get', { sessionKey: MAIN, messageId: '../../v1/runs' })).toEqual({ ok: false, unavailableReason: 'not_found' });
    expect(await c.request('chat.message.get', { sessionKey: 'agent:hermes:nothing', messageId: 'h1' })).toEqual({ ok: false, unavailableReason: 'not_found' });
    const read = await history(c);
    const reply = read.messages.at(-1)!;
    expect(await c.request('chat.message.get', { sessionKey: MAIN, messageId: reply.__openclaw.id })).toMatchObject({ ok: true, message: { role: 'assistant', __openclaw: { id: reply.__openclaw.id, runId: 'm1', runTerminal: true } } });
  });
});
