/**
 * HS-01: what a send and a lifecycle change on the same key do when they overlap (src/methods/
 * sessions.ts, "Sends and lifecycle changes on one key"; docs/sessions.md). Each race is pinned with the
 * fake's held requests and gates, not with timing.
 */
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DISCARD_RETRY_MS } from '../../src/core/sessionDirectory.js';
import { LIFE_RECHECK, MAX_LIFE, MAX_PREFS, RESET_DEADLINE_MS, resetLimits } from '../../src/methods/sessions.js';
import { writeFileAtomic } from '../../src/state/atomic.js';
import { sleep, startHarness, type GatewayClient, type Harness } from '../helpers/harness.js';

let h: Harness;
afterEach(async () => {
  await h?.close();
});

const MAIN = 'agent:hermes:main';
const child = () => `agent:hermes:subagent:${randomUUID()}`;
/** The run manager's refusal of a message sent before its conversation was reset (runManager.ts resetSinceSent). */
const RESET_SINCE_SENT = 'this message was first sent before this conversation was reset; send it again as a new message';

type Row = Record<string, unknown> & { key: string };

async function rowOf(c: GatewayClient, key: string): Promise<Row | undefined> {
  const list = await c.request('sessions.list', { limit: 200 }) as { sessions: Row[] };
  return list.sessions.find((r) => r.key === key);
}

function runBodies(): Array<Record<string, unknown>> {
  return h.fake.requests.filter((r) => r.method === 'POST' && r.path === '/v1/runs').map((r) => r.body as Record<string, unknown>);
}

function hermesIdOf(key: string): string {
  const id = h.sidecar.ctx.state.session(key)?.sessionId;
  if (!id) throw new Error(`${key} has no Hermes session`);
  return id;
}

/** Wait for something the fake does, which no frame announces (GatewayClient.waitFor looks on frames). */
async function until(test: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

/** Hermes sessions made so far (POST /api/sessions answered 201). */
const sessionsMade = () => h.fake.requests.filter((r) => r.method === 'POST' && r.path === '/api/sessions').length;

describe('a send during a reset', () => {
  it('chat.send taken while the reset makes the new session: the reset gives way, the turn stays in the conversation it was sent to', async () => {
    h = await startHarness();
    const c = await h.client();
    await c.request('chat.send', { sessionKey: MAIN, message: 'first', idempotencyKey: 'o-1' });
    await c.waitForRunEnd('o-1');
    const old = hermesIdOf(MAIN);
    const making = h.fake.holdNext('POST', '/api/sessions');
    const resetting = c.request('sessions.reset', { key: MAIN });
    await making.reached;
    // Taken now: it is posted to the session the key names now, the old one
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'during the reset', idempotencyKey: 'o-2' })).toEqual({ runId: 'o-2', status: 'started' });
    making.release();
    await expect(resetting).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringMatching(/sent while the conversation was being reset/) });
    await c.waitForRunEnd('o-2');
    expect(c.runKinds('o-2')).toContain('chat:final');
    expect(runBodies().at(-1)).toMatchObject({ session_id: old });
    expect(hermesIdOf(MAIN)).toBe(old);
    // The session made for the reset is removed again, after the refusal went out
    // (core/sessionDirectory.ts discard); history still holds both turns
    await until(() => h.fake.store.fenced.size === 1, 'the removal');
    expect([...h.fake.store.fenced]).not.toContain(old);
    expect(h.fake.store.sessions.has(old)).toBe(true);
    const read = await c.request('chat.history', { sessionKey: MAIN }) as { sessionId: string; messages: Array<{ role: string }> };
    expect(read.sessionId).toBe(old);
    expect(read.messages.filter((m) => m.role === 'user')).toHaveLength(2);
    // A reset now goes through
    const again = await c.request('sessions.reset', { key: MAIN }) as { sessionId: string };
    expect(hermesIdOf(MAIN)).toBe(again.sessionId);
  });

  it('chat.send taken while the reset waits for the stopped run to end: queued in the old conversation, the reset gives way', async () => {
    h = await startHarness();
    const c = await h.client();
    h.fake.store.scripts.push([{ hang: true }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'long', idempotencyKey: 'w-1' });
    await c.waitFor(() => h.sidecar.ctx.runs.snapshot(MAIN) !== null);
    const old = hermesIdOf(MAIN);
    // The read after the stopped run is held: the run is not over until it answers
    const readBack = h.fake.holdNext('GET', '/api/sessions/:id/messages');
    const resetting = c.request('sessions.reset', { key: MAIN });
    // The reset may give way as soon as the send is taken, before the read is released
    resetting.catch(() => {});
    await readBack.reached;
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'queued during the reset', idempotencyKey: 'w-2' })).toEqual({ runId: 'w-2', status: 'started' });
    readBack.release();
    await expect(resetting).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringMatching(/Reset again/) });
    // The stopped run ends once its read is answered, which may come after the reset's answer
    await c.waitFor(() => c.runKinds('w-1').includes('chat:aborted'), 5_000, 'the stopped run to end');
    await c.waitForRunEnd('w-2');
    expect(c.runKinds('w-2')).toContain('chat:final');
    expect(runBodies().at(-1)).toMatchObject({ session_id: old, input: 'queued during the reset' });
    expect(hermesIdOf(MAIN)).toBe(old);
    // Nothing was made for it: the reset gave way before it asked Hermes for a session
    expect(sessionsMade()).toBe(1);
  });

  it('a send taken and finished during a reset still stops it after its record was pruned', async () => {
    // One settled send kept: the next reservation drops the one before (state/store.ts pruneSends)
    h = await startHarness({ sidecar: { stateLimits: { maxSends: 1 } } });
    const c = await h.client();
    const other = child();
    await c.request('sessions.create', { key: MAIN });
    await c.request('sessions.create', { key: other });
    const old = hermesIdOf(MAIN);
    const making = h.fake.holdNext('POST', '/api/sessions');
    const resetting = c.request('sessions.reset', { key: MAIN });
    await making.reached;
    await c.request('chat.send', { sessionKey: MAIN, message: 'during the reset', idempotencyKey: 'pr-1' });
    await c.waitForRunEnd('pr-1');
    await c.waitFor(() => !h.sidecar.ctx.runs.isBusy(MAIN));
    await c.request('chat.send', { sessionKey: other, message: 'elsewhere', idempotencyKey: 'pr-2' });
    expect(h.sidecar.ctx.state.send('pr-1')).toBeNull();
    making.release();
    await expect(resetting).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringMatching(/Reset again/) });
    expect(hermesIdOf(MAIN)).toBe(old);
    expect(runBodies().find((b) => b.input === 'during the reset')).toMatchObject({ session_id: old });
  });

  it('a message whose POST got no answer before a reset is not sent to the new conversation', async () => {
    h = await startHarness({ env: { HERMES_SIDECAR_HERMES_TIMEOUT_MS: '300' } });
    const c = await h.client();
    await c.request('sessions.create', { key: MAIN });
    const old = hermesIdOf(MAIN);
    // Hermes takes the POST only after the sidecar gave up on its answer
    h.fake.delayNext('POST', '/v1/runs', 900);
    await expect(c.request('chat.send', { sessionKey: MAIN, message: 'slow one', idempotencyKey: 'u-1' })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(h.sidecar.ctx.state.send('u-1')).toMatchObject({ status: 'lost', sessionId: old });
    await until(() => [...h.fake.store.runs.values()].some((r) => r.input === 'slow one' && r.status === 'completed'), 'the late run');
    const { sessionId: fresh } = await c.request('sessions.reset', { key: MAIN }) as { sessionId: string };
    const posted = runBodies().length;
    // The same message again under the reset key: refused, typed and not retryable, nothing posted.
    // Nerve marks a refused send "Not sent" and the operator sends it again under a new key.
    await expect(c.request('chat.send', { sessionKey: MAIN, message: 'slow one', idempotencyKey: 'u-1' })).rejects.toMatchObject({
      code: 'INVALID_REQUEST', message: RESET_SINCE_SENT,
    });
    await expect(c.request('sessions.send', { key: MAIN, message: 'slow one', idempotencyKey: 'u-1' })).rejects.toMatchObject({
      code: 'INVALID_REQUEST', message: RESET_SINCE_SENT,
    });
    const retryableOf = (frames: typeof c.frames) => frames.filter((f) => f.type === 'res' && f.ok === false).map((f) => (f.error as { retryable?: boolean } | undefined)?.retryable);
    expect(retryableOf(c.frames).slice(-2)).toEqual([undefined, undefined]);
    expect(runBodies()).toHaveLength(posted);
    // It belongs to the conversation it was posted to, under that conversation's own key
    expect(h.sidecar.ctx.state.send('u-1')).toMatchObject({ sessionKey: `agent:hermes:direct:${old}`, sessionId: old, pendingText: null });
    // The operator sends it again as a new message: that goes to the new conversation
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'slow one', idempotencyKey: 'u-1b' })).toMatchObject({ status: 'started' });
    await c.waitForRunEnd('u-1b');
    expect(runBodies().at(-1)).toMatchObject({ session_id: fresh, input: 'slow one' });
    // The resend under the old key never went to the new conversation; only the new message did
    const toFresh = h.fake.requests.filter((r) => r.method === 'POST' && r.path === '/v1/runs' && (r.body as { session_id?: string }).session_id === fresh);
    expect(toFresh.map((r) => r.headers['idempotency-key'])).toEqual(['u-1b']);
    // A message that got no answer and was not reset since is still sent again, where it was posted
    h.fake.delayNext('POST', '/v1/runs', 900);
    await expect(c.request('chat.send', { sessionKey: MAIN, message: 'slow two', idempotencyKey: 'u-2' })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await until(() => [...h.fake.store.runs.values()].some((r) => r.input === 'slow two' && r.status === 'completed'), 'the late run');
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'slow two', idempotencyKey: 'u-2' })).toMatchObject({ runId: 'u-2', status: 'started' });
    expect(runBodies().filter((b) => b.input === 'slow two').every((b) => b.session_id === fresh)).toBe(true);
  });

  it('a resend after a reset stays refused once the send map pruned the message', async () => {
    // One settled send kept: any later send prunes the retired one (state/store.ts pruneSends)
    h = await startHarness({ env: { HERMES_SIDECAR_HERMES_TIMEOUT_MS: '300' }, sidecar: { stateLimits: { maxSends: 1 } } });
    const c = await h.client();
    const other = child();
    await c.request('sessions.create', { key: MAIN });
    await c.request('sessions.create', { key: other });
    h.fake.delayNext('POST', '/v1/runs', 900);
    await expect(c.request('chat.send', { sessionKey: MAIN, message: 'slow one', idempotencyKey: 'pr-u1' })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await until(() => [...h.fake.store.runs.values()].some((r) => r.input === 'slow one' && r.status === 'completed'), 'the late run');
    const { sessionId: fresh } = await c.request('sessions.reset', { key: MAIN }) as { sessionId: string };
    await c.request('chat.send', { sessionKey: other, message: 'elsewhere', idempotencyKey: 'pr-u2' });
    await c.waitForRunEnd('pr-u2');
    expect(h.sidecar.ctx.state.send('pr-u1')).toBeNull();
    // Still refused by both, from the pruned key the store remembers (state/store.ts retiredSend),
    // and nothing is posted: the message never reaches the new conversation
    const posted = runBodies().length;
    const efforts = h.sidecar.ctx.state.extension('sessions-efforts').size;
    await expect(c.request('sessions.send', { key: MAIN, message: 'slow one', idempotencyKey: 'pr-u1', thinking: 'high' })).rejects.toMatchObject({
      code: 'INVALID_REQUEST', message: RESET_SINCE_SENT,
    });
    await expect(c.request('chat.send', { sessionKey: MAIN, message: 'slow one', idempotencyKey: 'pr-u1' })).rejects.toMatchObject({
      code: 'INVALID_REQUEST', message: RESET_SINCE_SENT,
    });
    expect(runBodies()).toHaveLength(posted);
    expect(h.sidecar.ctx.state.extension('sessions-efforts').size).toBe(efforts);
    expect([...h.fake.store.runs.values()].filter((r) => r.input === 'slow one').map((r) => r.sessionId)).not.toContain(fresh);
    // A new key is a new message, as ever
    expect(await c.request('sessions.send', { key: MAIN, message: 'slow one', idempotencyKey: 'pr-u3' })).toMatchObject({ status: 'started' });
  });

  it('a resend after a reset is refused also when the send map pruned the message before the reset', async () => {
    h = await startHarness({ env: { HERMES_SIDECAR_HERMES_TIMEOUT_MS: '300' }, sidecar: { stateLimits: { maxSends: 1 } } });
    const c = await h.client();
    const other = child();
    await c.request('sessions.create', { key: MAIN });
    await c.request('sessions.create', { key: other });
    h.fake.delayNext('POST', '/v1/runs', 900);
    await expect(c.request('chat.send', { sessionKey: MAIN, message: 'slow one', idempotencyKey: 'pb-u1' })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await until(() => [...h.fake.store.runs.values()].some((r) => r.input === 'slow one' && r.status === 'completed'), 'the late run');
    // Pruned before the reset: the store remembers it got no answer, and where it was posted
    await c.request('chat.send', { sessionKey: other, message: 'elsewhere', idempotencyKey: 'pb-u2' });
    await c.waitForRunEnd('pb-u2');
    expect(h.sidecar.ctx.state.send('pb-u1')).toBeNull();
    const { sessionId: fresh } = await c.request('sessions.reset', { key: MAIN }) as { sessionId: string };
    const posted = runBodies().length;
    await expect(c.request('chat.send', { sessionKey: MAIN, message: 'slow one', idempotencyKey: 'pb-u1' })).rejects.toMatchObject({
      code: 'INVALID_REQUEST', message: RESET_SINCE_SENT,
    });
    await expect(c.request('sessions.send', { key: MAIN, message: 'slow one', idempotencyKey: 'pb-u1' })).rejects.toMatchObject({
      code: 'INVALID_REQUEST', message: RESET_SINCE_SENT,
    });
    expect(runBodies()).toHaveLength(posted);
    expect(runBodies().filter((b) => b.session_id === fresh)).toEqual([]);
  });

  it('a pruned message whose POST got no answer is sent again as it was, whatever effort comes with the resend', async () => {
    h = await startHarness({ env: { HERMES_SIDECAR_HERMES_TIMEOUT_MS: '300' }, sidecar: { stateLimits: { maxSends: 1 } } });
    const c = await h.client();
    const key = child();
    const other = child();
    await c.request('sessions.create', { key });
    await c.request('sessions.create', { key: other });
    // The first POST is cut before Hermes reads it, so the resend is sent again (runManager.ts `send`)
    const held = h.fake.holdNext('POST', '/v1/runs');
    const lost = c.request('sessions.send', { key, message: 'task', thinking: 'high', idempotencyKey: 'pe-1' });
    await held.reached;
    h.fake.dropConnections();
    await expect(lost).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(h.sidecar.ctx.state.send('pe-1')).toMatchObject({ status: 'lost', hermesRunId: null });
    await c.request('chat.send', { sessionKey: other, message: 'elsewhere', idempotencyKey: 'pe-2' });
    await c.waitForRunEnd('pe-2');
    expect(h.sidecar.ctx.state.send('pe-1')).toBeNull();
    // Its first request is repeated as it was (runManager.ts `post`, SendRecord.posted): the effort
    // given again is neither its run's nor the session's
    expect(await c.request('sessions.send', { key, message: 'task', thinking: 'low', idempotencyKey: 'pe-1' })).toMatchObject({ runId: 'pe-1', status: 'started' });
    await c.waitForRunEnd('pe-1');
    expect(runBodies().at(-1)).toMatchObject({ input: 'task', model_options: { reasoning: { effort: 'high' } } });
    expect((await rowOf(c, key))?.thinkingLevel).toBeUndefined();
    expect(h.sidecar.ctx.state.extension('sessions-efforts').get('pe-1')).toBeNull();
  });

  it('a message whose POST got no answer is sent again as it was, and a new message takes its own effort', async () => {
    h = await startHarness({ env: { HERMES_SIDECAR_HERMES_TIMEOUT_MS: '300' } });
    const c = await h.client();
    const key = child();
    await c.request('sessions.create', { key });
    h.fake.delayNext('POST', '/v1/runs', 900);
    await expect(c.request('sessions.send', { key, message: 'slow', thinking: 'high', idempotencyKey: 'rp-1' })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await until(() => [...h.fake.store.runs.values()].some((r) => r.input === 'slow' && r.status === 'completed'), 'the late run');
    expect(await c.request('sessions.send', { key, message: 'slow', thinking: 'low', idempotencyKey: 'rp-1' })).toMatchObject({ runId: 'rp-1', status: 'started' });
    await c.waitForRunEnd('rp-1');
    expect(runBodies().filter((b) => b.input === 'slow').map((b) => (b.model_options as { reasoning?: { effort?: string } } | undefined)?.reasoning?.effort)).toEqual(['high', 'high']);
    expect((await rowOf(c, key))?.thinkingLevel).toBeUndefined();
    // A new message with its own effort uses it, and makes it the session's
    expect(await c.request('sessions.send', { key, message: 'next', thinking: 'low', idempotencyKey: 'rp-2' })).toMatchObject({ status: 'started' });
    await c.waitForRunEnd('rp-2');
    expect(runBodies().at(-1)).toMatchObject({ input: 'next', model_options: { reasoning: { effort: 'low' } } });
    expect((await rowOf(c, key))?.thinkingLevel).toBe('low');
  });

  it('a reset that would be done after the client stopped waiting is refused and changes nothing', async () => {
    h = await startHarness();
    const c = await h.client();
    await c.request('sessions.create', { key: MAIN, label: 'Ops desk' });
    const old = hermesIdOf(MAIN);
    const before = new Set(h.fake.store.sessions.keys());
    const making = h.fake.holdNext('POST', '/api/sessions', { mode: 'after' });
    const resetting = c.request('sessions.reset', { key: MAIN });
    await making.reached;
    const id = [...h.fake.store.sessions.keys()].find((s) => !before.has(s))!;
    // Hermes took longer than the client waits (Nerve gives up after 30 s)
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now + RESET_DEADLINE_MS + 1_000);
    try {
      making.release();
      await expect(resetting).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringMatching(/took too long/) });
    } finally {
      clock.mockRestore();
    }
    const refusal = c.frames.filter((f) => f.type === 'res' && f.ok === false).at(-1);
    expect((refusal?.error as { retryable?: boolean } | undefined)?.retryable).toBe(true);
    expect(hermesIdOf(MAIN)).toBe(old);
    expect(h.fake.store.sessions.get(old)?.title).toBe('Ops desk');
    await until(() => h.fake.store.fenced.has(id), 'the removal');
  });

  it('a reset that waited past its deadline stops nothing and makes nothing', async () => {
    h = await startHarness();
    const c = await h.client();
    await c.request('sessions.create', { key: MAIN });
    h.fake.store.scripts.push([{ gate: 'going' }, { complete: 'first done' }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'going', idempotencyKey: 'dl-1' });
    await c.request('chat.send', { sessionKey: MAIN, message: 'queued', idempotencyKey: 'dl-2' });
    // A rename holds the key's queue; the reset waits behind it
    const renaming = h.fake.holdNext('PATCH', '/api/sessions/:id');
    const patching = c.request('sessions.patch', { key: MAIN, label: 'Ops' });
    await renaming.reached;
    const madeBefore = sessionsMade();
    const resetting = c.request('sessions.reset', { key: MAIN });
    await c.request('agents.list', {});
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now + RESET_DEADLINE_MS + 1_000);
    try {
      renaming.release();
      await patching;
      await expect(resetting).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringMatching(/took too long/) });
    } finally {
      clock.mockRestore();
    }
    // The run going and the message queued behind it were left alone
    expect(sessionsMade()).toBe(madeBefore);
    h.fake.store.openGate('going');
    await c.waitForRunEnd('dl-1');
    await c.waitForRunEnd('dl-2');
    expect(c.runKinds('dl-1')).toContain('chat:final');
    expect(c.runKinds('dl-2')).toContain('chat:final');
    expect(c.runKinds('dl-1')).not.toContain('chat:aborted');
    expect(c.runKinds('dl-2')).not.toContain('chat:aborted');
  });

  it('a reset waiting for the stopped run to end gives up at its deadline, not later', async () => {
    h = await startHarness();
    const c = await h.client();
    await c.request('sessions.create', { key: MAIN });
    const old = hermesIdOf(MAIN);
    h.fake.store.scripts.push([{ hang: true }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'going', idempotencyKey: 'dq-1' });
    await c.waitFor(() => h.sidecar.ctx.runs.snapshot(MAIN) !== null);
    // The read after the stopped run is held: the run is not over until it answers
    const readBack = h.fake.holdNext('GET', '/api/sessions/:id/messages');
    const madeBefore = sessionsMade();
    const resetting = c.request('sessions.reset', { key: MAIN });
    await readBack.reached;
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now + RESET_DEADLINE_MS + 1_000);
    try {
      await expect(resetting).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringMatching(/took too long/) });
    } finally {
      clock.mockRestore();
    }
    readBack.release();
    await c.waitForRunEnd('dq-1');
    expect(sessionsMade()).toBe(madeBefore);
    expect(hermesIdOf(MAIN)).toBe(old);
  });

  /** How a request ended, or that it had not within `ms`. */
  const within = (request: Promise<unknown>, ms: number) => Promise.race([request.then(() => 'answered', (err: unknown) => err), sleep(ms).then(() => 'still waiting')]);

  it('a reset whose new session Hermes is slow to make is answered at its deadline, and that session removed', async () => {
    h = await startHarness();
    const c = await h.client();
    await c.request('sessions.create', { key: MAIN });
    const old = hermesIdOf(MAIN);
    const before = new Set(h.fake.store.sessions.keys());
    resetLimits.deadlineMs = 300;
    try {
      // Hermes makes the session, and its answer is held past the deadline
      const making = h.fake.holdNext('POST', '/api/sessions', { mode: 'after' });
      const resetting = c.request('sessions.reset', { key: MAIN });
      await making.reached;
      expect(await within(resetting, 2_000)).toMatchObject({ code: 'UNAVAILABLE', message: expect.stringMatching(/took too long/) });
      const made = [...h.fake.store.sessions.keys()].find((id) => !before.has(id))!;
      making.release();
      // The session made after the client stopped waiting is removed, and the key keeps its conversation
      await until(() => h.fake.store.fenced.has(made), 'the removal');
      expect(hermesIdOf(MAIN)).toBe(old);
    } finally {
      resetLimits.deadlineMs = RESET_DEADLINE_MS;
    }
  });

  it('a reset waiting in its key\'s queue is answered at its deadline, and does nothing when its turn comes', async () => {
    h = await startHarness();
    const c = await h.client();
    await c.request('sessions.create', { key: MAIN });
    const old = hermesIdOf(MAIN);
    h.fake.store.scripts.push([{ gate: 'going' }, { complete: 'done' }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'going', idempotencyKey: 'dw-1' });
    resetLimits.deadlineMs = 300;
    try {
      const renaming = h.fake.holdNext('PATCH', '/api/sessions/:id');
      const patching = c.request('sessions.patch', { key: MAIN, label: 'Ops' });
      await renaming.reached;
      const madeBefore = sessionsMade();
      const resetting = c.request('sessions.reset', { key: MAIN });
      expect(await within(resetting, 2_000)).toMatchObject({ code: 'UNAVAILABLE', message: expect.stringMatching(/took too long/) });
      renaming.release();
      await patching;
      // Its turn came after the rename: nothing stopped, nothing made
      await c.request('sessions.patch', { key: MAIN });
      expect(sessionsMade()).toBe(madeBefore);
      expect(hermesIdOf(MAIN)).toBe(old);
    } finally {
      resetLimits.deadlineMs = RESET_DEADLINE_MS;
    }
    h.fake.store.openGate('going');
    await c.waitForRunEnd('dw-1');
    expect(c.runKinds('dw-1')).toContain('chat:final');
    expect(c.runKinds('dw-1')).not.toContain('chat:aborted');
  });

  it('a rename asked during a reset wins over the label the reset moves after it', async () => {
    h = await startHarness();
    const c = await h.client();
    await c.request('sessions.create', { key: MAIN, label: 'Ops desk' });
    const old = hermesIdOf(MAIN);
    const making = h.fake.holdNext('POST', '/api/sessions');
    const resetting = c.request('sessions.reset', { key: MAIN });
    await making.reached;
    // Waits for the reset (the key's queue); the label move is queued after it
    const renaming = c.request('sessions.patch', { key: MAIN, label: 'Renamed' });
    await c.request('agents.list', {});
    making.release();
    const { sessionId: fresh } = await resetting as { sessionId: string };
    expect(await renaming).toMatchObject({ ok: true });
    await c.request('sessions.patch', { key: MAIN });
    expect(h.fake.store.sessions.get(fresh)?.title).toBe('Renamed');
    expect(h.fake.store.sessions.get(old)?.title).toBe('Ops desk');
    expect(await rowOf(c, MAIN)).toMatchObject({ label: 'Renamed', sessionId: fresh });
    expect(h.fake.requests.filter((r) => r.method === 'PATCH' && r.path === `/api/sessions/${old}`)).toEqual([]);
  });

  it('sessions.send during a reset waits for it, then goes to the new session', async () => {
    h = await startHarness();
    const c = await h.client();
    const key = child();
    await c.request('sessions.create', { key, parentSessionKey: MAIN });
    const old = hermesIdOf(key);
    const making = h.fake.holdNext('POST', '/api/sessions');
    const resetting = c.request('sessions.reset', { key });
    await making.reached;
    const sending = c.request('sessions.send', { key, message: 'after the reset', idempotencyKey: 's-1' });
    // A socket's frames reach their handlers in order (protocol/endpoint.ts onMessage), so once this
    // answers, the send is in the sidecar and waiting on the reset (a send let through would post now)
    await c.request('agents.list', {});
    expect(runBodies().filter((b) => b.input === 'after the reset')).toEqual([]);
    making.release();
    const { sessionId: fresh } = await resetting as { sessionId: string };
    expect(await sending).toEqual({ runId: 's-1', status: 'started' });
    expect(fresh).not.toBe(old);
    expect(runBodies().at(-1)).toMatchObject({ session_id: fresh });
  });
});

describe('a session made here has one key', () => {
  /** The id of the session Hermes made since `before` was taken. */
  const madeSince = (before: Set<string>) => [...h.fake.store.sessions.keys()].find((id) => !before.has(id))!;
  /**
   * A listing that reads Hermes itself, not through the directory's list (which leaves a session
   * being made out, core/sessionDirectory.ts listHermes), and maps what it finds.
   */
  const anotherListing = async () => {
    h.sidecar.ctx.directory.invalidate();
    expect((await h.sidecar.ctx.directory.listHermes()).some((s) => !h.sidecar.ctx.state.sessionByHermesId(s.id) && s.title === null && s.id.startsWith('api_'))).toBe(false);
    const { sessions } = await h.sidecar.ctx.hermes.sessions.list({ limit: 200 });
    for (const session of sessions) h.sidecar.ctx.directory.keyFor(session);
  };

  it('a child Hermes made but has not answered for is not listed, and keeps the key it was made for', async () => {
    h = await startHarness();
    const c = await h.client();
    const key = child();
    const before = new Set(h.fake.store.sessions.keys());
    const making = h.fake.holdNext('POST', '/api/sessions', { mode: 'after' });
    const creating = c.request('sessions.create', { key, parentSessionKey: MAIN });
    await making.reached;
    const id = madeSince(before);
    const during = await c.request('sessions.list', { limit: 200 }) as { sessions: Row[] };
    expect(during.sessions.some((r) => r.sessionId === id)).toBe(false);
    await anotherListing();
    expect(h.sidecar.ctx.state.session(`agent:hermes:direct:${id}`)).not.toBeNull();
    making.release();
    expect(await creating).toMatchObject({ key, sessionId: id });
    const after = await c.request('sessions.list', { limit: 200 }) as { sessions: Row[] };
    expect(after.sessions.filter((r) => r.sessionId === id).map((r) => r.key)).toEqual([key]);
    expect(h.sidecar.ctx.state.session(`agent:hermes:direct:${id}`)).toBeNull();
    expect(h.sidecar.ctx.state.sessionByHermesId(id)?.key).toBe(key);
  });

  it('a reset\'s new session is listed under the reset key only', async () => {
    h = await startHarness();
    const c = await h.client();
    await c.request('sessions.create', { key: MAIN });
    const old = hermesIdOf(MAIN);
    const before = new Set(h.fake.store.sessions.keys());
    const making = h.fake.holdNext('POST', '/api/sessions', { mode: 'after' });
    const resetting = c.request('sessions.reset', { key: MAIN });
    await making.reached;
    const id = madeSince(before);
    const during = await c.request('sessions.list', { limit: 200 }) as { sessions: Row[] };
    expect(during.sessions.some((r) => r.sessionId === id)).toBe(false);
    await anotherListing();
    making.release();
    expect(await resetting).toMatchObject({ sessionId: id });
    const after = await c.request('sessions.list', { limit: 200 }) as { sessions: Row[] };
    expect(after.sessions.filter((r) => r.sessionId === id).map((r) => r.key)).toEqual([MAIN]);
    expect(after.sessions.filter((r) => r.sessionId === old).map((r) => r.key)).toEqual([`agent:hermes:direct:${old}`]);
    expect(h.sidecar.ctx.state.session(`agent:hermes:direct:${id}`)).toBeNull();
  });
});

describe('a reset during queued sends', () => {
  it('stops the run going and drops what is queued; nothing is posted to the new session', async () => {
    h = await startHarness();
    const c = await h.client();
    const key = child();
    await c.request('sessions.create', { key, parentSessionKey: MAIN });
    h.fake.store.scripts.push([{ gate: 'never' }, { complete: 'late' }]);
    await c.request('sessions.send', { key, message: 'going', idempotencyKey: 'q-1' });
    await c.request('sessions.send', { key, message: 'queued 1', idempotencyKey: 'q-2' });
    await c.request('chat.send', { sessionKey: key, message: 'queued 2', idempotencyKey: 'q-3' });
    const posted = runBodies().length;
    const { sessionId: fresh } = await c.request('sessions.reset', { key }) as { sessionId: string };
    for (const runId of ['q-1', 'q-2', 'q-3']) {
      await c.waitForRunEnd(runId);
      expect(c.runKinds(runId), runId).toContain('chat:aborted');
    }
    expect(runBodies()).toHaveLength(posted);
    expect(h.sidecar.ctx.state.send('q-2')?.status).toBe('cancelled');
    // The new conversation has no outcome and no turn
    expect((await rowOf(c, key))?.status).toBeUndefined();
    expect(await c.request('chat.history', { sessionKey: key })).toMatchObject({ sessionId: fresh, messages: [] });
  });

  it('refuses to reset a key that names one Hermes session, and makes nothing', async () => {
    h = await startHarness({ seed: (fake) => fake.store.seedTurn(fake.store.createSession({ id: 'from_app' }).id, 'q', 'a') });
    const c = await h.client();
    await expect(c.request('sessions.reset', { key: 'agent:hermes:direct:from_app' })).rejects.toMatchObject({
      code: 'INVALID_REQUEST', message: expect.stringMatching(/names one Hermes session and cannot start over/),
    });
    // A conversation made without a key gets a direct key: it is that session's, too
    const made = await c.request('sessions.create', { label: 'keyless' }) as { key: string };
    await expect(c.request('sessions.reset', { key: made.key })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(sessionsMade()).toBe(1);
  });
});

describe('a send during a delete', () => {
  it('a run that reached Hermes first keeps the session: the delete is refused, the run goes on', async () => {
    h = await startHarness();
    const c = await h.client();
    const key = child();
    await c.request('sessions.create', { key });
    const id = hermesIdOf(key);
    const deleting = h.fake.holdNext('DELETE', '/api/sessions/:id');
    const removing = c.request('sessions.delete', { key });
    await deleting.reached;
    h.fake.store.scripts.push([{ gate: 'go' }, { complete: 'kept' }]);
    expect(await c.request('chat.send', { sessionKey: key, message: 'during the delete', idempotencyKey: 'd-1' })).toMatchObject({ status: 'started' });
    deleting.release();
    await expect(removing).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringMatching(/Hermes is running a turn/) });
    h.fake.store.openGate('go');
    await c.waitForRunEnd('d-1');
    expect(c.runKinds('d-1')).toContain('chat:final');
    expect(h.fake.store.sessions.has(id)).toBe(true);
    expect(hermesIdOf(key)).toBe(id);
  });

  it('a send after Hermes deleted the session fails NOT_FOUND, and nothing of it is kept', async () => {
    h = await startHarness();
    const c = await h.client();
    const key = child();
    await c.request('sessions.create', { key });
    // Hermes has deleted it; the answer is held
    const deleting = h.fake.holdNext('DELETE', '/api/sessions/:id', { mode: 'after' });
    const removing = c.request('sessions.delete', { key });
    await deleting.reached;
    await expect(c.request('chat.send', { sessionKey: key, message: 'too late', idempotencyKey: 'd-2' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    deleting.release();
    expect(await removing).toEqual({ ok: true, key, deleted: true, archived: [] });
    expect(h.sidecar.ctx.state.send('d-2')).toBeNull();
    expect(h.sidecar.ctx.state.session(key)).toBeNull();
    // sessions.send waits for the delete, then finds nothing
    await expect(c.request('sessions.send', { key, message: 'after it' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('a send\'s outcome belongs to its conversation', () => {
  it('a key deleted and created again does not report the deleted conversation\'s run', async () => {
    h = await startHarness();
    const c = await h.client();
    const key = child();
    await c.request('sessions.create', { key, parentSessionKey: MAIN });
    await c.request('sessions.send', { key, message: 'one', idempotencyKey: 'g-1' });
    await c.waitForRunEnd('g-1');
    expect(await rowOf(c, key)).toMatchObject({ status: 'done' });
    await c.request('sessions.delete', { key });
    await c.request('sessions.create', { key, parentSessionKey: MAIN });
    const fresh = await rowOf(c, key);
    expect(fresh?.status).toBeUndefined();
    expect(fresh?.endedAt).toBeUndefined();
    await c.request('sessions.send', { key, message: 'two', idempotencyKey: 'g-2' });
    await c.waitForRunEnd('g-2');
    expect(await rowOf(c, key)).toMatchObject({ status: 'done' });
  });

  it('a run that ends while Hermes is asked for the list shows its end in that list', async () => {
    h = await startHarness();
    const c = await h.client();
    const key = child();
    await c.request('sessions.create', { key, parentSessionKey: MAIN });
    h.fake.store.scripts.push([{ gate: 'end' }, { complete: 'ok' }]);
    await c.request('sessions.send', { key, message: 'x', idempotencyKey: 'l-1' });
    h.sidecar.ctx.directory.invalidate();
    const listing = h.fake.holdNext('GET', '/api/sessions');
    const reading = c.request('sessions.list', { limit: 200 }) as Promise<{ sessions: Row[] }>;
    await listing.reached;
    h.fake.store.openGate('end');
    await c.waitForRunEnd('l-1');
    listing.release();
    const row = (await reading).sessions.find((r) => r.key === key);
    expect(row).toMatchObject({ status: 'done', hasActiveRun: false });
  });

  it('a queued send that failed before Hermes took it is the conversation\'s outcome, with its error', async () => {
    h = await startHarness();
    const c = await h.client();
    const key = child();
    await c.request('sessions.create', { key, parentSessionKey: MAIN });
    h.fake.store.scripts.push([{ gate: 'first' }, { complete: 'done' }]);
    await c.request('sessions.send', { key, message: 'first', idempotencyKey: 'qf-1' });
    expect(await c.request('sessions.send', { key, message: 'second', idempotencyKey: 'qf-2' })).toEqual({ runId: 'qf-2', status: 'started' });
    // Hermes refuses the queued one when its turn comes
    h.fake.failNext('POST', '/v1/runs', 400, { code: 'invalid_request' });
    h.fake.store.openGate('first');
    await c.waitForRunEnd('qf-2');
    await until(() => !h.sidecar.ctx.runs.isBusy(key), 'the queue to empty');
    expect(h.sidecar.ctx.state.send('qf-2')).toMatchObject({ status: 'failed' });
    const row = await rowOf(c, key);
    expect(row).toMatchObject({ status: 'failed', lastRunError: expect.stringMatching(/failed \(400\)/) });
  });

  it('keeps a finished run\'s outcome on the row after the send map pruned the send', async () => {
    h = await startHarness({ sidecar: { stateLimits: { maxSends: 1 } } });
    const c = await h.client();
    const key = child();
    const other = child();
    await c.request('sessions.create', { key, parentSessionKey: MAIN });
    await c.request('sessions.create', { key: other });
    await c.request('sessions.send', { key, message: 'the task', idempotencyKey: 'po-1' });
    await c.waitForRunEnd('po-1');
    await until(() => !h.sidecar.ctx.runs.isBusy(key), 'the run to settle');
    await c.request('sessions.send', { key: other, message: 'elsewhere', idempotencyKey: 'po-2' });
    expect(h.sidecar.ctx.state.send('po-1')).toBeNull();
    expect(await rowOf(c, key)).toMatchObject({ status: 'done', endedAt: expect.any(Number) });
    // A reset starts the conversation over: no outcome until it has one of its own
    await c.request('sessions.reset', { key });
    expect((await rowOf(c, key))?.status).toBeUndefined();
  });

  it('a queued send whose POST got no answer is the conversation\'s outcome, also after its send is pruned', async () => {
    h = await startHarness({ env: { HERMES_SIDECAR_HERMES_TIMEOUT_MS: '300' }, sidecar: { stateLimits: { maxSends: 1 } } });
    const c = await h.client();
    const key = child();
    const other = child();
    await c.request('sessions.create', { key, parentSessionKey: MAIN });
    await c.request('sessions.create', { key: other });
    h.fake.store.scripts.push([{ gate: 'first' }, { complete: 'a done' }]);
    await c.request('sessions.send', { key, message: 'first', idempotencyKey: 'ql-a' });
    expect(await c.request('sessions.send', { key, message: 'second', idempotencyKey: 'ql-b' })).toEqual({ runId: 'ql-b', status: 'started' });
    // The queued send's POST, when its turn comes, gets no answer in time
    h.fake.delayNext('POST', '/v1/runs', 900);
    h.fake.store.openGate('first');
    await c.waitForRunEnd('ql-b');
    await until(() => !h.sidecar.ctx.runs.isBusy(key), 'the queue to empty');
    expect(h.sidecar.ctx.state.send('ql-b')).toMatchObject({ status: 'lost' });
    expect((await rowOf(c, key))?.status).toBe('failed');
    // Pruned: the row keeps the queued send's end, not the run before it
    await c.request('chat.send', { sessionKey: other, message: 'elsewhere', idempotencyKey: 'ql-c' });
    await c.waitForRunEnd('ql-c');
    expect(h.sidecar.ctx.state.send('ql-b')).toBeNull();
    expect(await rowOf(c, key)).toMatchObject({ status: 'failed', endedAt: expect.any(Number) });
  });

  it('a queued send stopped before it ran is the conversation\'s outcome, also after its send is pruned', async () => {
    h = await startHarness({ sidecar: { stateLimits: { maxSends: 1 } } });
    const c = await h.client();
    const key = child();
    const other = child();
    await c.request('sessions.create', { key, parentSessionKey: MAIN });
    await c.request('sessions.create', { key: other });
    h.fake.store.scripts.push([{ gate: 'first' }, { complete: 'a done' }]);
    await c.request('sessions.send', { key, message: 'first', idempotencyKey: 'qa-a' });
    expect(await c.request('sessions.send', { key, message: 'second', idempotencyKey: 'qa-b' })).toEqual({ runId: 'qa-b', status: 'started' });
    // The queued one is stopped before it runs; the one going then completes
    await c.request('chat.abort', { sessionKey: key, runId: 'qa-b' });
    await c.waitForRunEnd('qa-b');
    expect(c.runKinds('qa-b')).toContain('chat:aborted');
    h.fake.store.openGate('first');
    await c.waitForRunEnd('qa-a');
    await until(() => !h.sidecar.ctx.runs.isBusy(key), 'the run to settle');
    // Pruned: the row keeps the stopped send's end, not the completed run before it
    await c.request('chat.send', { sessionKey: other, message: 'elsewhere', idempotencyKey: 'qa-c' });
    await c.waitForRunEnd('qa-c');
    expect(h.sidecar.ctx.state.send('qa-b')).toBeNull();
    expect(await rowOf(c, key)).toMatchObject({ status: 'killed', abortedLastRun: true, endedAt: expect.any(Number) });
  });

  it('keeps the outcome of a run whose end was learned by polling when its send is pruned as it settles', async () => {
    h = await startHarness({ sidecar: { stateLimits: { maxSends: 1 } } });
    const c = await h.client();
    const key = child();
    const other = child();
    await c.request('sessions.create', { key, parentSessionKey: MAIN });
    await c.request('sessions.create', { key: other });
    // A run kept going on another key: its send is not settled, so this one is pruned as it settles
    h.fake.store.scripts.push([{ gate: 'hold' }, { complete: 'held' }]);
    await c.request('sessions.send', { key: other, message: 'elsewhere', idempotencyKey: 'sp-2' });
    // The stream is swept, so the end comes from the run's status (runManager.ts pollStatus)
    h.fake.store.scripts.push([{ forgetStream: true }, { delay: 30 }, { complete: 'done' }]);
    await c.request('sessions.send', { key, message: 'the task', idempotencyKey: 'sp-1' });
    await c.waitForRunEnd('sp-1');
    await until(() => !h.sidecar.ctx.runs.isBusy(key), 'the run to settle');
    expect(h.sidecar.ctx.state.send('sp-1')).toBeNull();
    expect(await rowOf(c, key)).toMatchObject({ status: 'done', endedAt: expect.any(Number) });
    h.fake.store.openGate('hold');
    await c.waitForRunEnd('sp-2');
  });

  it('a run whose end was learned by polling reports Hermes\' error', async () => {
    h = await startHarness();
    const c = await h.client();
    const key = child();
    await c.request('sessions.create', { key, parentSessionKey: MAIN });
    // The stream is swept, so the end comes from the run's status (runManager.ts pollStatus)
    h.fake.store.scripts.push([{ forgetStream: true }, { delay: 30 }, { fail: 'Provider said no' }]);
    await c.request('sessions.send', { key, message: 'x', idempotencyKey: 'p-1' });
    await c.waitForRunEnd('p-1');
    await c.waitFor(() => !h.sidecar.ctx.runs.isBusy(key));
    expect(await rowOf(c, key)).toMatchObject({ status: 'failed', lastRunError: 'Provider said no' });
  });
});

describe('the effort given with a send', () => {
  it('goes with its own run when queued, and is the session\'s once the send was taken', async () => {
    h = await startHarness();
    const c = await h.client();
    const key = child();
    await c.request('sessions.create', { key });
    h.fake.store.scripts.push([{ gate: 'first' }, { complete: 'a' }]);
    await c.request('sessions.send', { key, message: 'first', idempotencyKey: 'e-1' });
    await c.request('sessions.send', { key, message: 'high one', thinking: 'high', idempotencyKey: 'e-2' });
    await c.request('sessions.send', { key, message: 'low one', thinking: 'low', idempotencyKey: 'e-3' });
    h.fake.store.openGate('first');
    await c.waitForRunEnd('e-3');
    const byInput = (input: string) => runBodies().find((b) => b.input === input);
    expect(byInput('first')?.model_options).toBeUndefined();
    expect(byInput('high one')).toMatchObject({ model_options: { reasoning: { enabled: true, effort: 'high' } } });
    expect(byInput('low one')).toMatchObject({ model_options: { reasoning: { enabled: true, effort: 'low' } } });
    expect(await rowOf(c, key)).toMatchObject({ thinkingLevel: 'low' });
    // Nothing is left behind once the runs are over
    await c.waitFor(() => !h.sidecar.ctx.runs.isBusy(key));
    expect(h.sidecar.ctx.state.extension('sessions-efforts').size).toBe(0);
  });

  it('a duplicate or a refused send changes nothing', async () => {
    h = await startHarness({ timing: { maxQueuedPerSession: 1 } });
    const c = await h.client();
    const key = child();
    await c.request('sessions.create', { key, thinkingLevel: 'low' });
    await c.request('sessions.send', { key, message: 'done one', thinking: 'medium', idempotencyKey: 'r-1' });
    await c.waitForRunEnd('r-1');
    expect(await rowOf(c, key)).toMatchObject({ thinkingLevel: 'medium' });
    // The same request again: answered as done, no run, no change
    expect(await c.request('sessions.send', { key, message: 'done one', thinking: 'high', idempotencyKey: 'r-1' })).toEqual({ runId: 'r-1', status: 'ok' });
    expect(await rowOf(c, key)).toMatchObject({ thinkingLevel: 'medium' });
    // A full queue refuses: no change either
    h.fake.store.scripts.push([{ gate: 'hold' }, { complete: 'x' }]);
    await c.request('sessions.send', { key, message: 'going', idempotencyKey: 'r-2' });
    await c.request('sessions.send', { key, message: 'queued', idempotencyKey: 'r-3' });
    await expect(c.request('sessions.send', { key, message: 'one too many', thinking: 'max', idempotencyKey: 'r-4' })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(await rowOf(c, key)).toMatchObject({ thinkingLevel: 'medium' });
    h.fake.store.openGate('hold');
    await c.waitForRunEnd('r-3');
    expect(runBodies().find((b) => b.input === 'queued')).toMatchObject({ model_options: { reasoning: { effort: 'medium' } } });
  });
});

describe('what is kept per conversation', () => {
  it('a full table of choices does not cost a conversation its run outcome or its parent', async () => {
    h = await startHarness();
    const c = await h.client();
    const key = child();
    await c.request('sessions.create', { key, parentSessionKey: MAIN, model: 'opencode-go/glm-5.3' });
    await c.request('sessions.send', { key, message: 'x', idempotencyKey: 'k-1' });
    await c.waitForRunEnd('k-1');
    await c.waitFor(() => !h.sidecar.ctx.runs.isBusy(key));
    const choices = h.sidecar.ctx.state.extension<Record<string, unknown>>('sessions');
    for (let i = 0; i < MAX_PREFS; i++) choices.set(`agent:hermes:direct:filler_${i}`, { model: 'opencode-go/glm-5.3' });
    expect(await rowOf(c, key)).toMatchObject({ status: 'done', parentSessionKey: MAIN, createdVia: 'spawn' });
    const children = await c.request('sessions.list', { spawnedBy: MAIN }) as { sessions: Row[] };
    expect(children.sessions.map((r) => r.key)).toEqual([key]);
  });

  it('a refused send leaves every other session\'s choices', async () => {
    h = await startHarness({ timing: { maxQueuedPerSession: 1 } });
    const c = await h.client();
    const key = child();
    await c.request('sessions.create', { key });
    const choices = h.sidecar.ctx.state.extension<Record<string, unknown>>('sessions');
    for (let i = 0; i < MAX_PREFS; i++) choices.set(`agent:hermes:direct:filler_${i}`, { model: 'opencode-go/glm-5.3' });
    h.fake.store.scripts.push([{ gate: 'hold' }, { complete: 'x' }]);
    await c.request('sessions.send', { key, message: 'going', idempotencyKey: 'f-1' });
    await c.request('sessions.send', { key, message: 'queued', idempotencyKey: 'f-2' });
    await expect(c.request('sessions.send', { key, message: 'one too many', thinking: 'max', idempotencyKey: 'f-3' })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(choices.size).toBe(MAX_PREFS);
    expect(choices.get('agent:hermes:direct:filler_0')).not.toBeNull();
    expect(choices.get(key)).toBeNull();
    h.fake.store.openGate('hold');
    await c.waitForRunEnd('f-2');
  });

  it('refuses a conversation it could not track, and makes room by forgetting ones that are gone', async () => {
    h = await startHarness({ sidecar: { stateLimits: { maxSessions: MAX_LIFE + 10 } } });
    const c = await h.client();
    const life = h.sidecar.ctx.state.extension<Record<string, unknown>>('sessions-life');
    for (let i = 0; i < MAX_LIFE; i++) {
      const key = `agent:hermes:subagent:filler-${i}`;
      h.sidecar.ctx.state.putSession({ key, sessionId: `filler_${i}`, lineageRootId: `filler_${i}`, hermesSessionKey: null, createdBySidecar: true, lastBoundRowId: 0, updatedAt: 0, goneSessionId: null });
      life.set(key, { created: true });
    }
    await expect(c.request('sessions.create', { key: child() })).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringMatching(/too many conversations/) });
    // Without a key too, before Hermes makes anything
    await expect(c.request('sessions.create', { label: 'keyless' })).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringMatching(/too many conversations/) });
    expect(sessionsMade()).toBe(0);
    // Their conversations go: the next create finds room
    for (let i = 0; i < 20; i++) h.sidecar.ctx.state.deleteSession(`agent:hermes:subagent:filler-${i}`);
    await expect(c.request('sessions.create', { key: child() })).resolves.toMatchObject({ ok: true });
    expect(life.get('agent:hermes:subagent:filler-0')).toBeNull();
    expect(life.get('agent:hermes:subagent:filler-30')).not.toBeNull();
  });

  it('asks Hermes about further conversations at each create when the ones it asked about cannot be mapped again', async () => {
    // A session map full of keys Nerve chose, which are never let go: a direct mapping is not kept
    h = await startHarness({ sidecar: { stateLimits: { maxSessions: 2 } } });
    const c = await h.client();
    await c.request('sessions.create', { key: child() });
    await c.request('sessions.create', { key: child() });
    const life = h.sidecar.ctx.state.extension<Record<string, unknown>>('sessions-life');
    const direct = (i: number) => `agent:hermes:direct:filler_${i}`;
    for (let i = 0; i < MAX_LIFE; i++) life.set(direct(i), { created: true });
    // The first ones still live in Hermes; the rest are gone
    for (let i = 0; i < LIFE_RECHECK; i++) h.fake.store.createSession({ id: `filler_${i}` });
    await expect(c.request('sessions.create', {})).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringMatching(/too many conversations/) });
    expect(h.sidecar.ctx.state.session(direct(0))).toBeNull();
    expect(life.get(direct(0))).not.toBeNull();
    // The next create goes on past them, to ones Hermes no longer has, and finds room
    const asked = h.fake.requests.length;
    await expect(c.request('sessions.create', { key: child() })).rejects.toMatchObject({ message: expect.stringMatching(/session map is full|too many conversations/) });
    const lookups = h.fake.requests.slice(asked).filter((r) => r.method === 'GET' && r.path.startsWith('/api/sessions/filler_')).map((r) => r.path);
    expect(lookups[0]).toBe(`/api/sessions/filler_${LIFE_RECHECK}`);
    expect(life.get(direct(LIFE_RECHECK))).toBeNull();
    expect(life.get(direct(0))).not.toBeNull();
  });

  it('keeps what it knows of a conversation whose mapping was let go until Hermes says it is gone', async () => {
    h = await startHarness();
    const c = await h.client();
    const life = h.sidecar.ctx.state.extension<Record<string, unknown>>('sessions-life');
    const direct = (i: number) => `agent:hermes:direct:filler_${i}`;
    // Conversations made without a key whose mappings the session map let go (state/store.ts
    // evictSession): the first ones still live in Hermes
    for (let i = 0; i < MAX_LIFE; i++) life.set(direct(i), { created: true, parentSessionKey: MAIN });
    for (let i = 0; i < LIFE_RECHECK; i++) h.fake.store.createSession({ id: `filler_${i}` });
    await expect(c.request('sessions.create', { key: child() })).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringMatching(/too many conversations/) });
    expect(sessionsMade()).toBe(0);
    expect(life.size).toBe(MAX_LIFE);
    expect(life.get(direct(0))).toEqual({ created: true, parentSessionKey: MAIN });
    // Hermes was asked: one it has is mapped again; the next create asks about the next ones, which
    // Hermes no longer has, and they make room
    expect(h.sidecar.ctx.state.session(direct(0))?.sessionId).toBe('filler_0');
    await expect(c.request('sessions.create', { key: child() })).resolves.toMatchObject({ ok: true });
    expect(life.get(direct(0))).toEqual({ created: true, parentSessionKey: MAIN });
    expect(life.get(direct(LIFE_RECHECK))).toBeNull();
    expect(life.get(direct(2 * LIFE_RECHECK))).not.toBeNull();
  });
});

describe('sessions made and not used', () => {
  it('a replacement whose removal failed stays out of the list until a retry removes it', async () => {
    h = await startHarness();
    const c = await h.client();
    await c.request('sessions.create', { key: MAIN });
    const before = new Set(h.fake.store.sessions.keys());
    const making = h.fake.holdNext('POST', '/api/sessions');
    const resetting = c.request('sessions.reset', { key: MAIN });
    await making.reached;
    await c.request('chat.send', { sessionKey: MAIN, message: 'during', idempotencyKey: 'dr-1' });
    // The first removal fails; the retry is held (the fake fails a request before it holds one)
    h.fake.failNext('DELETE', '/api/sessions/:id', 500);
    const retry = h.fake.holdNext('DELETE', '/api/sessions/:id');
    making.release();
    await expect(resetting).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    const made = [...h.fake.store.sessions.keys()].find((id) => !before.has(id))!;
    expect(made).toBeDefined();
    await retry.reached;
    expect(h.fake.requests.filter((r) => r.method === 'DELETE' && r.path === `/api/sessions/${made}`)).toHaveLength(2);
    expect(h.fake.store.sessions.has(made)).toBe(true);
    h.sidecar.ctx.directory.invalidate();
    const listed = await c.request('sessions.list', { limit: 200 }) as { sessions: Row[] };
    expect(listed.sessions.some((r) => r.sessionId === made)).toBe(false);
    // The retry removes it
    retry.release();
    await until(() => h.fake.store.fenced.has(made), 'the retried removal', DISCARD_RETRY_MS[0] + 3_000);
    expect(h.fake.store.sessions.has(made)).toBe(false);
  });
});

describe('a delete and a list read at once', () => {
  it('a list Hermes answered before a delete neither shows nor maps the deleted session', async () => {
    h = await startHarness();
    const c = await h.client();
    const key = child();
    await c.request('sessions.create', { key, parentSessionKey: MAIN });
    const id = hermesIdOf(key);
    h.sidecar.ctx.directory.invalidate();
    // The list is answered with the session in it, and held on its way back
    const listing = h.fake.holdNext('GET', '/api/sessions', { mode: 'after' });
    const reading = c.request('sessions.list', { limit: 200 }) as Promise<{ sessions: Row[] }>;
    await listing.reached;
    expect(await c.request('sessions.delete', { key })).toMatchObject({ deleted: true });
    listing.release();
    expect((await reading).sessions.some((r) => r.sessionId === id)).toBe(false);
    expect(h.sidecar.ctx.state.sessionByHermesId(id)).toBeNull();
  });
});

describe('labels Hermes cleans away', () => {
  it('a label Hermes stores as no title is no label', async () => {
    h = await startHarness();
    const c = await h.client();
    const key = child();
    // Only a zero-width space: Hermes drops it (persistence/conversation/sessions.py:255-276)
    await c.request('sessions.create', { key, label: '\u200b' });
    expect(h.fake.store.sessions.get(hermesIdOf(key))?.title).toBeNull();
    expect((await rowOf(c, key))?.label).toBeUndefined();
    await c.request('sessions.patch', { key: MAIN, label: 'Ops' });
    expect(await rowOf(c, MAIN)).toMatchObject({ label: 'Ops' });
    await c.request('sessions.patch', { key: MAIN, label: '\u200b' });
    expect((await rowOf(c, MAIN))?.label).toBeUndefined();
    expect(h.sidecar.ctx.state.extension<Record<string, unknown>>('sessions-life').get(MAIN)?.label).toBeUndefined();
  });
});

describe('a queued send\'s own effort', () => {
  it('is on disk with the send when the send is acknowledged', async () => {
    type Written = { sends: Record<string, { status: string }>; ext?: Record<string, Record<string, unknown>> };
    let holding: Written | null = null;
    let reached!: () => void;
    const reachedWrite = new Promise<void>((resolve) => { reached = resolve; });
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    // The writer stops at the first write that holds the queued send, before it is on disk
    h = await startHarness({ sidecar: { stateWriter: async (file, data) => {
      const state = JSON.parse(data) as Written;
      if (!holding && state.sends['ef-2']?.status === 'queued') {
        holding = state;
        reached();
        await released;
      }
      await writeFileAtomic(file, data);
    } } });
    const c = await h.client();
    const key = child();
    await c.request('sessions.create', { key });
    h.fake.store.scripts.push([{ gate: 'first' }, { complete: 'a' }]);
    await c.request('sessions.send', { key, message: 'first', idempotencyKey: 'ef-1' });
    let acked = false;
    const sending = c.request('sessions.send', { key, message: 'queued', thinking: 'high', idempotencyKey: 'ef-2' }).then((ack) => {
      acked = true;
      return ack;
    });
    await reachedWrite;
    // That write holds the effort too, and the send is not acknowledged until it is done
    expect(holding!.ext?.['sessions-efforts']?.['ef-2']).toEqual({ key, level: 'high' });
    await c.request('agents.list', {});
    expect(acked).toBe(false);
    release();
    expect(await sending).toEqual({ runId: 'ef-2', status: 'started' });
    h.fake.store.openGate('first');
    await c.waitForRunEnd('ef-2');
    expect(runBodies().find((b) => b.input === 'queued')).toMatchObject({ model_options: { reasoning: { effort: 'high' } } });
  });
});

describe('a first title for main while a send makes main\'s session', () => {
  it('the title goes to the session the send made, once the unused one let it go', async () => {
    h = await startHarness();
    const c = await h.client();
    // Hermes makes the titled session; its answer is held while a send makes main's session
    const making = h.fake.holdNext('POST', '/api/sessions', { mode: 'after' });
    const creating = c.request('sessions.create', { key: MAIN, label: 'Ops desk' });
    await making.reached;
    const titled = [...h.fake.store.sessions.values()].find((s) => s.title === 'Ops desk')!.id;
    await c.request('chat.send', { sessionKey: MAIN, message: 'hello', idempotencyKey: 'mt-1' });
    await c.waitForRunEnd('mt-1');
    const winner = hermesIdOf(MAIN);
    expect(winner).not.toBe(titled);
    // The unused session's removal is held: it still exists when the title moves
    const removing = h.fake.holdNext('DELETE', '/api/sessions/:id');
    making.release();
    expect(await creating).toMatchObject({ ok: true, key: MAIN, sessionId: winner });
    expect(h.fake.store.sessions.get(winner)?.title).toBe('Ops desk');
    expect(await rowOf(c, MAIN)).toMatchObject({ label: 'Ops desk' });
    await removing.reached;
    removing.release();
    await until(() => h.fake.store.fenced.has(titled), 'the removal');
  });
});

describe('refusals that make nothing', () => {
  it('a first title Hermes refuses for the main conversation makes and binds nothing', async () => {
    h = await startHarness({ seed: (fake) => { fake.store.createSession({ id: 'holder', title: 'Taken' }); } });
    const c = await h.client();
    await expect(c.request('sessions.create', { key: MAIN, label: 'Taken' })).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringMatching(/already in use/) });
    await expect(c.request('sessions.patch', { key: MAIN, label: 'x'.repeat(101) })).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringMatching(/too long/) });
    expect(h.fake.store.sessions.size).toBe(1);
    expect(h.sidecar.ctx.state.session(MAIN)?.sessionId ?? null).toBeNull();
    // One Hermes takes is made with the session, in one request
    const made = sessionsMade();
    await c.request('sessions.patch', { key: MAIN, label: 'Ops' });
    expect(sessionsMade()).toBe(made + 1);
    expect(h.fake.requests.filter((r) => r.method === 'PATCH')).toEqual([]);
    expect(h.fake.store.sessions.get(hermesIdOf(MAIN))?.title).toBe('Ops');
    expect(await rowOf(c, MAIN)).toMatchObject({ label: 'Ops' });
  });

  it('a patch expecting another session does not make the main conversation\'s session', async () => {
    h = await startHarness();
    const c = await h.client();
    await expect(c.request('sessions.patch', { key: MAIN, label: 'New title', expectedSessionId: 'old' })).rejects.toMatchObject({
      code: 'INVALID_REQUEST', message: expect.stringMatching(/changed/),
    });
    expect(sessionsMade()).toBe(0);
    expect(h.sidecar.ctx.state.session(MAIN)?.sessionId ?? null).toBeNull();
  });

  it('a create the session map cannot keep removes the session it made', async () => {
    h = await startHarness({ sidecar: { stateLimits: { maxSessions: 1 } } });
    const c = await h.client();
    await c.request('sessions.create', { key: child() });
    await expect(c.request('sessions.create', { key: child(), label: 'No room' })).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringMatching(/map is full/) });
    expect(sessionsMade()).toBe(2);
    // Removed after the refusal went out (core/sessionDirectory.ts discard), and never listed meanwhile
    const listed = await c.request('sessions.list', { limit: 200 }) as { sessions: Row[] };
    expect(listed.sessions.some((r) => r.label === 'No room' || r.displayName === 'No room')).toBe(false);
    await until(() => ![...h.fake.store.sessions.values()].some((s) => s.title === 'No room'), 'the removal');
  });
});

describe('events', () => {
  it('a reset tells only connections that may read sessions', async () => {
    h = await startHarness();
    const reader = await h.client({ scopes: ['operator.read'] });
    const approver = await h.client({ scopes: ['operator.approvals'] });
    const admin = await h.client();
    await admin.request('sessions.create', { key: MAIN });
    await admin.request('sessions.reset', { key: MAIN });
    const told = (c: GatewayClient) => c.events.some((e) => e.event === 'sessions.changed' && (e.payload as { reason?: string }).reason === 'reset');
    await admin.waitFor(() => told(admin));
    await reader.waitFor(() => told(reader));
    // The admin and the reader were told; give the approver's socket the same chance
    await admin.request('sessions.list', {});
    await approver.request('sessions.list', {}).catch(() => {});
    expect(told(approver)).toBe(false);
  });
});

describe('the rows carry no context fill', () => {
  it('reports Hermes\' input and output totals, and no totalTokens', async () => {
    h = await startHarness({
      seed: (fake) => {
        const s = fake.store.createSession({ id: 'counted' });
        fake.store.seedTurn(s.id, 'q', 'a');
        s.inputTokens = 43_708;
        s.outputTokens = 30;
      },
    });
    const c = await h.client();
    const row = await rowOf(c, 'agent:hermes:direct:counted');
    expect(row).toMatchObject({ inputTokens: 43_708, outputTokens: 30 });
    expect(row).not.toHaveProperty('totalTokens');
    expect(row).not.toHaveProperty('contextTokens');
  });
});
