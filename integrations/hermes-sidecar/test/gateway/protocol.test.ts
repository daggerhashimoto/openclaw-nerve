/**
 * The protocol layer against a running sidecar: handshake, auth, dispatch, scopes, seq, tick and
 * shutdown.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { implementedEvents, implementedMethods } from '../../src/manifest.js';
import { GatewayClient, RpcError, startHarness, TEST_TOKEN, waitUntil, type Harness } from '../helpers/harness.js';

let h: Harness;
afterEach(async () => {
  await h?.close();
});

async function rawClient(): Promise<GatewayClient> {
  const client = new GatewayClient(h.sidecar.url);
  h.clients.push(client);
  await client.open();
  await client.waitFor(() => client.nonce !== null);
  return client;
}

describe('connect', () => {
  it('sends a challenge, then answers connect with a v4 hello-ok listing exactly the implemented methods', async () => {
    h = await startHarness();
    const c = await h.client();
    expect(c.nonce).toMatch(/^[0-9a-f-]{36}$/);
    const hello = c.hello!;
    expect(hello).toMatchObject({
      type: 'hello-ok',
      protocol: 4,
      server: { version: expect.stringMatching(/^nerve-hermes-sidecar\/0\.1\.0 \(hermes-agent /), connId: expect.any(String) },
      snapshot: { presence: [], health: {}, stateVersion: { presence: 0, health: 0 } },
      auth: { method: 'token', role: 'operator' },
      policy: { maxPayload: 8 * 1024 * 1024, maxBufferedBytes: 16 * 1024 * 1024, tickIntervalMs: 30_000 },
    });
    // What the registry holds: the manifest's implemented methods and events, less those of a group
    // that is off (server.ts checks that at startup), and always the chat core's
    const { methods, events } = hello.features as { methods: string[]; events: string[] };
    expect(methods).toEqual(h.sidecar.registry.methods());
    expect(implementedMethods()).toEqual(expect.arrayContaining(methods));
    expect(methods).toEqual(expect.arrayContaining(['agents.list', 'chat.abort', 'chat.history', 'chat.message.get', 'chat.send', 'sessions.list']));
    expect(events).toEqual(h.sidecar.registry.events());
    expect(implementedEvents()).toEqual(expect.arrayContaining(events));
    expect(events).toEqual(expect.arrayContaining(['agent', 'chat', 'connect.challenge', 'sessions.changed', 'shutdown', 'tick']));
    expect((hello.policy as Record<string, unknown>).attachments).toBeUndefined();
    expect((hello.auth as { scopes: string[] }).scopes).toEqual(['operator.admin', 'operator.read', 'operator.write', 'operator.approvals', 'operator.pairing']);
  });

  it('refuses a wrong token, a missing token and a wrong protocol, and closes the socket', async () => {
    h = await startHarness();
    for (const token of ['wrong-token-0123456789', null]) {
      const c = await rawClient();
      const err = await c.connect(token).catch((e: RpcError) => e);
      expect(err).toMatchObject({ code: 'UNAUTHORIZED', message: 'unauthorized: gateway token missing or invalid' });
      await c.waitForClose();
      expect(c.closeCode).toBe(1008);
      expect(c.closeReason).toBe('unauthorized');
    }
    const c = await rawClient();
    const err = await c.request('connect', { minProtocol: 5, maxProtocol: 6, client: { id: 'test' }, auth: { token: TEST_TOKEN } }).catch((e: RpcError) => e);
    expect(err).toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringMatching(/protocol/) });
    await c.waitForClose();
    expect(h.sidecar.ctx.hub.ready()).toHaveLength(0);
  });

  it('closes a socket whose first request is not connect, or that sends no valid frame', async () => {
    h = await startHarness();
    const early = await rawClient();
    await expect(early.request('chat.history', { sessionKey: 'agent:hermes:main' })).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: 'connect first' });
    await early.waitForClose();
    const junk = await rawClient();
    junk.ws!.send('{not json');
    await junk.waitForClose();
    expect(junk.closeCode).toBe(1008);
    const binary = await h.client();
    binary.ws!.send(Buffer.from([1, 2, 3]));
    await binary.waitForClose();
    expect(binary.closeCode).toBe(1003);
  });

  it('closes a socket that does not connect in time', async () => {
    h = await startHarness({ sidecar: { challengeTimeoutMs: 50 } });
    const c = await rawClient();
    await c.waitForClose();
    expect(c.closeCode).toBe(1008);
    expect(c.closeReason).toBe('connect timeout');
  });

  // What a device block's verdict is, and what a bad block costs, is the device verifier's and the
  // hardening's to decide; the protocol layer only guarantees a token-only connect and a kept verdict
  it('connects with the token alone, without a device block, and keeps that there was none', async () => {
    h = await startHarness();
    const c = await rawClient();
    await c.request('connect', {
      minProtocol: 4, maxProtocol: 4, client: { id: 'test', version: '1', platform: 'node', mode: 'test' },
      auth: { token: TEST_TOKEN },
    });
    const [conn] = h.sidecar.ctx.hub.ready();
    expect(conn.device).toEqual({ status: 'absent' });
  });
});

describe('dispatch', () => {
  it('answers unknown and unadvertised methods with the exact text Nerve matches', async () => {
    h = await startHarness();
    const c = await h.client();
    for (const method of ['agents.create', 'talk.catalog', 'no.such.method', 'better-prompt.session.v1']) {
      await expect(c.request(method, {})).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: `unknown method: ${method}` });
    }
    await expect(c.request('connect', {})).rejects.toMatchObject({ message: 'already connected' });
  });

  it('answers a malformed request by id and keeps the connection', async () => {
    h = await startHarness();
    const c = await h.client();
    c.send({ type: 'req', id: 'bad-1', method: 'chat.history', params: [1, 2] });
    await c.waitFor(() => c.frames.some((f) => f.id === 'bad-1'));
    expect(c.frames.find((f) => f.id === 'bad-1')).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } });
    await expect(c.request('agents.list')).resolves.toMatchObject({ defaultId: 'hermes' });
  });

  it('enforces the scope a method needs', async () => {
    h = await startHarness();
    const reader = await h.client({ scopes: ['operator.read'] });
    await expect(reader.request('chat.history', { sessionKey: 'agent:hermes:main' })).resolves.toMatchObject({ messages: [] });
    await expect(reader.request('chat.send', { sessionKey: 'agent:hermes:main', message: 'x', idempotencyKey: 'k' }))
      .rejects.toMatchObject({ code: 'FORBIDDEN', message: 'missing scope: operator.write' });
    const nobody = await h.client({ scopes: ['made.up'] });
    expect((nobody.hello!.auth as { scopes: string[] }).scopes).toEqual([]);
    await expect(nobody.request('agents.list')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

describe('events', () => {
  it('numbers events per connection from 1 and sends tick', async () => {
    h = await startHarness({ sidecar: { policy: { tickIntervalMs: 40 } } });
    const c = await h.client();
    await c.waitFor(() => c.events.filter((e) => e.event === 'tick').length >= 2);
    expect(c.events.slice(0, 2).map((e) => e.seq)).toEqual([1, 2]);
    expect(c.events[0].payload).toEqual({ ts: expect.any(Number) });
  });

  it('sends a run\'s chat, agent and sessions.changed frames only to connections that may read a chat', async () => {
    h = await startHarness({ sidecar: { policy: { tickIntervalMs: 40 } } });
    const sender = await h.client();
    const reader = await h.client({ scopes: ['operator.read'] });
    const blind = await h.client({ scopes: ['made.up'] });
    await sender.request('chat.send', { sessionKey: 'agent:hermes:main', message: 'hi', idempotencyKey: 'scoped' });
    await sender.waitForRunEnd('scoped');
    await reader.waitForRunEnd('scoped');
    await blind.waitFor(() => blind.events.filter((e) => e.event === 'tick').length >= 2);
    await reader.waitFor(() => reader.events.some((e) => e.event === 'sessions.changed'));
    const kinds = (c: GatewayClient) => new Set(c.events.map((e) => e.event));
    expect([...kinds(reader)]).toEqual(expect.arrayContaining(['chat', 'agent', 'sessions.changed']));
    expect([...kinds(blind)].filter((k) => k === 'chat' || k === 'agent' || k === 'sessions.changed')).toEqual([]);
  });

  it('frees the slot of a client closed for not reading at once, rather than when its close handshake times out', async () => {
    h = await startHarness({
      sidecar: { policy: { maxBufferedBytes: 256 * 1024 } },
      seed: (fake) => {
        const session = fake.store.createSession({ id: 'big_rows' });
        for (let i = 0; i < 20; i++) fake.store.seedTurn(session.id, `q${i}`, String(i).repeat(20_000));
      },
    });
    const reader = await h.client();
    const staller = await h.client();
    staller.ws!.pause();
    for (let i = 0; i < 200; i++) staller.send({ type: 'req', id: `stall-${i}`, method: 'chat.history', params: { sessionKey: 'agent:hermes:direct:big_rows', limit: 40, maxChars: 500_000 } });
    await waitUntil(() => h.sidecar.ctx.hub.ready().length === 1, 10_000, 'the staller closed');
    await waitUntil(() => h.sidecar.ctx.hub.all().length === 1, 2_000, 'its slot freed');
    expect(h.sidecar.ctx.hub.readyCount).toBe(1);
    await expect(reader.request('agents.list')).resolves.toBeDefined();
  });

  it('does not send an event too large for one frame: it leaves a gap in seq, and the connection stays', async () => {
    h = await startHarness();
    const c = await h.client();
    const [conn] = h.sidecar.ctx.hub.ready();
    expect(h.sidecar.ctx.hub.sendTo(conn.id, 'seam-test.small', { n: 1 })).toBe(true);
    // A burst of events larger than a quarter of the client's buffer: none is sent, none closes it
    for (let i = 0; i < 4; i++) expect(h.sidecar.ctx.hub.sendTo(conn.id, 'seam-test.big', { text: 'x'.repeat(5 * 1024 * 1024) })).toBe(false);
    expect(h.sidecar.ctx.hub.sendTo(conn.id, 'seam-test.small', { n: 2 })).toBe(true);
    await c.waitFor(() => c.events.filter((e) => e.event === 'seam-test.small').length === 2);
    const [first, second] = c.events.filter((e) => e.event === 'seam-test.small');
    expect(second.seq! - first.seq!).toBe(5);
    expect(c.events.some((e) => e.event === 'seam-test.big')).toBe(false);
    expect(c.closeCode).toBeNull();
  });

  it('tells clients it is shutting down, then closes them with 1012', async () => {
    h = await startHarness();
    const c = await h.client();
    await h.sidecar.close();
    await c.waitForClose();
    expect(c.events.at(-1)).toMatchObject({ event: 'shutdown', payload: { reason: 'sidecar stopping' } });
    expect(c.closeCode).toBe(1012);
  });
});
