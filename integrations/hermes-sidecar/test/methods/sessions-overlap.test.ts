/**
 * HS-01: what a send and a lifecycle change on the same key do when they overlap (src/methods/
 * sessions.ts, "Sends and lifecycle changes on one key"; docs/hs-01.md). Each race is pinned with the
 * fake's held requests and gates, not with timing.
 */
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { sleep, startHarness, type GatewayClient, type Harness } from '../helpers/harness.js';

let h: Harness;
afterEach(async () => {
  await h?.close();
});

const MAIN = 'agent:hermes:main';
const child = () => `agent:hermes:subagent:${randomUUID()}`;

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
    // The session made for the reset was removed again; history still holds both turns
    const made = [...h.fake.store.fenced];
    expect(made).toHaveLength(1);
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
    await readBack.reached;
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'queued during the reset', idempotencyKey: 'w-2' })).toEqual({ runId: 'w-2', status: 'started' });
    readBack.release();
    await expect(resetting).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringMatching(/Reset again/) });
    expect(c.runKinds('w-1')).toContain('chat:aborted');
    await c.waitForRunEnd('w-2');
    expect(c.runKinds('w-2')).toContain('chat:final');
    expect(runBodies().at(-1)).toMatchObject({ session_id: old, input: 'queued during the reset' });
    expect(hermesIdOf(MAIN)).toBe(old);
    // Nothing was made for it: the reset gave way before it asked Hermes for a session
    expect(sessionsMade()).toBe(1);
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
    // Inside the sidecar before the reset goes on (a send let through would post to the old session)
    await sleep(100);
    making.release();
    const { sessionId: fresh } = await resetting as { sessionId: string };
    expect(await sending).toEqual({ runId: 's-1', status: 'started' });
    expect(fresh).not.toBe(old);
    expect(runBodies().at(-1)).toMatchObject({ session_id: fresh });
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
    const prefs = h.sidecar.ctx.state.extension<{ efforts?: unknown }>('sessions').get(key);
    expect(prefs?.efforts).toBeUndefined();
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

describe('refusals that make nothing', () => {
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
    expect([...h.fake.store.sessions.values()].some((s) => s.title === 'No room')).toBe(false);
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
