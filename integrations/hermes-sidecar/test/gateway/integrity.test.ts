/**
 * Send, binding and mapping integrity under races, restarts and Hermes-side deletions
 * (PR #582 review, round 1).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { sleep, startHarness, type Frame, type GatewayClient, type Harness, type HarnessOptions } from '../helpers/harness.js';

const MAIN = 'agent:hermes:main';

type History = {
  sessionId?: string;
  messages: Array<Record<string, unknown> & { role: string; content: Array<{ type: string; text?: string }>; __openclaw: { id: string; runId?: string; runTerminal?: boolean } }>;
  inFlightRun?: { runId: string; text: string };
};

let h: Harness;
afterEach(async () => {
  if (h) await fs.chmod(h.stateDir, 0o700).catch(() => {});
  await h?.close();
});

async function setup(options: HarnessOptions = {}): Promise<GatewayClient> {
  h = await startHarness(options);
  return h.client();
}

const runPosts = () => h.fake.requests.filter((r) => r.method === 'POST' && r.path === '/v1/runs');
const textOf = (frame: Frame | undefined) => (frame?.payload as { message?: { content?: Array<{ text?: string }> } } | undefined)?.message?.content?.[0]?.text;

describe('binding a send to its own prompt', () => {
  it('does not take an older turn with the same words for the new prompt', async () => {
    const c = await setup({
      seed: (fake) => {
        const s = fake.store.createSession({ id: 'imported' });
        fake.store.appendRow(s.id, { role: 'user', content: 'continue' });
        fake.store.appendRow(s.id, { role: 'assistant', content: 'old answer', finish_reason: 'stop' });
      },
    });
    const key = 'agent:hermes:direct:imported';
    h.fake.store.scripts.push([{ gate: 'mid' }, { complete: 'new answer' }]);
    await c.request('chat.send', { sessionKey: key, message: 'continue', idempotencyKey: 'same-words' });
    await c.waitFor(() => c.runKinds('same-words').includes('chat:status'));
    await sleep(30);
    // A read while the run goes binds the prompt: the new one, not the old one
    const during = await c.request('chat.history', { sessionKey: key, limit: 50 }) as History;
    expect(during.messages.map((m) => m.idempotencyKey ?? null)).toEqual([null, null, 'same-words:user']);
    h.fake.store.openGate('mid');
    await c.waitForRunEnd('same-words');
    const final = c.streamEvents('same-words').find((e) => (e.payload as { state?: string }).state === 'final');
    expect(textOf(final)).toBe('new answer');
    const after = await c.request('chat.history', { sessionKey: key, limit: 50 }) as History;
    expect(after.messages.map((m) => [m.role, m.__openclaw.runId ?? null, m.__openclaw.runTerminal ?? false])).toEqual([
      ['user', null, false], ['assistant', null, false], ['user', 'same-words', false], ['assistant', 'same-words', true],
    ]);
  });
});

describe('the idempotency key is reserved before anything waits', () => {
  it('answers a duplicate sent while the first is still creating its session with in_flight, and posts once', async () => {
    const c = await setup();
    h.fake.delayNext('POST', '/api/sessions', 150);
    const [a, b] = await Promise.all([
      c.request('chat.send', { sessionKey: MAIN, message: 'once', idempotencyKey: 'dup-race' }),
      c.request('chat.send', { sessionKey: MAIN, message: 'once', idempotencyKey: 'dup-race' }),
    ]);
    expect(a).toEqual({ runId: 'dup-race', status: 'started' });
    expect(b).toEqual({ runId: 'dup-race', status: 'in_flight' });
    await c.waitForRunEnd('dup-race');
    await sleep(50);
    expect(runPosts()).toHaveLength(1);
  });

  it('refuses the same key for another session while the first send is still waiting, and keeps the first send', async () => {
    const c = await setup({ seed: (fake) => fake.store.createSession({ id: 'other' }) });
    h.fake.delayNext('POST', '/api/sessions', 150);
    const [a, b] = await Promise.allSettled([
      c.request('chat.send', { sessionKey: MAIN, message: 'to main', idempotencyKey: 'cross' }),
      c.request('chat.send', { sessionKey: 'agent:hermes:direct:other', message: 'to other', idempotencyKey: 'cross' }),
    ]);
    expect(a).toEqual({ status: 'fulfilled', value: { runId: 'cross', status: 'started' } });
    expect(b.status).toBe('rejected');
    expect((b as PromiseRejectedResult).reason).toMatchObject({ code: 'INVALID_REQUEST', message: 'idempotencyKey was already used for another session' });
    await c.waitForRunEnd('cross');
    expect(runPosts()).toHaveLength(1);
    expect(h.sidecar.ctx.state.send('cross')).toMatchObject({ sessionKey: MAIN, status: 'completed' });
  });
});

describe('a queued send', () => {
  it('is on disk before it is acknowledged', async () => {
    const c = await setup();
    h.fake.store.scripts.push([{ hang: true }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'long', idempotencyKey: 'q-a' });
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'waiting', idempotencyKey: 'q-b' })).toEqual({ runId: 'q-b', status: 'started' });
    // A crash now must not lose it: read the file as a restarted sidecar would
    const onDisk = JSON.parse(await fs.readFile(path.join(h.stateDir, 'state.json'), 'utf8')) as { sends: Record<string, { status: string; pendingText: string }> };
    expect(onDisk.sends['q-b']).toMatchObject({ status: 'queued', pendingText: 'waiting' });
    await c.request('chat.abort', { sessionKey: MAIN });
  });

  it('is refused, and not kept, when it cannot be written', async () => {
    const c = await setup();
    h.fake.store.scripts.push([{ hang: true }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'long', idempotencyKey: 'w-a' });
    await fs.chmod(h.stateDir, 0o500);
    await expect(c.request('chat.send', { sessionKey: MAIN, message: 'waiting', idempotencyKey: 'w-b' })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(h.sidecar.ctx.state.send('w-b')).toBeNull();
    await fs.chmod(h.stateDir, 0o700);
    expect(await c.request('chat.abort', { sessionKey: MAIN })).toEqual({ ok: true, aborted: true, runIds: ['w-a'] });
  });

  it('that fails before its POST can be sent again under the same key', async () => {
    const c = await setup();
    h.fake.store.scripts.push([{ hang: true }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'long', idempotencyKey: 'f-a' });
    await c.request('chat.send', { sessionKey: MAIN, message: 'next', idempotencyKey: 'f-b' });
    await fs.chmod(h.stateDir, 0o500);
    await c.request('chat.abort', { sessionKey: MAIN, runId: 'f-a' });
    await c.waitForRunEnd('f-b');
    expect(c.streamKinds('f-b').at(-1)).toBe('chat:error');
    await fs.chmod(h.stateDir, 0o700);
    expect(h.sidecar.ctx.state.send('f-b')).toBeNull();
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'next', idempotencyKey: 'f-b' })).toEqual({ runId: 'f-b', status: 'started' });
    await c.waitFor(() => c.streamKinds('f-b').includes('chat:final'));
  });
});

describe('a restart mid-run', () => {
  it('restores the streamed text and the frame numbering, so the live view goes on where it was', async () => {
    const c = await setup();
    h.fake.store.scripts.push([{ delta: 'Hello ' }, { gate: 'after-restart' }, { delta: 'world' }, { complete: 'Hello world' }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'greet', idempotencyKey: 'resume-text' });
    await c.waitFor(() => c.streamKinds('resume-text').includes('chat:delta'));
    const before = Math.max(...c.streamEvents('resume-text').map((e) => (e.payload as { seq: number }).seq));
    await h.restart();
    const next = await h.client();
    const read = await next.request('chat.history', { sessionKey: MAIN, limit: 20 }) as History;
    expect(read.inFlightRun).toMatchObject({ runId: 'resume-text', text: 'Hello ' });
    h.fake.store.openGate('after-restart');
    await next.waitForRunEnd('resume-text');
    const resumed = next.streamEvents('resume-text');
    const delta = resumed.find((e) => (e.payload as { state?: string }).state === 'delta')!.payload as Record<string, unknown>;
    expect(delta).toMatchObject({ deltaText: 'world' });
    expect(delta).not.toHaveProperty('message');
    expect(delta).not.toHaveProperty('replace');
    for (const frame of resumed) expect((frame.payload as { seq: number }).seq).toBeGreaterThan(before);
  });
});

describe('one Hermes session, one key', () => {
  it('refuses a direct key that names the session main already maps', async () => {
    const c = await setup();
    await c.request('chat.send', { sessionKey: MAIN, message: 'first', idempotencyKey: 'alias-1' });
    await c.waitForRunEnd('alias-1');
    const sid = h.sidecar.ctx.state.session(MAIN)!.sessionId!;
    const alias = `agent:hermes:direct:${sid}`;
    await expect(c.request('chat.send', { sessionKey: alias, message: 'again', idempotencyKey: 'alias-2' }))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringContaining(MAIN) });
    await expect(c.request('chat.history', { sessionKey: alias })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(h.sidecar.ctx.state.session(alias)).toBeNull();
    expect(runPosts()).toHaveLength(1);
  });
});

describe('a direct conversation deleted in Hermes', () => {
  it('stays gone: a second send is NOT_FOUND too, and no session is made for it', async () => {
    const c = await setup({ seed: (fake) => fake.store.seedTurn(fake.store.createSession({ id: 'doomed' }).id, 'q', 'a') });
    const key = 'agent:hermes:direct:doomed';
    await c.request('chat.history', { sessionKey: key });
    h.fake.store.deleteSession('doomed');
    for (const idempotencyKey of ['gone-1', 'gone-2']) {
      await expect(c.request('chat.send', { sessionKey: key, message: 'hello?', idempotencyKey })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
    // A read first, then a send: the same
    await c.request('chat.history', { sessionKey: key });
    await expect(c.request('chat.send', { sessionKey: key, message: 'hello?', idempotencyKey: 'gone-3' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(h.fake.requests.filter((r) => r.method === 'POST' && r.path === '/api/sessions')).toHaveLength(0);
    expect(runPosts()).toHaveLength(0);
  });
});

describe('a history read that answers after main moved to a new session', () => {
  async function mainOnA(c: GatewayClient): Promise<string> {
    await c.request('chat.send', { sessionKey: MAIN, message: 'on A', idempotencyKey: 'on-a' });
    await c.waitForRunEnd('on-a');
    return h.sidecar.ctx.state.session(MAIN)!.sessionId!;
  }

  async function moveMainToB(c: GatewayClient, a: string): Promise<string> {
    h.fake.store.deleteSession(a);
    await c.request('chat.send', { sessionKey: MAIN, message: 'on B', idempotencyKey: 'on-b' });
    await c.waitForRunEnd('on-b');
    const b = h.sidecar.ctx.state.session(MAIN)!.sessionId!;
    expect(b).not.toBe(a);
    return b;
  }

  it('does not drop the new session when its late answer is "A is gone"', async () => {
    const c = await setup();
    const a = await mainOnA(c);
    h.fake.delayNext('GET', '/api/sessions/:id/messages', 400, { mode: 'before' });
    const late = c.request('chat.history', { sessionKey: MAIN, limit: 20 }) as Promise<History>;
    await sleep(40);
    const b = await moveMainToB(c, a);
    const read = await late;
    expect(h.sidecar.ctx.state.session(MAIN)?.sessionId).toBe(b);
    expect(read.sessionId).toBe(b);
  });

  it('does not put A back on main when its late answer is A\'s page', async () => {
    const c = await setup();
    const a = await mainOnA(c);
    h.fake.delayNext('GET', '/api/sessions/:id/messages', 400, { mode: 'after' });
    const late = c.request('chat.history', { sessionKey: MAIN, limit: 20 }) as Promise<History>;
    await sleep(40);
    const b = await moveMainToB(c, a);
    const read = await late;
    expect(h.sidecar.ctx.state.session(MAIN)?.sessionId).toBe(b);
    expect(read.sessionId).toBe(b);
  });
});

