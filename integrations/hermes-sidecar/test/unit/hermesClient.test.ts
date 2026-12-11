/**
 * The typed Hermes client against the fake Hermes.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHermesClient, type HermesClient } from '../../src/hermes/client.js';
import { HermesError } from '../../src/hermes/http.js';
import { hermesIdempotencyKey } from '../../src/hermes/runs.js';
import type { HermesRunEvent } from '../../src/hermes/types.js';
import { FAKE_API_KEY, startFakeHermes, type FakeHermes } from '../fake-hermes/index.js';

let fake: FakeHermes;
let client: HermesClient;

beforeEach(async () => {
  fake = await startFakeHermes();
  fake.store.stepGapMs = 1;
  client = createHermesClient({ baseUrl: new URL(fake.url), apiKey: FAKE_API_KEY, timeoutMs: 2_000 });
});

afterEach(async () => {
  client.close();
  await fake.close();
});

async function collect(stream: AsyncIterable<HermesRunEvent>): Promise<HermesRunEvent[]> {
  const out: HermesRunEvent[] = [];
  for await (const event of stream) out.push(event);
  return out;
}

describe('sessions', () => {
  it('creates, gets and lists sessions', async () => {
    const created = await client.sessions.create({ title: 'Mine' });
    expect(created).toMatchObject({ id: expect.stringMatching(/^api_/), title: 'Mine' });
    expect(await client.sessions.get(created.id)).toMatchObject({ id: created.id });
    const { sessions } = await client.sessions.list({ limit: 10 });
    expect(sessions.map((s) => s.id)).toEqual([created.id]);
    await expect(client.sessions.get('missing')).rejects.toMatchObject({ status: 404, code: 'session_not_found' });
  });

  it('pages messages newest first with a cursor, and reads one message', async () => {
    const session = fake.store.createSession();
    for (let i = 0; i < 5; i++) fake.store.seedTurn(session.id, `q${i}`, `a${i}`);
    const first = await client.sessions.messages(session.id, { limit: 4 });
    expect(first.rows.map((r) => r.id)).toEqual([12, 13, 14, 15]);
    expect(first.hasMore).toBe(true);
    const next = await client.sessions.messages(session.id, { limit: 100, beforeCursor: first.nextCursor });
    expect(next.rows.map((r) => r.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(next.nextCursor).toBeNull();
    expect((await client.sessions.message(session.id, 2)).row).toMatchObject({ id: 2, role: 'assistant', content: 'a0' });
    await expect(client.sessions.message(session.id, 99)).rejects.toMatchObject({ status: 404 });
  });

  it('answers a rotated session id with the live tip', async () => {
    const session = fake.store.createSession();
    fake.store.seedTurn(session.id, 'q', 'a');
    const tip = fake.store.rotate(session.id);
    const page = await client.sessions.messages(session.id, { limit: 10 });
    expect(page.sessionId).toBe(tip.id);
    expect(page.rows).toHaveLength(3);
  });
});

describe('runs', () => {
  it('starts a run, streams its events, and replays an admitted key', async () => {
    const session = fake.store.createSession();
    const run = await client.runs.start({ input: 'hello', sessionId: session.id, idempotencyKey: 'key-1' });
    expect(run).toEqual({ runId: expect.stringMatching(/^run_/), status: 'started', replayed: false });
    const events = await collect(await client.runs.events(run.runId));
    expect(events.map((e) => e.event)).toEqual(['message.delta', 'message.delta', 'run.completed']);
    expect(events.map((e) => e.seq)).toEqual([0, 1, 2]);
    expect(events[2]).toMatchObject({ output: 'Echo: hello', run_id: run.runId });
    const replay = await client.runs.start({ input: 'hello', sessionId: session.id, idempotencyKey: 'key-1' });
    expect(replay).toEqual({ runId: run.runId, status: 'completed', replayed: true });
    await expect(client.runs.start({ input: 'other', sessionId: session.id, idempotencyKey: 'key-1' }))
      .rejects.toMatchObject({ status: 409, code: 'idempotency_key_conflict' });
    expect(await client.runs.status(run.runId)).toMatchObject({ run_id: run.runId, status: 'completed', output: 'Echo: hello' });
  });

  it('resumes events after a seq, through chunked frames', async () => {
    fake.store.chunkFrames = true;
    fake.store.scripts.push([{ delta: 'a' }, { delta: 'ü🚀' }, { delta: 'c' }, { complete: 'aü🚀c' }]);
    const session = fake.store.createSession();
    const run = await client.runs.start({ input: 'x', sessionId: session.id, idempotencyKey: 'key-2' });
    const all = await collect(await client.runs.events(run.runId));
    expect(all.map((e) => e.delta ?? e.event)).toEqual(['a', 'ü🚀', 'c', 'run.completed']);
    const later = await collect(await client.runs.events(run.runId, { lastSeq: 1 }));
    expect(later.map((e) => e.seq)).toEqual([2, 3]);
  });

  it('stops a run, and 404s a run it does not know', async () => {
    fake.store.scripts.push([{ hang: true }]);
    const session = fake.store.createSession();
    const run = await client.runs.start({ input: 'x', sessionId: session.id, idempotencyKey: 'key-3' });
    const stream = await client.runs.events(run.runId);
    expect(await client.runs.stop(run.runId)).toEqual({ run_id: run.runId, status: 'stopping' });
    const events = await collect(stream);
    expect(events.at(-1)?.event).toBe('run.cancelled');
    await expect(client.runs.events('run_nope')).rejects.toMatchObject({ status: 404 });
    await expect(client.runs.stop('run_nope')).rejects.toBeInstanceOf(HermesError);
  });

  it('closes a stream on request', async () => {
    fake.store.scripts.push([{ hang: true }]);
    const session = fake.store.createSession();
    const run = await client.runs.start({ input: 'x', sessionId: session.id, idempotencyKey: 'key-4' });
    const stream = await client.runs.events(run.runId);
    setTimeout(() => stream.close(), 30);
    await collect(stream).catch(() => []);
    await client.runs.stop(run.runId);
  });

  it('keeps a Hermes-safe idempotency key and digests one Hermes would refuse', () => {
    const digest = () => 'd'.repeat(32);
    expect(hermesIdempotencyKey('abc-123_x', digest)).toBe('abc-123_x');
    expect(hermesIdempotencyKey('has space', digest)).toBe(`nerve-${'d'.repeat(32)}`);
    expect(hermesIdempotencyKey('x'.repeat(256), digest)).toBe(`nerve-${'d'.repeat(32)}`);
  });
});

describe('capabilities', () => {
  it('reads health without a key, and the capture as capabilities', async () => {
    const keyless = createHermesClient({ baseUrl: new URL(fake.url), apiKey: 'wrong-key', timeoutMs: 1_000 });
    expect(await keyless.capabilities.health()).toEqual({ ok: true, version: '1.0.0' });
    await expect(keyless.capabilities.capabilities()).rejects.toMatchObject({ status: 401, code: 'gateway_auth_failed' });
    keyless.close();
    expect(await client.capabilities.capabilities()).toMatchObject({ platform: 'hermes-agent', features: { run_events_sse: true } });
  });
});
