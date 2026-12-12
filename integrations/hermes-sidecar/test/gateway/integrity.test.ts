/**
 * Send, binding and mapping integrity under races, restarts and Hermes-side deletions
 * (PR #582 review, round 1).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { decodeCursor } from '../../src/mapping/paging.js';
import { sleep, startHarness, TestStateWriter, waitUntil, type Frame, type GatewayClient, type Harness, type HarnessOptions } from '../helpers/harness.js';

const MAIN = 'agent:hermes:main';

type History = {
  sessionId?: string;
  messages: Array<Record<string, unknown> & { role: string; content: Array<{ type: string; text?: string }>; __openclaw: { id: string; runId?: string; runTerminal?: boolean } }>;
  inFlightRun?: { runId: string; text: string };
};

let h: Harness;
afterEach(async () => {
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

describe('the rows a send can bind', () => {
  type Row = History['messages'][number] & { idempotencyKey?: string };
  const marks = (read: History) => read.messages.map((m: Row) => [m.role, m.idempotencyKey ?? null, m.__openclaw.runId ?? null, m.__openclaw.runTerminal ?? false]);

  it('are not capped by the sends of a main session Hermes deleted', async () => {
    const c = await setup();
    // Two turns in A: the second send's floor is above the first's
    for (const word of ['one', 'two']) {
      await c.request('chat.send', { sessionKey: MAIN, message: word, idempotencyKey: `old-${word}` });
      await c.waitForRunEnd(`old-${word}`);
    }
    h.fake.store.deleteSession(h.sidecar.ctx.state.session(MAIN)!.sessionId!);
    // The send that makes main's new session has the floor of an empty session
    h.fake.store.scripts.push([{ complete: 'three done' }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'three', idempotencyKey: 'new-three' });
    await c.waitForRunEnd('new-three');
    expect(textOf(c.streamEvents('new-three').find((e) => (e.payload as { state?: string }).state === 'final'))).toBe('three done');
    const read = await c.request('chat.history', { sessionKey: MAIN, limit: 20 }) as History;
    expect(marks(read)).toEqual([['user', 'new-three:user', 'new-three', false], ['assistant', null, 'new-three', true]]);
  });

  it('reach past the sends posted while a send whose POST got no answer waited to be sent again', async () => {
    const c = await setup();
    await c.request('chat.send', { sessionKey: MAIN, message: 'warm', idempotencyKey: 'warm-r' });
    await c.waitForRunEnd('warm-r');
    // A's POST is cut before Hermes reads it: no run, and the sidecar keeps A (with its floor) to send again
    const held = h.fake.holdNext('POST', '/v1/runs');
    const lost = c.request('chat.send', { sessionKey: MAIN, message: 'alpha', idempotencyKey: 'retry-a' });
    await held.reached;
    h.fake.dropConnections();
    await expect(lost).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(h.sidecar.ctx.state.send('retry-a')).toMatchObject({ status: 'lost', hermesRunId: null });
    // B and C go first, each with a floor above the last
    for (const word of ['beta', 'gamma']) {
      await c.request('chat.send', { sessionKey: MAIN, message: word, idempotencyKey: `then-${word}` });
      await c.waitForRunEnd(`then-${word}`);
    }
    h.fake.store.scripts.push([{ complete: 'alpha done' }]);
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'alpha', idempotencyKey: 'retry-a' })).toEqual({ runId: 'retry-a', status: 'started' });
    await c.waitForRunEnd('retry-a');
    expect(textOf(c.streamEvents('retry-a').find((e) => (e.payload as { state?: string }).state === 'final'))).toBe('alpha done');
    const read = await c.request('chat.history', { sessionKey: MAIN, limit: 20 }) as History;
    expect(marks(read).slice(-2)).toEqual([['user', 'retry-a:user', 'retry-a', false], ['assistant', null, 'retry-a', true]]);
    expect(marks(read).filter(([role]) => role === 'user').map(([, key]) => key)).toEqual(['warm-r:user', 'then-beta:user', 'then-gamma:user', 'retry-a:user']);
  });

  it('do not hold the turn of an earlier send with the same words that is still unbound, for a resent prompt', async () => {
    const c = await setup();
    await c.request('chat.send', { sessionKey: MAIN, message: 'warm', idempotencyKey: 'warm-u' });
    await c.waitForRunEnd('warm-u');
    // A's POST is cut before Hermes reads it: A keeps its floor, to be sent again
    const held = h.fake.holdNext('POST', '/v1/runs');
    const lost = c.request('chat.send', { sessionKey: MAIN, message: 'alpha', idempotencyKey: 'resent-a' });
    await held.reached;
    h.fake.dropConnections();
    await expect(lost).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    // The reads after a run: one before its last frame, one a moment later
    const readsAfterRuns = () => h.fake.requests.filter((r) => r.method === 'GET' && r.path.endsWith('/messages') && r.query.limit === '100').length;
    let before = readsAfterRuns();
    await c.request('chat.send', { sessionKey: MAIN, message: 'gamma', idempotencyKey: 'between-c' });
    await c.waitForRunEnd('between-c');
    await waitUntil(() => readsAfterRuns() >= before + 2, 5_000, 'both reads after C\'s run');
    // B has A's words, and both reads after its run fail: B stays unbound
    h.fake.store.scripts.push([{ gate: 'b' }, { complete: 'reply for b' }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'alpha', idempotencyKey: 'same-b' });
    h.fake.failNext('GET', '/api/sessions/:id/messages', 503, { times: 2 });
    before = readsAfterRuns();
    h.fake.store.openGate('b');
    await c.waitForRunEnd('same-b');
    await waitUntil(() => readsAfterRuns() >= before + 2, 5_000, 'both reads after B\'s run');
    expect(h.sidecar.ctx.state.send('same-b')).toMatchObject({ status: 'completed', userRowId: null });
    // A goes again: its run's reply is its own, not B's
    h.fake.store.scripts.push([{ complete: 'reply for a' }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'alpha', idempotencyKey: 'resent-a' });
    await c.waitForRunEnd('resent-a');
    expect(textOf(c.streamEvents('resent-a').find((e) => (e.payload as { state?: string }).state === 'final'))).toBe('reply for a');
    const read = await c.request('chat.history', { sessionKey: MAIN, limit: 30 }) as History;
    expect(marks(read).filter(([role]) => role === 'user').map(([, key]) => key)).toEqual(['warm-u:user', 'between-c:user', 'same-b:user', 'resent-a:user']);
    expect(marks(read).at(-1)).toEqual(['assistant', null, 'resent-a', true]);
  });
});

describe('a resend whose send record was pruned', () => {
  it('is answered as settled and posts nothing, also after a restart', async () => {
    const c = await setup({ sidecar: { stateLimits: { maxSends: 2 } } });
    for (const key of ['old-1', 'old-2', 'old-3']) {
      await c.request('chat.send', { sessionKey: MAIN, message: `msg ${key}`, idempotencyKey: key });
      await c.waitForRunEnd(key);
    }
    expect(h.sidecar.ctx.state.send('old-1')).toBeNull();
    const posts = runPosts().length;
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'msg old-1', idempotencyKey: 'old-1' })).toEqual({ runId: 'old-1', status: 'ok' });
    await expect(c.request('chat.send', { sessionKey: 'agent:hermes:direct:elsewhere', message: 'x', idempotencyKey: 'old-1' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await h.restart();
    const again = await h.client();
    expect(await again.request('chat.send', { sessionKey: MAIN, message: 'msg old-1', idempotencyKey: 'old-1' })).toEqual({ runId: 'old-1', status: 'ok' });
    expect(runPosts()).toHaveLength(posts);
  });
});

describe('a send whose POST Hermes took but whose answer was lost', () => {
  /** Main on a session, a turn in it, then a send Hermes takes whose answer is cut. */
  async function takenButUnanswered(c: GatewayClient): Promise<string> {
    await c.request('chat.send', { sessionKey: MAIN, message: 'warm', idempotencyKey: 'tb-warm' });
    await c.waitForRunEnd('tb-warm');
    const tip = h.sidecar.ctx.state.session(MAIN)!.sessionId!;
    h.fake.store.scripts.push([{ complete: 'taken reply' }]);
    const answer = h.fake.holdNext('POST', '/v1/runs', { mode: 'after' });
    const lost = c.request('chat.send', { sessionKey: MAIN, message: 'taken', idempotencyKey: 'tb-lost' });
    await answer.reached;
    h.fake.dropConnections();
    await expect(lost).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await waitUntil(() => [...h.fake.store.runs.values()].some((r) => r.input === 'taken' && r.status === 'completed'));
    return tip;
  }

  /** Compaction with rotation, twice, and the sidecar follows. */
  async function rotateTwice(c: GatewayClient, root: string): Promise<void> {
    h.fake.store.rotate(root);
    h.fake.store.rotate(root);
    await c.request('chat.history', { sessionKey: MAIN, limit: 5 });
  }

  it('is posted again with its first request, so Hermes replays it after a rotation', async () => {
    const c = await setup();
    const tip = await takenButUnanswered(c);
    await rotateTwice(c, tip);
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'taken', idempotencyKey: 'tb-lost' })).toEqual({ runId: 'tb-lost', status: 'started' });
    await c.waitForRunEnd('tb-lost');
    const posts = runPosts().filter((p) => p.headers['idempotency-key'] === 'tb-lost');
    expect(posts).toHaveLength(2);
    expect(posts[1].body).toEqual(posts[0].body);
    expect([...h.fake.store.runs.values()].filter((r) => r.input === 'taken')).toHaveLength(1);
  });

  it('is replayed with its first floor and request after it was pruned, so its prompt binds', async () => {
    const c = await setup({ sidecar: { stateLimits: { maxSends: 2 } } });
    const tip = await takenButUnanswered(c);
    for (const key of ['tb-later-1', 'tb-later-2', 'tb-later-3']) {
      await c.request('chat.send', { sessionKey: MAIN, message: key, idempotencyKey: key });
      await c.waitForRunEnd(key);
    }
    expect(h.sidecar.ctx.state.send('tb-lost')).toBeNull();
    await rotateTwice(c, tip);
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'taken', idempotencyKey: 'tb-lost' })).toEqual({ runId: 'tb-lost', status: 'started' });
    await c.waitForRunEnd('tb-lost');
    const posts = runPosts().filter((p) => p.headers['idempotency-key'] === 'tb-lost');
    expect(posts[1].body).toEqual(posts[0].body);
    const read = await c.request('chat.history', { sessionKey: MAIN, limit: 50 }) as History;
    const prompt = read.messages.find((m) => m.role === 'user' && m.content[0]?.text === 'taken') as (History['messages'][number] & { idempotencyKey?: string }) | undefined;
    expect(prompt?.idempotencyKey).toBe('tb-lost:user');
  });

  it('is refused after main\'s conversation was deleted, and a new key still starts a new one', async () => {
    const c = await setup({ sidecar: { stateLimits: { maxSends: 2 } } });
    await c.request('chat.send', { sessionKey: MAIN, message: 'warm', idempotencyKey: 'ts-warm' });
    await c.waitForRunEnd('ts-warm');
    const held = h.fake.holdNext('POST', '/v1/runs');
    const lost = c.request('chat.send', { sessionKey: MAIN, message: 'never arrived', idempotencyKey: 'ts-lost' });
    await held.reached;
    h.fake.dropConnections();
    await expect(lost).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    for (const key of ['ts-later-1', 'ts-later-2', 'ts-later-3']) {
      await c.request('chat.send', { sessionKey: MAIN, message: key, idempotencyKey: key });
      await c.waitForRunEnd(key);
    }
    expect(h.sidecar.ctx.state.send('ts-lost')).toBeNull();
    // Hermes deletes main's session; a read leaves main tombstoned
    h.fake.store.deleteSession(h.sidecar.ctx.state.session(MAIN)!.sessionId!);
    await c.request('chat.history', { sessionKey: MAIN, limit: 5 });
    expect(h.sidecar.ctx.state.session(MAIN)?.sessionId).toBeNull();
    const posts = runPosts().length;
    await expect(c.request('chat.send', { sessionKey: MAIN, message: 'never arrived', idempotencyKey: 'ts-lost' }))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST', message: 'this message was first sent before this conversation was reset; send it again as a new message' });
    expect(runPosts()).toHaveLength(posts);
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'fresh', idempotencyKey: 'ts-fresh' })).toEqual({ runId: 'ts-fresh', status: 'started' });
    await c.waitForRunEnd('ts-fresh');
  });
});

describe('a send the full run registry refuses', () => {
  it('never reaches the state file as being posted, so a restart cannot post it', async () => {
    const writes = new TestStateWriter();
    const c = await setup({ sidecar: { stateWriter: writes.write, stateLimits: { maxRuns: 1 } }, seed: (fake) => { fake.store.createSession({ id: 'cap_a' }); fake.store.createSession({ id: 'cap_b' }); } });
    h.fake.store.scripts.push([{ hang: true }]);
    // A's write before its POST is held; meanwhile B comes
    const heldA = writes.holdNext((data) => /"cap-a":\{[^}]*"status":"posting"/.test(data));
    const a = c.request('chat.send', { sessionKey: 'agent:hermes:direct:cap_a', message: 'a', idempotencyKey: 'cap-a' });
    await heldA.reached;
    // B's admission is decided while A's write is still held: A's place is pending, not a run yet
    const { state } = h.sidecar.ctx;
    const room = state.hasRoomForRun.bind(state);
    let admissions = 0;
    state.hasRoomForRun = (pending?: number) => { admissions += 1; return room(pending); };
    const b = c.request('chat.send', { sessionKey: 'agent:hermes:direct:cap_b', message: 'b', idempotencyKey: 'cap-b' });
    const refused = expect(b).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await waitUntil(() => admissions > 0, 5_000, 'B to reach admission');
    // B's answer is not awaited here: its refusal is written behind A's held write
    heldA.release();
    expect(await a).toEqual({ runId: 'cap-a', status: 'started' });
    await refused;
    expect(writes.written.some((data) => /"cap-b":\{[^}]*"status":"posting"/.test(data))).toBe(false);
    await c.request('chat.abort', { sessionKey: 'agent:hermes:direct:cap_a' });
  });

  it('is not posted at a restart when its reservation reached the state file while it waited', async () => {
    const writes = new TestStateWriter();
    const c = await setup({ sidecar: { stateWriter: writes.write, stateLimits: { maxRuns: 1 } }, seed: (fake) => { fake.store.createSession({ id: 'cap_c' }); fake.store.createSession({ id: 'cap_d' }); } });
    h.fake.store.scripts.push([{ hang: true }]);
    await c.request('chat.send', { sessionKey: 'agent:hermes:direct:cap_c', message: 'c', idempotencyKey: 'cap-c' });
    // D waits for its floor; meanwhile its reservation is written, as a debounced write can
    const floor = h.fake.holdNext('GET', '/api/sessions/:id/messages', { match: (q) => q.get('limit') === '1' });
    const d = c.request('chat.send', { sessionKey: 'agent:hermes:direct:cap_d', message: 'd', idempotencyKey: 'cap-d' });
    const refused = expect(d).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringContaining('too many runs') });
    await floor.reached;
    await h.sidecar.ctx.state.flush();
    expect(writes.written.some((data) => /"cap-d":\{[^}]*"status":"queued"/.test(data))).toBe(true);
    floor.release();
    await refused;
    // A crash as soon as the refusal is out must not leave it for a restart to post: read the file as a restarted sidecar would
    const onDisk = JSON.parse(await fs.readFile(path.join(h.stateDir, 'state.json'), 'utf8')) as { sends: Record<string, unknown> };
    expect(onDisk.sends['cap-d']).toBeUndefined();
    await c.request('chat.abort', { sessionKey: 'agent:hermes:direct:cap_c' });
  });
});

describe('a send whose POST got no answer, pruned since', () => {
  async function lostThenPruned(): Promise<GatewayClient> {
    const c = await setup({ sidecar: { stateLimits: { maxSends: 2 } } });
    await c.request('chat.send', { sessionKey: MAIN, message: 'warm', idempotencyKey: 'u-warm' });
    await c.waitForRunEnd('u-warm');
    // The POST is cut before Hermes reads it: nothing in Hermes, the send kept as lost
    const held = h.fake.holdNext('POST', '/v1/runs');
    const lost = c.request('chat.send', { sessionKey: MAIN, message: 'never arrived', idempotencyKey: 'u-lost' });
    await held.reached;
    h.fake.dropConnections();
    await expect(lost).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    for (const key of ['u-later-1', 'u-later-2', 'u-later-3']) {
      await c.request('chat.send', { sessionKey: MAIN, message: key, idempotencyKey: key });
      await c.waitForRunEnd(key);
    }
    expect(h.sidecar.ctx.state.send('u-lost')).toBeNull();
    return c;
  }

  it('can still be sent again, and reaches Hermes', async () => {
    const c = await lostThenPruned();
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'never arrived', idempotencyKey: 'u-lost' })).toEqual({ runId: 'u-lost', status: 'started' });
    await c.waitForRunEnd('u-lost');
    expect(runPosts().map((p) => (p.body as { input: string }).input)).toContain('never arrived');
  });

  it('is sent again, not refused, when its conversation only rotated under compaction since', async () => {
    const c = await setup({ sidecar: { stateLimits: { maxSends: 2 } } });
    await c.request('chat.send', { sessionKey: MAIN, message: 'warm', idempotencyKey: 'r-warm' });
    await c.waitForRunEnd('r-warm');
    const root = h.sidecar.ctx.state.session(MAIN)!.sessionId!;
    // A rotation first (compaction with in_place: false), so the send goes to a tip that is not the root
    h.fake.store.rotate(root);
    await c.request('chat.history', { sessionKey: MAIN, limit: 5 });
    const tipAtPost = h.sidecar.ctx.state.session(MAIN)!.sessionId!;
    expect(tipAtPost).not.toBe(root);
    const held = h.fake.holdNext('POST', '/v1/runs');
    const lost = c.request('chat.send', { sessionKey: MAIN, message: 'still mine', idempotencyKey: 'r-lost' });
    await held.reached;
    h.fake.dropConnections();
    await expect(lost).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    for (const key of ['r-later-1', 'r-later-2', 'r-later-3']) {
      await c.request('chat.send', { sessionKey: MAIN, message: key, idempotencyKey: key });
      await c.waitForRunEnd(key);
    }
    expect(h.sidecar.ctx.state.send('r-lost')).toBeNull();
    // Two more rotations, and the sidecar follows them: still the same conversation
    h.fake.store.rotate(root);
    h.fake.store.rotate(root);
    await c.request('chat.history', { sessionKey: MAIN, limit: 5 });
    expect(h.sidecar.ctx.state.session(MAIN)!.sessionId).not.toBe(tipAtPost);
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'still mine', idempotencyKey: 'r-lost' })).toEqual({ runId: 'r-lost', status: 'started' });
    await c.waitForRunEnd('r-lost');
  });

  it('is refused, not answered ok, when its conversation was reset since', async () => {
    const c = await lostThenPruned();
    h.fake.store.createSession({ id: 'after_reset' });
    h.sidecar.ctx.state.putSession({ ...h.sidecar.ctx.state.session(MAIN)!, sessionId: 'after_reset', lineageRootId: 'after_reset' });
    await expect(c.request('chat.send', { sessionKey: MAIN, message: 'never arrived', idempotencyKey: 'u-lost' }))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST', message: 'this message was first sent before this conversation was reset; send it again as a new message' });
  });
});

describe('a resend of a send whose POST got no answer, with other words', () => {
  async function lost(key: string): Promise<GatewayClient> {
    const c = await setup({ sidecar: { stateLimits: { maxSends: 2 } } });
    await c.request('chat.send', { sessionKey: MAIN, message: 'warm', idempotencyKey: `${key}-warm` });
    await c.waitForRunEnd(`${key}-warm`);
    const held = h.fake.holdNext('POST', '/v1/runs');
    const sent = c.request('chat.send', { sessionKey: MAIN, message: 'first words', idempotencyKey: key });
    await held.reached;
    h.fake.dropConnections();
    await expect(sent).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    return c;
  }

  it('is refused, and the first words can still be sent again', async () => {
    const c = await lost('ow-lost');
    await expect(c.request('chat.send', { sessionKey: MAIN, message: 'other words', idempotencyKey: 'ow-lost' })).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringContaining('another message') });
    expect(runPosts().some((p) => (p.body as { input: string }).input === 'other words')).toBe(false);
    expect(h.sidecar.ctx.state.send('ow-lost')).toMatchObject({ status: 'lost', pendingText: 'first words' });
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'first words', idempotencyKey: 'ow-lost' })).toEqual({ runId: 'ow-lost', status: 'started' });
    await c.waitForRunEnd('ow-lost');
  });

  it('is refused after its record was pruned, also across a restart', async () => {
    const c = await lost('owp-lost');
    for (const key of ['owp-1', 'owp-2', 'owp-3']) {
      await c.request('chat.send', { sessionKey: MAIN, message: key, idempotencyKey: key });
      await c.waitForRunEnd(key);
    }
    expect(h.sidecar.ctx.state.send('owp-lost')).toBeNull();
    await h.restart();
    const again = await h.client();
    await expect(again.request('chat.send', { sessionKey: MAIN, message: 'other words', idempotencyKey: 'owp-lost' })).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringContaining('another message') });
    expect(runPosts().some((p) => (p.body as { input: string }).input === 'other words')).toBe(false);
    expect(await again.request('chat.send', { sessionKey: MAIN, message: 'first words', idempotencyKey: 'owp-lost' })).toEqual({ runId: 'owp-lost', status: 'started' });
    await again.waitForRunEnd('owp-lost');
  });
});

describe('the run options a send is posted with', () => {
  it('are the ones on disk, even when the source changes the object it gave while the send is written', async () => {
    const writes = new TestStateWriter();
    const c = await setup({ sidecar: { stateWriter: writes.write } });
    const options = { model: 'm-snap', modelOptions: { effort: 'low' } };
    h.sidecar.ctx.runs.setRunOptions(() => options);
    const written = writes.holdNext((data) => /"snap-1":\{[^}]*"status":"posting"/.test(data));
    const sent = c.request('chat.send', { sessionKey: MAIN, message: 'snap', idempotencyKey: 'snap-1' });
    await written.reached;
    options.modelOptions.effort = 'high';
    written.release();
    await sent;
    await c.waitForRunEnd('snap-1');
    const post = runPosts().find((p) => (p.body as { input: string }).input === 'snap')!;
    expect((post.body as { model_options?: unknown }).model_options).toEqual({ effort: 'low' });
    const onDisk = writes.written.find((data) => /"snap-1":\{[^}]*"status":"posting"/.test(data))!;
    expect((JSON.parse(onDisk) as { sends: Record<string, { posted: { modelOptions: unknown } }> }).sends['snap-1']!.posted.modelOptions).toEqual({ effort: 'low' });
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
    expect((b as PromiseRejectedResult).reason).toMatchObject({ code: 'INVALID_REQUEST', message: 'this message was first sent before this conversation was reset; send it again as a new message' });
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

  it('to an idle session that cannot be written is refused as a queued one is: UNAVAILABLE, retryable, and not kept', async () => {
    const writes = new TestStateWriter();
    const c = await setup({ sidecar: { stateWriter: writes.write } });
    writes.failNext({ times: 10, match: (data) => data.includes('"idle-w"') });
    const err = await c.request('chat.send', { sessionKey: MAIN, message: 'idle', idempotencyKey: 'idle-w' }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'UNAVAILABLE', message: 'the message could not be saved; try again' });
    const frame = c.frames.find((f) => f.type === 'res' && f.ok === false && (f.error as { message?: string } | undefined)?.message === 'the message could not be saved; try again');
    expect((frame?.error as { retryable?: boolean } | undefined)?.retryable).toBe(true);
    expect(h.sidecar.ctx.state.send('idle-w')).toBeNull();
    expect(runPosts()).toHaveLength(0);
    writes.clear();
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'idle', idempotencyKey: 'idle-w' })).toEqual({ runId: 'idle-w', status: 'started' });
    await c.waitForRunEnd('idle-w');
  });

  it('is refused, and not kept, when it cannot be written', async () => {
    const writes = new TestStateWriter();
    const c = await setup({ sidecar: { stateWriter: writes.write } });
    h.fake.store.scripts.push([{ hang: true }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'long', idempotencyKey: 'w-a' });
    writes.failNext({ match: (data) => data.includes('"w-b"') });
    await expect(c.request('chat.send', { sessionKey: MAIN, message: 'waiting', idempotencyKey: 'w-b' })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(h.sidecar.ctx.state.send('w-b')).toBeNull();
    expect(await c.request('chat.abort', { sessionKey: MAIN })).toEqual({ ok: true, aborted: true, runIds: ['w-a'] });
  });

  it('is not taken off the queue, nor posted, while its first write is still out, and not at all when that write fails', async () => {
    const writes = new TestStateWriter();
    const c = await setup({ sidecar: { stateWriter: writes.write } });
    h.fake.store.scripts.push([{ gate: 'first' }, { complete: 'first done' }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'first', idempotencyKey: 'wd-a' });
    const sessionId = h.sidecar.ctx.state.session(MAIN)!.sessionId!;
    const floorReads = () => h.fake.requests.filter((r) => r.method === 'GET' && r.path === `/api/sessions/${sessionId}/messages` && r.query.limit === '1').length;
    // The queued send's own write (the one before its ack) is held, and will fail
    const held = writes.holdNext((data) => data.includes('"wd-b"'), { fail: true });
    const queued = c.request('chat.send', { sessionKey: MAIN, message: 'second', idempotencyKey: 'wd-b' });
    await held.reached;
    // Meanwhile the run before it ends: the queue does not take the send before its own write is done
    const floorsBefore = floorReads();
    h.fake.store.openGate('first');
    await c.waitForRunEnd('wd-a');
    await sleep(100);
    expect(floorReads()).toBe(floorsBefore);
    held.release();
    await expect(queued).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await sleep(150);
    // Its caller was told it was not taken: Hermes never gets it, and no frame says otherwise
    expect(runPosts().map((p) => (p.body as { input: string }).input)).toEqual(['first']);
    expect(h.sidecar.ctx.state.send('wd-b')).toBeNull();
    expect(c.streamKinds('wd-b')).toEqual([]);
    expect(h.sidecar.ctx.runs.isBusy(MAIN)).toBe(false);
    // and it can be sent again
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'second', idempotencyKey: 'wd-b' })).toEqual({ runId: 'wd-b', status: 'started' });
    await c.waitForRunEnd('wd-b');
    expect(runPosts().map((p) => (p.body as { input: string }).input)).toEqual(['first', 'second']);
  });

  it('acknowledged, that fails before its POST, is kept as failed with its error, and answers a resend as settled', async () => {
    const writes = new TestStateWriter();
    const c = await setup({ sidecar: { stateWriter: writes.write } });
    h.fake.store.scripts.push([{ hang: true }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'long', idempotencyKey: 'f-a' });
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'next', idempotencyKey: 'f-b' })).toEqual({ runId: 'f-b', status: 'started' });
    // The write before its POST fails: every write that holds it as being posted
    writes.failNext({ times: 5, match: (data) => /"f-b":\{[^}]*"status":"posting"/.test(data) });
    await c.request('chat.abort', { sessionKey: MAIN, runId: 'f-a' });
    await c.waitForRunEnd('f-b');
    expect(c.streamKinds('f-b').at(-1)).toBe('chat:error');
    writes.clear();
    // Its caller was told it started: it stays, as a failed run with what went wrong
    expect(h.sidecar.ctx.state.send('f-b')).toMatchObject({ status: 'failed', error: 'the message could not be saved; try again', pendingText: null });
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'next', idempotencyKey: 'f-b' })).toEqual({ runId: 'f-b', status: 'ok' });
    expect(runPosts().map((p) => (p.body as { input: string }).input)).toEqual(['long']);
  });

  it('that is aborted while its first write is still out is never posted', async () => {
    const writes = new TestStateWriter();
    const c = await setup({ sidecar: { stateWriter: writes.write } });
    h.fake.store.scripts.push([{ gate: 'first' }, { complete: 'first done' }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'first', idempotencyKey: 'ab-a' });
    const held = writes.holdNext((data) => data.includes('"ab-b"'));
    const queued = c.request('chat.send', { sessionKey: MAIN, message: 'second', idempotencyKey: 'ab-b' });
    await held.reached;
    // The run before it ends while B's write is out, then B is stopped
    h.fake.store.openGate('first');
    await c.waitForRunEnd('ab-a');
    await sleep(50);
    expect(await c.request('chat.abort', { sessionKey: MAIN, runId: 'ab-b' })).toEqual({ ok: true, aborted: true, runIds: ['ab-b'] });
    held.release();
    expect(await queued).toEqual({ runId: 'ab-b', status: 'started' });
    await c.waitForRunEnd('ab-b');
    await sleep(100);
    expect(c.streamKinds('ab-b').at(-1)).toBe('chat:aborted');
    expect(runPosts().map((p) => (p.body as { input: string }).input)).toEqual(['first']);
    expect(h.sidecar.ctx.state.send('ab-b')).toMatchObject({ status: 'cancelled' });
    expect(h.sidecar.ctx.runs.isBusy(MAIN)).toBe(false);
  });

  it('answers a duplicate only once the first is on disk, and with the first one\'s refusal when it is not', async () => {
    const writes = new TestStateWriter();
    const c = await setup({ sidecar: { stateWriter: writes.write } });
    h.fake.store.scripts.push([{ hang: true }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'long', idempotencyKey: 'dup-a' });
    // The first write of B is held, then fails
    const held = writes.holdNext((data) => data.includes('"dup-b"'), { fail: true });
    const first = c.request('chat.send', { sessionKey: MAIN, message: 'queued', idempotencyKey: 'dup-b' });
    await held.reached;
    const duplicate = c.request('chat.send', { sessionKey: MAIN, message: 'queued', idempotencyKey: 'dup-b' });
    let answered = false;
    void duplicate.then(() => { answered = true; }, () => { answered = true; });
    await sleep(50);
    expect(answered).toBe(false);
    held.release();
    await expect(first).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect(duplicate).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(h.sidecar.ctx.state.send('dup-b')).toBeNull();
    // When the first is written, the duplicate answers in_flight after it
    const held2 = writes.holdNext((data) => data.includes('"dup-c"'));
    const first2 = c.request('chat.send', { sessionKey: MAIN, message: 'queued', idempotencyKey: 'dup-c' });
    await held2.reached;
    const duplicate2 = c.request('chat.send', { sessionKey: MAIN, message: 'queued', idempotencyKey: 'dup-c' });
    held2.release();
    expect(await first2).toEqual({ runId: 'dup-c', status: 'started' });
    expect(await duplicate2).toEqual({ runId: 'dup-c', status: 'in_flight' });
    await c.request('chat.abort', { sessionKey: MAIN });
  });
});

describe('the run registry, full', () => {
  it('refuses a new run, retryable, before its POST, and keeps every run it holds', async () => {
    const c = await setup({ sidecar: { stateLimits: { maxRuns: 1 } }, seed: (fake) => fake.store.createSession({ id: 'second_conv' }) });
    h.fake.store.scripts.push([{ hang: true }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'long', idempotencyKey: 'full-a' });
    const err = await c.request('chat.send', { sessionKey: 'agent:hermes:direct:second_conv', message: 'another', idempotencyKey: 'full-b' }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'UNAVAILABLE' });
    expect(runPosts().map((p) => (p.body as { input: string }).input)).toEqual(['long']);
    expect(h.sidecar.ctx.state.allRuns().map((r) => r.runId)).toEqual(['full-a']);
    expect(h.sidecar.ctx.state.send('full-b')).toBeNull();
    await c.request('chat.abort', { sessionKey: MAIN });
    await c.waitForRunEnd('full-a');
    expect(await c.request('chat.send', { sessionKey: 'agent:hermes:direct:second_conv', message: 'another', idempotencyKey: 'full-b' })).toEqual({ runId: 'full-b', status: 'started' });
    await c.waitForRunEnd('full-b');
  });
});

describe('the run registry, filling while a POST is out', () => {
  it('counts a run being posted, so two sends cannot both take its last place', async () => {
    const c = await setup({ sidecar: { stateLimits: { maxRuns: 1 } }, seed: (fake) => { fake.store.createSession({ id: 'conv_a' }); fake.store.createSession({ id: 'conv_b' }); } });
    h.fake.store.scripts.push([{ hang: true }]);
    const held = h.fake.holdNext('POST', '/v1/runs');
    const first = c.request('chat.send', { sessionKey: 'agent:hermes:direct:conv_a', message: 'a', idempotencyKey: 'slot-a' });
    await held.reached;
    await expect(c.request('chat.send', { sessionKey: 'agent:hermes:direct:conv_b', message: 'b', idempotencyKey: 'slot-b' })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    held.release();
    expect(await first).toEqual({ runId: 'slot-a', status: 'started' });
    expect(h.sidecar.ctx.state.allRuns().map((r) => r.runId)).toEqual(['slot-a']);
    expect(runPosts().map((p) => (p.body as { input: string }).input)).toEqual(['a']);
    await c.request('chat.abort', { sessionKey: 'agent:hermes:direct:conv_a' });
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

describe('the Hermes session a send makes for main', () => {
  it('has one key: a listing or a read while it is being made does not give it another', async () => {
    const c = await setup();
    const known = new Set(h.fake.store.sessions.keys());
    const made = h.fake.holdNext('POST', '/api/sessions', { mode: 'after' });
    const send = c.request('chat.send', { sessionKey: MAIN, message: 'first', idempotencyKey: 'made-once' });
    await made.reached;
    const id = [...h.fake.store.sessions.keys()].find((k) => !known.has(k))!;
    expect(id).toMatch(/^api_\d+_[0-9a-f]{8}$/);
    // A listing while Hermes has made it and the sidecar has not heard back
    const listed = await c.request('sessions.list', {}) as { sessions: Array<{ key: string; sessionId?: string }> };
    expect(listed.sessions.filter((s) => s.sessionId === id)).toEqual([]);
    // A read of its plain direct key meanwhile maps it; binding main takes that key back
    await c.request('chat.history', { sessionKey: `agent:hermes:direct:${id}`, limit: 5 });
    made.release();
    expect(await send).toEqual({ runId: 'made-once', status: 'started' });
    await c.waitForRunEnd('made-once');
    const holders = h.sidecar.ctx.state.allSessions().filter((e) => e.sessionId === id || e.lineageRootId === id).map((e) => e.key);
    expect(holders).toEqual([MAIN]);
    const after = await c.request('sessions.list', {}) as { sessions: Array<{ key: string; sessionId?: string }> };
    expect(after.sessions.filter((s) => s.sessionId === id).map((s) => s.key)).toEqual([MAIN]);
  });
});

describe('a Hermes session made for main whose create got no answer', () => {
  it('is removed from Hermes, and never listed, rather than left behind', async () => {
    const c = await setup();
    const known = new Set(h.fake.store.sessions.keys());
    const made = h.fake.holdNext('POST', '/api/sessions', { mode: 'after' });
    const send = c.request('chat.send', { sessionKey: MAIN, message: 'first', idempotencyKey: 'lost-create' });
    await made.reached;
    const id = [...h.fake.store.sessions.keys()].find((k) => !known.has(k))!;
    // Hermes made it, and the answer is lost
    h.fake.dropConnections();
    await expect(send).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await waitUntil(() => !h.fake.store.sessions.has(id), 3_000, 'the session removed');
    expect(h.fake.requests.some((r) => r.method === 'DELETE' && r.path === `/api/sessions/${id}`)).toBe(true);
    const listed = await c.request('sessions.list', {}) as { sessions: Array<{ sessionId?: string }> };
    expect(listed.sessions.filter((s) => s.sessionId === id)).toEqual([]);
    // The next send makes main's session afresh
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'first', idempotencyKey: 'lost-create' })).toEqual({ runId: 'lost-create', status: 'started' });
    await c.waitForRunEnd('lost-create');
  });
});

describe('an unused Hermes session whose removal fails', () => {
  it('stays out of the list while the removal is tried again, until Hermes has removed it', async () => {
    const c = await setup({ seed: (fake) => fake.store.createSession({ id: 'elsewhere_2' }) });
    const known = new Set(h.fake.store.sessions.keys());
    const made = h.fake.holdNext('POST', '/api/sessions', { mode: 'after' });
    const send = c.request('chat.send', { sessionKey: MAIN, message: 'first', idempotencyKey: 'retry-remove' });
    await made.reached;
    const id = [...h.fake.store.sessions.keys()].find((k) => !known.has(k))!;
    h.sidecar.ctx.state.putSession({ key: MAIN, sessionId: 'elsewhere_2', lineageRootId: 'elsewhere_2', hermesSessionKey: null, createdBySidecar: true, lastBoundRowId: 0, updatedAt: Date.now(), goneSessionId: null });
    h.fake.failNext('DELETE', '/api/sessions/:id', 500, { code: 'busy' });
    made.release();
    expect(await send).toEqual({ runId: 'retry-remove', status: 'started' });
    await waitUntil(() => h.fake.requests.some((r) => r.method === 'DELETE' && r.path === `/api/sessions/${id}`), 3_000, 'the first removal');
    await sleep(100);
    expect(h.fake.store.sessions.has(id)).toBe(true);
    const listed = await c.request('sessions.list', {}) as { sessions: Array<{ sessionId?: string }> };
    expect(listed.sessions.filter((s) => s.sessionId === id)).toEqual([]);
    await waitUntil(() => !h.fake.store.sessions.has(id), 4_000, 'the removal tried again');
    await c.waitForRunEnd('retry-remove');
  });
});

describe('the removal of an unused Hermes session, unconfirmed or overtaken', () => {
  const elsewhere = (id: string) => ({ key: MAIN, sessionId: id, lineageRootId: id, hermesSessionKey: null, createdBySidecar: true, lastBoundRowId: 0, updatedAt: Date.now(), goneSessionId: null });

  it('is tried again when Hermes answers without confirming it removed the session', async () => {
    const c = await setup({ seed: (fake) => fake.store.createSession({ id: 'elsewhere_3' }) });
    const sessions = h.sidecar.ctx.hermes.sessions;
    const realDelete = sessions.delete.bind(sessions);
    let deletes = 0;
    sessions.delete = async (id: string) => (++deletes === 1 ? false : realDelete(id));
    const known = new Set(h.fake.store.sessions.keys());
    const made = h.fake.holdNext('POST', '/api/sessions', { mode: 'after' });
    const send = c.request('chat.send', { sessionKey: MAIN, message: 'first', idempotencyKey: 'unconfirmed' });
    await made.reached;
    const id = [...h.fake.store.sessions.keys()].find((k) => !known.has(k))!;
    h.sidecar.ctx.state.putSession(elsewhere('elsewhere_3'));
    made.release();
    await send;
    await waitUntil(() => deletes >= 1);
    await sleep(100);
    const listed = await c.request('sessions.list', {}) as { sessions: Array<{ sessionId?: string }> };
    expect(listed.sessions.filter((s) => s.sessionId === id)).toEqual([]);
    await waitUntil(() => !h.fake.store.sessions.has(id), 4_000, 'the removal tried again');
    expect(deletes).toBe(2);
    await c.waitForRunEnd('unconfirmed');
  });

  it('is not undone by a list read that Hermes answered before the session was removed', async () => {
    const c = await setup({ seed: (fake) => fake.store.createSession({ id: 'elsewhere_4' }) });
    const known = new Set(h.fake.store.sessions.keys());
    const made = h.fake.holdNext('POST', '/api/sessions', { mode: 'after' });
    const send = c.request('chat.send', { sessionKey: MAIN, message: 'first', idempotencyKey: 'stale-list' });
    await made.reached;
    const id = [...h.fake.store.sessions.keys()].find((k) => !known.has(k))!;
    h.sidecar.ctx.state.putSession(elsewhere('elsewhere_4'));
    // Signalled once the directory has had Hermes' answer to the removal and released the session
    // (its continuation runs in the microtasks right after the answer)
    const sessions = h.sidecar.ctx.hermes.sessions;
    const realDelete = sessions.delete.bind(sessions);
    let confirmed = false;
    sessions.delete = async (sessionId: string) => {
      const deleted = await realDelete(sessionId);
      setImmediate(() => { confirmed = true; });
      return deleted;
    };
    // A list read whose answer, built while the session still exists, is held until after its removal
    h.sidecar.ctx.directory.invalidate();
    const listHeld = h.fake.holdNext('GET', '/api/sessions', { mode: 'after' });
    const listing = c.request('sessions.list', {}) as Promise<{ sessions: Array<{ key: string; sessionId?: string }> }>;
    await listHeld.reached;
    made.release();
    await send;
    await waitUntil(() => confirmed, 3_000, 'the removal confirmed and released');
    listHeld.release();
    const listed = await listing;
    expect(listed.sessions.filter((s) => s.sessionId === id)).toEqual([]);
    expect(h.sidecar.ctx.state.allSessions().filter((e) => e.sessionId === id)).toEqual([]);
    await c.waitForRunEnd('stale-list');
  });
});

describe('a Hermes session made for main that something else took first', () => {
  const mapping = (key: string, sessionId: string) => ({
    key, sessionId, lineageRootId: sessionId, hermesSessionKey: null, createdBySidecar: true, lastBoundRowId: 0, updatedAt: Date.now(), goneSessionId: null,
  });

  it('is not deleted when another key used it meanwhile', async () => {
    const c = await setup();
    const known = new Set(h.fake.store.sessions.keys());
    const made = h.fake.holdNext('POST', '/api/sessions', { mode: 'after' });
    const send = c.request('chat.send', { sessionKey: MAIN, message: 'first', idempotencyKey: 'taken-main' });
    await made.reached;
    const id = [...h.fake.store.sessions.keys()].find((k) => !known.has(k))!;
    // Its plain direct key is read, then a turn goes in it under that key
    const direct = `agent:hermes:direct:${id}`;
    await c.request('chat.history', { sessionKey: direct, limit: 5 });
    await c.request('chat.send', { sessionKey: direct, message: 'mine now', idempotencyKey: 'taken-direct' });
    await c.waitForRunEnd('taken-direct');
    made.release();
    await expect(send).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await sleep(50);
    expect(h.fake.requests.filter((r) => r.method === 'DELETE' && r.path === `/api/sessions/${id}`)).toEqual([]);
    expect(h.fake.store.sessions.has(id)).toBe(true);
    expect(h.sidecar.ctx.state.session(direct)?.sessionId).toBe(id);
  });

  it('stays out of the list until Hermes has removed it, when main was mapped elsewhere meanwhile', async () => {
    const c = await setup({ seed: (fake) => fake.store.createSession({ id: 'elsewhere' }) });
    const known = new Set(h.fake.store.sessions.keys());
    const made = h.fake.holdNext('POST', '/api/sessions', { mode: 'after' });
    const send = c.request('chat.send', { sessionKey: MAIN, message: 'first', idempotencyKey: 'unused-main' });
    await made.reached;
    const id = [...h.fake.store.sessions.keys()].find((k) => !known.has(k))!;
    // A list read now caches Hermes' rows, the new session among them
    await c.request('sessions.list', {});
    h.sidecar.ctx.state.putSession(mapping(MAIN, 'elsewhere'));
    const removing = h.fake.holdNext('DELETE', '/api/sessions/:id');
    made.release();
    expect(await send).toEqual({ runId: 'unused-main', status: 'started' });
    await removing.reached;
    const listed = await c.request('sessions.list', {}) as { sessions: Array<{ key: string; sessionId?: string }> };
    expect(listed.sessions.filter((s) => s.sessionId === id)).toEqual([]);
    removing.release();
    await c.waitForRunEnd('unused-main');
    const after = await c.request('sessions.list', {}) as { sessions: Array<{ key: string; sessionId?: string }> };
    expect(after.sessions.filter((s) => s.sessionId === id)).toEqual([]);
    expect(h.sidecar.ctx.state.allSessions().filter((e) => e.sessionId === id)).toEqual([]);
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

describe('a conversation the full session map cannot hold', () => {
  it('is read from Hermes all the same, not taken for one that moved', async () => {
    const c = await setup({
      sidecar: { stateLimits: { maxSessions: 1 } },
      seed: (fake) => {
        fake.store.createSession({ id: 'busy_1' });
        fake.store.seedTurn(fake.store.createSession({ id: 'other_1' }).id, 'hello', 'hi there');
      },
    });
    // The one counted mapping is busy, so it cannot be evicted for another
    h.fake.store.scripts.push([{ hang: true }]);
    await c.request('chat.send', { sessionKey: 'agent:hermes:direct:busy_1', message: 'long', idempotencyKey: 'full-busy' });
    const read = await c.request('chat.history', { sessionKey: 'agent:hermes:direct:other_1', limit: 20 }) as History;
    expect(read.sessionId).toBe('other_1');
    expect(read.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(h.sidecar.ctx.state.session('agent:hermes:direct:other_1')).toBeNull();
    await c.request('chat.abort', { sessionKey: 'agent:hermes:direct:busy_1' });
  });
});

describe('a conversation under a hashed key, deleted in Hermes', () => {
  it('reads as deleted in every tab, not only in the first one that noticed', async () => {
    const c = await setup({ seed: (fake) => fake.store.seedTurn(fake.store.createSession({ id: 'has space' }).id, 'hi', 'hello') });
    const listed = await c.request('sessions.list', {}) as { sessions: Array<{ key: string }> };
    const key = listed.sessions.map((s) => s.key).find((k) => k.includes(':direct:h~'))!;
    expect(key).toBeDefined();
    const tail = await c.request('chat.history', { sessionKey: key, limit: 1, maxBytes: 200 }) as History & { olderCursor?: string };
    expect(tail.messages).toHaveLength(1);
    h.fake.store.deleteSession('has space');
    // The first tab notices; the second reads after it; the second's cursor read too
    for (let tab = 0; tab < 2; tab++) {
      expect(await c.request('chat.history', { sessionKey: key, limit: 20 })).toMatchObject({ sessionId: 'hermes-deleted:has space', messages: [] });
    }
    expect(await c.request('chat.history', { sessionKey: key, limit: 20, cursor: tail.olderCursor })).toMatchObject({ sessionId: 'hermes-deleted:has space', messages: [], windowReset: true });
    await expect(c.request('chat.send', { sessionKey: key, message: 'hello?', idempotencyKey: 'hashed-gone' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('a conversation under a plain-id key, deleted in Hermes', () => {
  it('reads as deleted without asking Hermes again on every read', async () => {
    const c = await setup({ seed: (fake) => fake.store.seedTurn(fake.store.createSession({ id: 'plain_gone' }).id, 'hi', 'hello') });
    const key = 'agent:hermes:direct:plain_gone';
    expect((await c.request('chat.history', { sessionKey: key, limit: 5 }) as History).messages).toHaveLength(2);
    h.fake.store.deleteSession('plain_gone');
    const lookups = () => h.fake.requests.filter((r) => r.method === 'GET' && r.path === '/api/sessions/plain_gone').length;
    expect(await c.request('chat.history', { sessionKey: key, limit: 5 })).toMatchObject({ sessionId: 'hermes-deleted:plain_gone', messages: [] });
    const before = lookups();
    for (let read = 0; read < 3; read++) {
      expect(await c.request('chat.history', { sessionKey: key, limit: 5 })).toMatchObject({ sessionId: 'hermes-deleted:plain_gone', messages: [] });
    }
    expect(lookups()).toBe(before);
    await expect(c.request('chat.send', { sessionKey: key, message: 'hello?', idempotencyKey: 'plain-gone' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('a history cursor that ends at a Hermes page edge', () => {
  type Page = History & { olderCursor?: string; windowReset?: boolean; hasMore?: boolean };
  const KEY = 'agent:hermes:direct:edge';
  /** A tail read that walks Hermes pages of rows Nerve does not see, so it stops at a Hermes page edge. */
  async function edgeCursor(): Promise<{ c: GatewayClient; tail: Page }> {
    const c = await setup({
      seed: (fake) => {
        fake.store.createSession({ id: 'edge' });
        for (let i = 0; i < 20; i++) fake.store.seedTurn('edge', `old q${i}`, `old a${i}`);
        for (let i = 0; i < 400; i++) fake.store.appendRow('edge', { role: 'session_meta' });
        fake.store.seedTurn('edge', 'new q1', 'new a1');
        fake.store.seedTurn('edge', 'new q2', 'new a2');
      },
    });
    const tail = await c.request('chat.history', { sessionKey: KEY, limit: 10 }) as Page;
    expect(tail.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(tail.olderCursor).toBeDefined();
    return { c, tail };
  }

  it('still leads to the older turns when nothing changed', async () => {
    const { c, tail } = await edgeCursor();
    let cursor = tail.olderCursor;
    const older: string[] = [];
    for (let page = 0; page < 10 && cursor; page++) {
      const read = await c.request('chat.history', { sessionKey: KEY, limit: 10, cursor }) as Page;
      expect(read.windowReset).toBeUndefined();
      older.unshift(...read.messages.map((m) => (m.content[0]?.text ?? '')));
      cursor = read.olderCursor;
    }
    expect(cursor).toBeUndefined();
    expect(older).toHaveLength(40);
    expect(older[0]).toBe('old q0');
  });

  it('still leads to the rows before it when the conversation grew since (no windowReset for an append)', async () => {
    const c = await setup({
      seed: (fake) => {
        // 501 visible rows and no hidden ones: the tail read fills its 500 entries at a Hermes page's end
        fake.store.createSession({ id: 'grows' });
        fake.store.appendRow('grows', { role: 'user', content: 'the very first' });
        for (let i = 0; i < 250; i++) {
          fake.store.appendRow('grows', { role: 'user', content: `q${i}` });
          fake.store.appendRow('grows', { role: 'assistant', content: `a${i}`, finish_reason: 'stop' });
        }
      },
    });
    const key = 'agent:hermes:direct:grows';
    const tail = await c.request('chat.history', { sessionKey: key, limit: 500, maxBytes: 16 * 1024 * 1024 }) as Page;
    expect(tail.messages).toHaveLength(500);
    expect(tail.olderCursor).toBeDefined();
    expect(decodeCursor(tail.olderCursor!)?.hc).toBeNull();
    // A turn lands at the tail before the reader asks for the page before
    h.fake.store.seedTurn('grows', 'new q', 'new a');
    const older = await c.request('chat.history', { sessionKey: key, limit: 500, maxBytes: 16 * 1024 * 1024, cursor: tail.olderCursor }) as Page;
    expect(older.windowReset).toBeUndefined();
    expect(older.messages.map((m) => m.content[0]?.text)).toEqual(['the very first']);
    expect(older.olderCursor).toBeUndefined();
  });

  it('is checked against the conversation: after an in-place compaction it answers a fresh tail with windowReset', async () => {
    const { c, tail } = await edgeCursor();
    h.fake.store.compactInPlace('edge');
    const after = await c.request('chat.history', { sessionKey: KEY, limit: 10, cursor: tail.olderCursor }) as Page;
    expect(after.windowReset).toBe(true);
    expect(after.messages.length).toBeGreaterThan(0);
  });
});

describe('a plain-id conversation whose deletion a send found first', () => {
  it('reads as deleted without asking Hermes again on every read', async () => {
    const c = await setup({ seed: (fake) => fake.store.seedTurn(fake.store.createSession({ id: 'sent_gone' }).id, 'hi', 'hello') });
    const key = 'agent:hermes:direct:sent_gone';
    await c.request('chat.history', { sessionKey: key, limit: 5 });
    h.fake.store.deleteSession('sent_gone');
    await expect(c.request('chat.send', { sessionKey: key, message: 'still there?', idempotencyKey: 'sent-gone' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const lookups = () => h.fake.requests.filter((r) => r.method === 'GET' && r.path === '/api/sessions/sent_gone').length;
    const before = lookups();
    for (let read = 0; read < 3; read++) {
      expect(await c.request('chat.history', { sessionKey: key, limit: 5 })).toMatchObject({ sessionId: 'hermes-deleted:sent_gone', messages: [] });
    }
    expect(lookups()).toBe(before);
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

  it('does not bind the prompt of a send on B to a row of A with the same words', async () => {
    const c = await setup();
    const a = await mainOnA(c);
    // A turn made outside the sidecar (Hermes' own app), with the words the next send will have
    h.fake.store.seedTurn(a, 'same words', 'answered outside');
    const held = h.fake.holdNext('GET', '/api/sessions/:id/messages', { mode: 'after' });
    const late = c.request('chat.history', { sessionKey: MAIN, limit: 20 }) as Promise<History>;
    await held.reached;
    // A is deleted and main moves to B, where a send with the same words is posted while A's page is out
    h.fake.store.deleteSession(a);
    h.fake.store.scripts.push([{ gate: 'on-b' }, { complete: 'answered on B' }]);
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'same words', idempotencyKey: 'same-b' })).toEqual({ runId: 'same-b', status: 'started' });
    const b = h.sidecar.ctx.state.session(MAIN)!.sessionId!;
    expect(b).not.toBe(a);
    await sleep(30);
    held.release();
    const read = await late;
    expect(read.sessionId).toBe(b);
    expect(read.messages.filter((m) => m.role === 'user').map((m) => m.idempotencyKey ?? null)).toEqual(['same-b:user']);
    h.fake.store.openGate('on-b');
    await c.waitForRunEnd('same-b');
    expect(textOf(c.streamEvents('same-b').find((e) => (e.payload as { state?: string }).state === 'final'))).toBe('answered on B');
  });

  it('answers a retryable error, not a page of a session main has left, when main moves again during the second read', async () => {
    const c = await setup({
      seed: (fake) => {
        for (const id of ['moved_b', 'moved_c']) fake.store.seedTurn(fake.store.createSession({ id }).id, `on ${id}`, 'ok');
      },
    });
    await mainOnA(c);
    const state = h.sidecar.ctx.state;
    // As a card that resets main would: map it to another Hermes session
    const moveMainTo = (id: string) => state.putSession({ ...state.session(MAIN)!, sessionId: id, lineageRootId: id });
    const first = h.fake.holdNext('GET', '/api/sessions/:id/messages', { mode: 'after' });
    const late = c.request('chat.history', { sessionKey: MAIN, limit: 20 }) as Promise<History>;
    await first.reached;
    moveMainTo('moved_b');
    const second = h.fake.holdNext('GET', '/api/sessions/:id/messages', { mode: 'after' });
    first.release();
    await second.reached;
    moveMainTo('moved_c');
    second.release();
    await expect(late).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    // One move during a read still answers with the session main moved to
    const once = h.fake.holdNext('GET', '/api/sessions/:id/messages', { mode: 'after' });
    const next = c.request('chat.history', { sessionKey: MAIN, limit: 20 }) as Promise<History>;
    await once.reached;
    moveMainTo('moved_b');
    once.release();
    expect((await next).sessionId).toBe('moved_b');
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


describe('a key mapped while the directory waited on Hermes', () => {
  const mapping = (key: string, sessionId: string, lastBoundRowId = 0) => ({
    key, sessionId, lineageRootId: sessionId, hermesSessionKey: null, createdBySidecar: true, lastBoundRowId, updatedAt: Date.now(), goneSessionId: null,
  });

  it('keeps that mapping when the lookup answers late, whether Hermes found the session or not', async () => {
    await setup({ seed: (fake) => fake.store.createSession({ id: 'plain_1' }) });
    const { state, directory } = h.sidecar.ctx;
    const found = 'agent:hermes:direct:plain_1';
    let held = h.fake.holdNext('GET', '/api/sessions/:id', { mode: 'after' });
    let lookup = directory.resolve(found);
    await held.reached;
    state.putSession(mapping(found, 'plain_1', 7));
    held.release();
    expect(await lookup).toMatchObject({ sessionId: 'plain_1', lastBoundRowId: 7, createdBySidecar: true });
    expect(state.session(found)).toMatchObject({ lastBoundRowId: 7, createdBySidecar: true });
    // Hermes answered "no such session" before a card made it and mapped the key: not a deleted conversation
    const made = 'agent:hermes:direct:made_1';
    held = h.fake.holdNext('GET', '/api/sessions/:id', { mode: 'after' });
    lookup = directory.resolve(made);
    await held.reached;
    h.fake.store.createSession({ id: 'made_1' });
    state.putSession(mapping(made, 'made_1'));
    held.release();
    expect(await lookup).toMatchObject({ sessionId: 'made_1', goneSessionId: null });
  });

  it('sends to the session main was mapped to while the send read its floor', async () => {
    const c = await setup({ seed: (fake) => fake.store.createSession({ id: 'reset_2' }) });
    await c.request('chat.send', { sessionKey: MAIN, message: 'first', idempotencyKey: 'floor-1' });
    await c.waitForRunEnd('floor-1');
    const { state } = h.sidecar.ctx;
    const held = h.fake.holdNext('GET', '/api/sessions/:id/messages', { mode: 'after' });
    const send = c.request('chat.send', { sessionKey: MAIN, message: 'second', idempotencyKey: 'floor-2' });
    await held.reached;
    state.putSession(mapping(MAIN, 'reset_2'));
    held.release();
    expect(await send).toEqual({ runId: 'floor-2', status: 'started' });
    await c.waitForRunEnd('floor-2');
    expect(runPosts().map((p) => (p.body as { input: string }).input)).toEqual(['first', 'second']);
    expect((runPosts()[1].body as { session_id?: string }).session_id).toBe('reset_2');
    expect(state.send('floor-2')).toMatchObject({ sessionId: 'reset_2', status: 'completed' });
  });

  it('refuses the send, retryable, when main keeps moving through every try', async () => {
    const ids = ['hop_1', 'hop_2', 'hop_3', 'hop_4'];
    const c = await setup({ seed: (fake) => { for (const id of ids) fake.store.createSession({ id }); } });
    await c.request('chat.send', { sessionKey: MAIN, message: 'first', idempotencyKey: 'hop-0' });
    await c.waitForRunEnd('hop-0');
    const { state } = h.sidecar.ctx;
    // Only the pre-send floor read asks for one row. A late transcript read
    // from the first run must not consume one of the four pauses.
    const holdFloor = () => h.fake.holdNext('GET', '/api/sessions/:id/messages', {
      mode: 'after', match: (query) => query.get('limit') === '1',
    });
    let held = holdFloor();
    const send = c.request('chat.send', { sessionKey: MAIN, message: 'second', idempotencyKey: 'hop-1' });
    // Main moves while each try reads its floor
    for (const [i, id] of ids.entries()) {
      await held.reached;
      state.putSession(mapping(MAIN, id));
      const current = held;
      if (i < ids.length - 1) held = holdFloor();
      current.release();
    }
    await expect(send).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(runPosts().map((p) => (p.body as { input: string }).input)).toEqual(['first']);
    expect(state.send('hop-1')).toBeNull();
  });

  it('sends to the session main was mapped to while the send made one, and removes the one it made', async () => {
    const c = await setup({ seed: (fake) => fake.store.createSession({ id: 'reset_1' }) });
    const { state } = h.sidecar.ctx;
    const held = h.fake.holdNext('POST', '/api/sessions', { mode: 'after' });
    const send = c.request('chat.send', { sessionKey: MAIN, message: 'hello', idempotencyKey: 'made-race' });
    await held.reached;
    // A card resets main meanwhile: it maps main to a session of its own
    state.putSession(mapping(MAIN, 'reset_1'));
    held.release();
    expect(await send).toEqual({ runId: 'made-race', status: 'started' });
    await c.waitForRunEnd('made-race');
    expect(state.session(MAIN)?.sessionId).toBe('reset_1');
    expect(runPosts().map((p) => (p.body as { session_id?: string }).session_id)).toEqual(['reset_1']);
    const made = [...h.fake.store.sessions.keys()].filter((id) => id !== 'reset_1');
    expect(made).toHaveLength(0);
    expect(h.fake.requests.filter((r) => r.method === 'DELETE').map((r) => r.path)).toHaveLength(1);
  });
});

describe('the run state chat.history reports', () => {
  it('is the state when the answer is built, not when the read began', async () => {
    const c = await setup();
    h.fake.store.scripts.push([{ gate: 'ends-during-read' }, { complete: 'done' }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'go', idempotencyKey: 'sampled' });
    await c.waitFor(() => c.streamKinds('sampled').includes('chat:status'));
    // The read's tail fetch answers late; the run ends while it is out
    h.fake.delayNext('GET', '/api/sessions/:id/messages', 300, { mode: 'before' });
    const read = c.request('chat.history', { sessionKey: MAIN, limit: 20 }) as Promise<History & { sessionInfo: { hasActiveRun: boolean } }>;
    await sleep(30);
    h.fake.store.openGate('ends-during-read');
    await c.waitForRunEnd('sampled');
    const answer = await read;
    expect(answer.sessionInfo.hasActiveRun).toBe(false);
    expect(answer.inFlightRun).toBeUndefined();
  });
});

describe('a Hermes stream that lost events while the sidecar was away', () => {
  it('starts the text over after the gap rather than gluing it on', async () => {
    const c = await setup();
    h.fake.store.backlogLimit = 2;
    h.fake.store.scripts.push([
      { delta: 'one ' }, { delta: 'two ' }, { gate: 'drop' }, { dropStream: true }, { delta: 'lost ' }, { delta: 'three ' }, { delta: 'four' },
      { gate: 'after-gap' }, { complete: 'one two lost three four' },
    ]);
    const deltaCount = () => c.streamEvents('gap').filter((e) => (e.payload as { state?: string }).state === 'delta').length;
    await c.request('chat.send', { sessionKey: MAIN, message: 'count', idempotencyKey: 'gap' });
    await c.waitFor(() => deltaCount() >= 2);
    // The reconnect waits until Hermes has emitted the rest and its backlog no longer holds 'lost '
    const reconnect = h.fake.holdNext('GET', '/v1/runs/:runId/events');
    h.fake.store.openGate('drop');
    await reconnect.reached;
    const run = [...h.fake.store.runs.values()].find((r) => r.input === 'count')!;
    const backlogText = () => run.backlog.map((item) => JSON.stringify(item.payload)).join('');
    await waitUntil(() => backlogText().includes('four') && !backlogText().includes('lost '), 5_000, 'the backlog without the lost event');
    reconnect.release();
    await c.waitFor(() => deltaCount() >= 4);
    h.fake.store.openGate('after-gap');
    await c.waitForRunEnd('gap');
    const deltas = c.streamEvents('gap').filter((e) => (e.payload as { state?: string }).state === 'delta').map((e) => e.payload as { deltaText: string; replace?: boolean });
    expect(deltas.map((d) => d.deltaText)).toEqual(['one ', 'two ', 'three ', 'four']);
    expect(deltas[2].replace).toBe(true);
    expect(deltas[3].replace).toBeUndefined();
    expect(textOf(c.streamEvents('gap').find((e) => (e.payload as { state?: string }).state === 'final'))).toBe('one two lost three four');
  });
});

describe('shutting down while a run\'s stream is still opening', () => {
  it('closes that stream instead of reading it', async () => {
    const c = await setup();
    h.fake.store.scripts.push([{ hang: true }]);
    h.fake.delayNext('GET', '/v1/runs/:runId/events', 300, { mode: 'before' });
    await c.request('chat.send', { sessionKey: MAIN, message: 'slow stream', idempotencyKey: 'closing' });
    await sleep(50);
    const t0 = Date.now();
    await h.sidecar.close();
    expect(Date.now() - t0).toBeLessThan(1_500);
  });
});

describe('the session list, when the backfill fails', () => {
  it('is the first page Hermes gave, marked as cut short, and is read again next time', async () => {
    await setup({ seed: (fake) => { for (let i = 0; i < 200; i++) fake.store.createSession({ id: `bf_${i}` }); } });
    const dir = h.sidecar.ctx.directory;
    dir.invalidate();
    const backfill = h.fake.holdNext('GET', '/api/sessions', { match: (q) => q.get('offset') === '200' });
    const reading = dir.listHermesPage();
    await backfill.reached;
    h.fake.dropConnections();
    const page = await reading;
    expect(page.truncated).toBe(true);
    expect(page.sessions.length).toBeGreaterThanOrEqual(200);
    // Not kept: the next read asks Hermes again
    const lists = h.fake.requests.filter((r) => r.method === 'GET' && r.path === '/api/sessions').length;
    await dir.listHermesPage();
    expect(h.fake.requests.filter((r) => r.method === 'GET' && r.path === '/api/sessions').length).toBeGreaterThan(lists);
  });
});

describe('the cached session list', () => {
  it('is not refilled by a list read that began before a change', async () => {
    const c = await setup();
    const dir = h.sidecar.ctx.directory;
    h.fake.delayNext('GET', '/api/sessions', 200, { mode: 'after' });
    const stale = dir.listHermes();
    await sleep(50);
    h.fake.store.createSession({ id: 'made_meanwhile' });
    dir.invalidate();
    expect((await stale).map((s) => s.id)).not.toContain('made_meanwhile');
    expect((await dir.listHermes()).map((s) => s.id)).toContain('made_meanwhile');
    void c;
  });
});
