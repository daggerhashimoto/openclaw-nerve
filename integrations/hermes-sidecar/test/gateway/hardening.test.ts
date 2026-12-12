/**
 * Security against a running sidecar: device signatures, the device allow-list, failed-connect lockout,
 * request floods, oversized frames, origins and peers, and what a Hermes auth failure lets out.
 */
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createLogger } from '../../src/log.js';
import { hardening } from '../../src/protocol/hardening.js';
import { FAKE_API_KEY } from '../fake-hermes/index.js';
import { GatewayClient, RpcError, sleep, startHarness, TEST_TOKEN, type Harness } from '../helpers/harness.js';
import { makeDevice, signDevice, type TestDevice } from '../unit/hardening-signer.js';

const SCOPES = ['operator.admin', 'operator.read', 'operator.write', 'operator.approvals', 'operator.pairing'];
const CLIENT = { id: 'openclaw-control-ui', version: '0.1.0', platform: 'web', mode: 'webchat', instanceId: 'security' };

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

/** Connect params as Nerve's proxy sends them: the token, and a device block signed for `nonce`. */
function signedConnect(device: TestDevice | null, nonce: string, overrides: { signedAt?: number; scopes?: string[] } = {}): Record<string, unknown> {
  const scopes = overrides.scopes ?? SCOPES;
  return {
    minProtocol: 4,
    maxProtocol: 4,
    client: CLIENT,
    role: 'operator',
    scopes,
    auth: { token: TEST_TOKEN },
    caps: ['tool-events'],
    ...(device ? { device: signDevice(device, { clientId: CLIENT.id, clientMode: CLIENT.mode, role: 'operator', scopes, token: TEST_TOKEN, nonce, signedAt: overrides.signedAt }) } : {}),
  };
}

/** The status of a WebSocket upgrade with these headers: 101 when it opened. */
/** A refused upgrade's status and Retry-After header (101 and none when it opened). */
function upgradeRefusal(url: string, headers: Record<string, string> = {}): Promise<{ status: number; retryAfter?: string }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers });
    ws.on('unexpected-response', (_req, res) => {
      const retryAfter = res.headers['retry-after'];
      resolve({ status: res.statusCode ?? 0, ...(typeof retryAfter === 'string' ? { retryAfter } : {}) });
      res.resume();
      ws.terminate();
    });
    ws.on('open', () => { resolve({ status: 101 }); ws.close(); });
    ws.on('error', () => resolve({ status: 0 }));
  });
}

function upgradeStatus(url: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers });
    ws.on('unexpected-response', (_req, res) => { resolve(res.statusCode ?? 0); res.resume(); ws.terminate(); });
    ws.on('open', () => { resolve(101); ws.close(); });
    ws.on('error', () => resolve(0));
  });
}

function httpRequest(port: number, options: { method?: string; path: string; headers?: Record<string, string>; body?: string }): Promise<{ status: number; body: string; retryAfter?: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: options.method ?? 'GET', path: options.path, headers: options.headers }, (res) => {
      let body = '';
      res.on('data', (c: Buffer) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body, ...(typeof res.headers['retry-after'] === 'string' ? { retryAfter: res.headers['retry-after'] } : {}) }));
    });
    req.on('error', reject);
    req.end(options.body);
  });
}

const BROWSER = { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'websocket', 'Sec-Fetch-Dest': 'websocket' };

/** Connect with the right token from this Origin; resolves with the answer's type, or the error's message. */
function connectWithOrigin(url: string, origin: string): Promise<string> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers: { Origin: origin } });
    ws.on('message', (data) => {
      const frame = JSON.parse(String(data)) as { type: string; event?: string; ok?: boolean; payload?: { type?: string }; error?: { message?: string } };
      if (frame.event === 'connect.challenge') ws.send(JSON.stringify({ type: 'req', id: 'c', method: 'connect', params: signedConnect(null, '') }));
      if (frame.type === 'res') {
        resolve(frame.ok ? String(frame.payload?.type) : String(frame.error?.message));
        ws.close();
      }
    });
    ws.on('unexpected-response', (_req, res) => { resolve(`http ${res.statusCode}`); res.resume(); ws.terminate(); });
    ws.on('error', () => resolve('error'));
  });
}

/** What the endpoint tells the hardening of a wrong or missing token on `connect`, from loopback. */
function connectAuthFailed(harness: Harness, origin: string | null): void {
  hardening.noteConnectAuthFailure({ remoteAddress: '127.0.0.1', origin }, harness.sidecar.ctx);
}

/** Connect params with a block that does not verify, built for `nonce` (a forgery, a stale one, a replay, junk). */
function badBlocks(device: TestDevice, forger: TestDevice, replayed: Record<string, unknown>): Array<[string, (nonce: string) => Record<string, unknown>]> {
  return [
    ['replayed', () => replayed],
    ['forged', (nonce) => {
      const params = signedConnect(forger, nonce);
      return { ...params, device: { ...(params.device as object), id: device.id, publicKey: device.publicKey } };
    }],
    ['stale', (nonce) => signedConnect(device, nonce, { signedAt: Date.now() - 5 * 60_000 })],
    ['malformed', () => ({ ...signedConnect(null, ''), device: { id: 'x', signature: 42 } })],
  ];
}

describe('device blocks', () => {
  it('verifies the block a client signed for this connection', async () => {
    h = await startHarness();
    const device = makeDevice();
    const c = await rawClient();
    await c.request('connect', signedConnect(device, c.nonce!));
    const [conn] = h.sidecar.ctx.hub.ready();
    expect(conn.device).toMatchObject({ status: 'verified', device: { id: device.id } });
  });

  it('with the allow-list on, refuses a replayed connect, a forged, stale or malformed block, saying no more than that', async () => {
    const device = makeDevice();
    h = await startHarness({ env: { HERMES_SIDECAR_ALLOWED_DEVICES: device.id } });
    const first = await rawClient();
    const captured = signedConnect(device, first.nonce!);
    await first.request('connect', captured);
    for (const [, params] of badBlocks(device, makeDevice(), captured)) {
      const c = await rawClient();
      const err = await c.request('connect', params(c.nonce!)).catch((e: RpcError) => e);
      expect(err).toMatchObject({ code: 'INVALID_REQUEST', message: 'device signature invalid' });
      await c.waitForClose();
      // A reason Nerve's proxy does not retry on: without the block it would be refused again
      expect([c.closeCode, c.closeReason]).toEqual([1008, 'refused']);
    }
    expect(h.sidecar.ctx.hub.ready()).toHaveLength(1);
  });

  it('with the allow-list off, lets the same clients in on their token, with the block recorded as rejected', async () => {
    h = await startHarness();
    const device = makeDevice();
    const first = await rawClient();
    const captured = signedConnect(device, first.nonce!);
    await first.request('connect', captured);
    for (const [name, params] of badBlocks(device, makeDevice(), captured)) {
      const c = await rawClient();
      await expect(c.request('connect', params(c.nonce!))).resolves.toMatchObject({ type: 'hello-ok' });
      const conn = h.sidecar.ctx.hub.ready().at(-1)!;
      expect([name, conn.device.status]).toEqual([name, 'rejected']);
    }
    expect(h.sidecar.ctx.hub.ready()).toHaveLength(5);
  });

  it('lets only listed devices in when the allow-list is on', async () => {
    const listed = makeDevice();
    h = await startHarness({ env: { HERMES_SIDECAR_ALLOWED_DEVICES: listed.id.toUpperCase() } });
    const ok = await rawClient();
    await expect(ok.request('connect', signedConnect(listed, ok.nonce!))).resolves.toMatchObject({ type: 'hello-ok' });
    const other = await rawClient();
    await expect(other.request('connect', signedConnect(makeDevice(), other.nonce!))).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'device not allowed' });
    const plain = await rawClient();
    await expect(plain.request('connect', signedConnect(null, plain.nonce!))).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'device identity required' });
    await plain.waitForClose();
    expect(plain.closeCode).toBe(1008);
    expect(h.sidecar.ctx.hub.ready()).toHaveLength(1);
  });

  it('verifies a block over the scope list as signed, duplicates and unknown scopes included', async () => {
    const device = makeDevice();
    h = await startHarness({ env: { HERMES_SIDECAR_ALLOWED_DEVICES: device.id } });
    const c = await rawClient();
    const hello = await c.request('connect', signedConnect(device, c.nonce!, { scopes: ['operator.read', 'operator.read', 'operator.future'] })) as { auth: { scopes: string[] } };
    expect(hello.auth.scopes).toEqual(['operator.read']);
    expect(h.sidecar.ctx.hub.ready()[0].device).toMatchObject({ status: 'verified', device: { id: device.id } });
  });

  it('does not verify a block sent with a scope list it cannot keep, whatever list it signed', async () => {
    const device = makeDevice();
    h = await startHarness({ env: { HERMES_SIDECAR_ALLOWED_DEVICES: device.id } });
    const c = await rawClient();
    // Signed over the granted list, sent with a list that has an entry too long to keep
    const params = signedConnect(device, c.nonce!, { scopes: ['operator.read'] });
    await expect(c.request('connect', { ...params, scopes: ['operator.read', 'x'.repeat(300)] }))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST', message: 'device signature invalid' });
    expect(h.sidecar.ctx.hub.ready()).toHaveLength(0);
  });

  it('keeps a plain token client working when the allow-list is off', async () => {
    h = await startHarness();
    await expect(h.client()).resolves.toBeDefined();
    expect(h.sidecar.ctx.hub.ready()[0].device.status).toBe('absent');
  });

  it('refuses a role the sidecar does not serve', async () => {
    h = await startHarness();
    const c = await rawClient();
    await expect(c.request('connect', { ...signedConnect(null, ''), role: 'node' })).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'role not supported' });
  });
});

describe('limits', () => {
  it('locks a client out after authentication failures, without locking out another origin', async () => {
    h = await startHarness({ env: { HERMES_SIDECAR_AUTH_MAX_FAILURES: '3' } });
    for (let i = 0; i < 3; i++) connectAuthFailed(h, null);
    // The refused upgrade says how long the lockout has left (5 min by default)
    const refused = await upgradeRefusal(h.sidecar.url);
    expect(refused.status).toBe(429);
    expect(Number(refused.retryAfter)).toBeGreaterThan(290);
    expect(Number(refused.retryAfter)).toBeLessThanOrEqual(300);
    expect((await httpRequest(h.sidecar.port, { path: '/health' })).status).toBe(429);
    // Nerve's server sends its page's origin: another key, not locked out
    expect(await upgradeStatus(h.sidecar.url, { Origin: 'https://nerve.example' })).toBe(101);
  });

  it('counts wrong and missing tokens on connect, through the endpoint, and lets the lockout expire', async () => {
    h = await startHarness({ env: { HERMES_SIDECAR_AUTH_MAX_FAILURES: '3', HERMES_SIDECAR_AUTH_LOCKOUT_MS: '1000' } });
    for (const token of ['wrong-token-0123456789', null, 'another-wrong-token-0123']) {
      const c = await rawClient();
      await expect(c.connect(token)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      await c.waitForClose();
      expect(c.closeReason).toBe('unauthorized');
    }
    expect(await upgradeStatus(h.sidecar.url)).toBe(429);
    // A client with the right token and another Origin (Nerve's server) is not held
    await expect(connectWithOrigin(h.sidecar.url, 'https://nerve.example')).resolves.toBe('hello-ok');
    // The lockout ends
    await sleep(1_050);
    await expect(h.client()).resolves.toBeDefined();
  });

  it('counts a /tools/invoke 401 before a request on another connection is admitted', async () => {
    h = await startHarness({ env: { HERMES_SIDECAR_AUTH_MAX_FAILURES: '3' } });
    const body = JSON.stringify({ tool: 'sessions_list', args: {} });
    const one = `POST /tools/invoke HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer wrong-token-0123456789\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`;
    // Twenty connections, each with one wrong-token request, opened first and then written together
    const sockets = await Promise.all(Array.from({ length: 20 }, () => new Promise<net.Socket>((resolve, reject) => {
      const socket = net.connect(h.sidecar.port, '127.0.0.1', () => resolve(socket));
      socket.on('error', reject);
    })));
    const statuses = await Promise.all(sockets.map((socket) => new Promise<number>((resolve) => {
      let text = '';
      socket.on('data', (chunk: Buffer) => { text += chunk.toString('utf8'); });
      socket.on('close', () => resolve(Number(/^HTTP\/1\.1 (\d{3}) /.exec(text)?.[1] ?? 0)));
      socket.write(one);
    })));
    // Exactly the limit is refused for the token; every other one finds the client locked out
    expect(statuses.filter((status) => status === 401)).toHaveLength(3);
    expect(statuses.filter((status) => status === 429)).toHaveLength(17);
  });

  it('counts each pipelined /tools/invoke 401 before the next request on the connection is admitted', async () => {
    h = await startHarness({ env: { HERMES_SIDECAR_AUTH_MAX_FAILURES: '3' } });
    const body = JSON.stringify({ tool: 'sessions_list', args: {} });
    const one = `POST /tools/invoke HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer wrong-token-0123456789\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
    // Twenty requests written at once on one connection, which reads nothing for a while
    const statuses = await new Promise<number[]>((resolve, reject) => {
      let text = '';
      const done = () => resolve([...text.matchAll(/HTTP\/1\.1 (\d{3}) /g)].map((m) => Number(m[1])));
      const socket = net.connect(h.sidecar.port, '127.0.0.1', () => {
        socket.pause();
        socket.write(one.repeat(20));
        setTimeout(() => socket.resume(), 300);
      });
      socket.on('data', (chunk: Buffer) => {
        text += chunk.toString('utf8');
        if ((text.match(/HTTP\/1\.1 \d{3} /g) ?? []).length >= 20) { done(); socket.destroy(); }
      });
      socket.on('close', done);
      socket.on('error', reject);
    });
    expect(statuses).toEqual([401, 401, 401, ...Array(17).fill(429)]);
  });

  it('tells a locked-out or rate-limited HTTP client when to come back (Retry-After)', async () => {
    h = await startHarness({ env: { HERMES_SIDECAR_AUTH_MAX_FAILURES: '3', HERMES_SIDECAR_AUTH_LOCKOUT_MS: '120000' } });
    // The HTTP rate is per peer: a burst of 60, then 10 a second, so the next one is at most 100 ms
    // away (1 s, rounded up). Sent together, so the bucket cannot refill between them on a slow machine
    const health = (headers: Record<string, string> = {}) => httpRequest(h.sidecar.port, { path: '/health', headers });
    const burst = await Promise.all(Array.from({ length: 80 }, () => health()));
    const limited = burst.find((r) => r.status === 429)!;
    expect(burst.filter((r) => r.status === 200).length).toBeGreaterThanOrEqual(60);
    expect(limited).toMatchObject({ status: 429, retryAfter: '1' });
    expect(JSON.parse(limited.body)).toEqual({ ok: false, error: { type: 'rate_limited', message: 'rate limit exceeded; retry shortly' } });
    // A locked-out client is told the lockout's remaining time
    for (let i = 0; i < 3; i++) connectAuthFailed(h, 'https://locked.example');
    const locked = await health({ Origin: 'https://locked.example' });
    expect(locked.status).toBe(429);
    expect(Number(locked.retryAfter)).toBeGreaterThan(110);
    expect(Number(locked.retryAfter)).toBeLessThanOrEqual(120);
    expect(JSON.parse(locked.body).error).toMatchObject({ type: 'rate_limited', message: expect.stringMatching(/^too many failed attempts; try again in 1[12]\d s$/) });
  });

  it('gives no more guesses to a client that changes its Origin each time, and keeps a client that got in before', async () => {
    h = await startHarness({ env: { HERMES_SIDECAR_AUTH_MAX_FAILURES: '1' } });
    // Got in once (no Origin): its key is proven
    const known = await h.client();
    known.close();
    // Ten failures from ten Origins reach the peer's limit (10 x the per-client one)
    for (let i = 0; i < 10; i++) connectAuthFailed(h, `https://guess-${i}.example`);
    expect(await upgradeStatus(h.sidecar.url, { Origin: 'https://guess-new.example' })).toBe(429);
    await expect(h.client()).resolves.toBeDefined();
  });

  it('holds HTTP to the peer\'s lockout too, so a new Origin buys no more guesses at /tools/invoke', async () => {
    h = await startHarness({ env: { HERMES_SIDECAR_AUTH_MAX_FAILURES: '1' } });
    // Ten failures from ten Origins reach the peer's limit (10 x the per-client one)
    for (let i = 0; i < 10; i++) connectAuthFailed(h, `https://guess-${i}.example`);
    const fresh = await httpRequest(h.sidecar.port, {
      method: 'POST', path: '/tools/invoke',
      headers: { Origin: 'https://guess-new.example', 'Content-Type': 'application/json', Authorization: 'Bearer another-guess-0123456789' },
      body: JSON.stringify({ tool: 'sessions_list', args: {} }),
    });
    expect(fresh.status).toBe(429);
  });

  it('locks nobody out for a hundred reloads, or a hundred connects with a block that does not verify', async () => {
    h = await startHarness({ env: { HERMES_SIDECAR_AUTH_MAX_FAILURES: '3' } });
    const device = makeDevice();
    for (let i = 0; i < 100; i++) {
      // A reload: the socket goes before, or right after, its connect
      const tab = await rawClient();
      if (i % 2 === 1) tab.send({ type: 'req', id: 'c', method: 'connect', params: signedConnect(null, '') });
      tab.ws!.terminate();
      // A Nerve whose block does not verify (a clock off by minutes, a signature this sidecar does not check)
      const signed = await rawClient();
      await signed.request('connect', signedConnect(device, 'another-nonce'));
      signed.close();
      await signed.waitForClose();
    }
    expect(await upgradeStatus(h.sidecar.url)).toBe(101);
    await expect(h.client()).resolves.toBeDefined();
  });

  it('counts a wrong or missing token on /tools/invoke toward the same lockout', async () => {
    h = await startHarness({ env: { HERMES_SIDECAR_AUTH_MAX_FAILURES: '3' } });
    const invoke = (authorization?: string) => httpRequest(h.sidecar.port, {
      method: 'POST', path: '/tools/invoke',
      headers: { 'Content-Type': 'application/json', ...(authorization ? { Authorization: authorization } : {}) },
      body: JSON.stringify({ tool: 'memory_store', args: {}, sessionKey: 'main' }),
    });
    expect((await invoke('Bearer wrong-token-0123456789')).status).toBe(401);
    expect((await invoke()).status).toBe(401);
    expect((await invoke('Bearer wrong-token-0123456789')).status).toBe(401);
    // The server tells the hardening once the 401 has gone out
    await expect.poll(() => upgradeStatus(h.sidecar.url), { timeout: 2_000 }).toBe(429);
    expect((await invoke(`Bearer ${TEST_TOKEN}`)).status).toBe(429);
    // Another origin's client is not held
    expect(await upgradeStatus(h.sidecar.url, { Origin: 'https://nerve.example' })).toBe(101);
  });

  it('counts a device the allow-list refuses as an authentication failure', async () => {
    const listed = makeDevice();
    h = await startHarness({ env: { HERMES_SIDECAR_ALLOWED_DEVICES: listed.id, HERMES_SIDECAR_AUTH_MAX_FAILURES: '3' } });
    for (let i = 0; i < 3; i++) {
      const c = await rawClient();
      await expect(c.request('connect', signedConnect(makeDevice(), c.nonce!))).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'device not allowed' });
      await c.waitForClose();
    }
    expect(await upgradeStatus(h.sidecar.url)).toBe(429);
  });

  it('checks the whole Origin header against the allowed origins, not the part a log keeps', async () => {
    const allowed = `https://${'a'.repeat(240)}.example`;
    expect(allowed).toHaveLength(256);
    h = await startHarness({ env: { HERMES_SIDECAR_ALLOWED_ORIGINS: allowed } });
    expect(await upgradeStatus(h.sidecar.url, { Origin: allowed })).toBe(101);
    expect(await upgradeStatus(h.sidecar.url, { Origin: `${allowed}x` })).toBe(403);
    expect((await httpRequest(h.sidecar.port, { path: '/health', headers: { Origin: `${allowed}x` } })).status).toBe(403);
  });

  it('does not count a connected socket as an unfinished handshake while it closes', async () => {
    h = await startHarness();
    const connected = await h.client();
    for (let i = 0; i < 15; i++) await rawClient();
    // The connected one starts closing: it is no longer ready, but its socket is still open
    const [conn] = h.sidecar.ctx.hub.ready();
    conn.phase = 'closed';
    expect(h.sidecar.ctx.hub.ready()).toHaveLength(0);
    // 15 handshakes are unfinished, under the cap of 16
    expect(await upgradeStatus(h.sidecar.url)).toBe(101);
    expect(connected.closeCode).toBeNull();
  });

  it('clears a client\'s count only once hello-ok has gone out', async () => {
    // A send budget the challenge fits in and hello-ok does not
    h = await startHarness({ env: { HERMES_SIDECAR_AUTH_MAX_FAILURES: '2' }, sidecar: { policy: { maxBufferedBytes: 520 } } });
    connectAuthFailed(h, null);
    const c = await rawClient();
    await expect(c.connect(TEST_TOKEN)).rejects.toBeDefined();
    await c.waitForClose();
    expect(c.closeCode).toBe(1013);
    expect(c.hello).toBeNull();
    // The handshake never completed, so the earlier failure still counts: one more locks the client out
    connectAuthFailed(h, null);
    expect(await upgradeStatus(h.sidecar.url)).toBe(429);
  });

  it('answers a request flood with a rate-limit error and keeps the connection', async () => {
    h = await startHarness({ env: { HERMES_SIDECAR_REQUEST_BURST: '5', HERMES_SIDECAR_REQUEST_RATE: '1' } });
    const c = await h.client();
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => c.request('agents.list')));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(5);
    const refused = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected').map((r) => r.reason as RpcError);
    expect(refused.map((e) => [e.code, e.message])).toEqual(Array(3).fill(['UNAVAILABLE', 'rate limit exceeded; retry shortly']));
    // Each says when the bucket has a token again: at 1 a second, within a second
    const waits = c.frames.filter((f) => f.type === 'res' && f.ok === false).map((f) => (f.error as { retryAfterMs?: number }).retryAfterMs);
    for (const wait of waits) {
      expect(wait).toBeGreaterThan(0);
      expect(wait).toBeLessThanOrEqual(1_000);
    }
    // Retryable, as the core's in-flight refusal is
    const frames = c.frames.filter((f) => f.type === 'res' && f.ok === false);
    expect(frames.map((f) => (f.error as { retryable?: boolean }).retryable)).toEqual([true, true, true]);
    expect(c.closeCode).toBeNull();
    await expect.poll(() => c.request('agents.list').then(() => 'ok', () => 'refused'), { timeout: 3_000, interval: 300 }).toBe('ok');
  });

  it('closes a socket that sends a frame over the limit it advertised', async () => {
    h = await startHarness({ env: { HERMES_SIDECAR_MAX_FRAME_BYTES: '65536' } });
    const c = await h.client();
    expect((c.hello!.policy as { maxPayload: number }).maxPayload).toBe(65_536);
    c.send({ type: 'req', id: 'big', method: 'chat.send', params: { sessionKey: 'agent:hermes:main', message: 'x'.repeat(70_000), idempotencyKey: 'k' } });
    await c.waitForClose();
    expect(c.closeCode).toBe(1009);
  });

  it('sets the endpoint\'s connection cap, which closes a connection past it with 1013', async () => {
    h = await startHarness({ env: { HERMES_SIDECAR_MAX_CONNECTIONS: '1' } });
    await h.client();
    const second = new GatewayClient(h.sidecar.url);
    h.clients.push(second);
    await second.open();
    await second.waitForClose();
    expect(second.closeCode).toBe(1013);
  });
});

describe('origins and peers', () => {
  it('refuses a browser page of another origin, on the socket and over HTTP', async () => {
    h = await startHarness();
    expect(await upgradeStatus(h.sidecar.url, { Origin: 'https://evil.example', ...BROWSER })).toBe(403);
    expect((await httpRequest(h.sidecar.port, { path: '/health', headers: { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'cors' } })).status).toBe(403);
    // A CORS preflight for /tools/invoke never gets an answer that lets the page go on
    expect((await httpRequest(h.sidecar.port, { method: 'OPTIONS', path: '/tools/invoke', headers: { Origin: 'https://evil.example', ...BROWSER, 'Access-Control-Request-Method': 'POST' } })).status).toBe(403);
  });

  it('refuses a page that renamed itself to this port (DNS rebinding)', async () => {
    h = await startHarness();
    const host = `rebind.example:${h.sidecar.port}`;
    expect(await upgradeStatus(h.sidecar.url, { Host: host, Origin: `http://${host}` })).toBe(403);
    expect((await httpRequest(h.sidecar.port, { path: '/health', headers: { Host: host, 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty' } })).status).toBe(403);
  });

  it('lets in a page on this machine\'s loopback, and Nerve\'s server forwarding its page\'s origin', async () => {
    h = await startHarness();
    expect(await upgradeStatus(h.sidecar.url, { Origin: 'http://localhost:3080', ...BROWSER })).toBe(101);
    expect(await upgradeStatus(h.sidecar.url, { Origin: 'https://nerve.example' })).toBe(101);
    expect((await httpRequest(h.sidecar.port, { path: '/health', headers: { 'Sec-Fetch-Mode': 'cors', 'User-Agent': 'node' } })).status).toBe(200);
  });

  it('holds every origin to the list once HERMES_SIDECAR_ALLOWED_ORIGINS is set', async () => {
    h = await startHarness({ env: { HERMES_SIDECAR_ALLOWED_ORIGINS: 'https://nerve.example' } });
    expect(await upgradeStatus(h.sidecar.url, { Origin: 'https://nerve.example' })).toBe(101);
    expect(await upgradeStatus(h.sidecar.url, { Origin: 'https://Nerve.Example', ...BROWSER })).toBe(101);
    expect(await upgradeStatus(h.sidecar.url, { Origin: 'https://other.example' })).toBe(403);
    expect(await upgradeStatus(h.sidecar.url, { Origin: 'http://127.0.0.1:3080' })).toBe(101);
    expect(await upgradeStatus(h.sidecar.url)).toBe(101);
  });

  it('does not take a reverse proxy on loopback for a loopback client', async () => {
    h = await startHarness();
    expect(await upgradeStatus(h.sidecar.url, { 'X-Forwarded-For': '203.0.113.9' })).toBe(403);
    expect((await httpRequest(h.sidecar.port, { path: '/health', headers: { Forwarded: 'for=203.0.113.9' } })).status).toBe(403);
    await h.close();
    h = await startHarness({ env: { HERMES_SIDECAR_ALLOWED_PEERS: '127.0.0.1' } });
    expect(await upgradeStatus(h.sidecar.url, { 'X-Forwarded-For': '203.0.113.9' })).toBe(101);
  });
});

describe('secrets', () => {
  const fixture = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/security-auth-sessions-wrongkey.json'), 'utf8')) as {
    response: { status: number; body: unknown };
  };

  it('lets neither the Hermes key nor the token out when Hermes refuses the key', async () => {
    const lines: string[] = [];
    const wrongKey = 'wrong-hermes-key-0000000000000000';
    h = await startHarness({
      env: { HERMES_API_KEY: wrongKey },
      log: createLogger({ level: 'debug', secrets: [wrongKey, TEST_TOKEN], sink: (line) => lines.push(line) }),
    });
    // What the sidecar sent shows Hermes answered as the capture did
    const answer = await fetch(`${h.fake.url}/api/sessions`, { headers: { Authorization: `Bearer ${wrongKey}` } });
    expect({ status: answer.status, body: await answer.json() }).toEqual({ status: fixture.response.status, body: fixture.response.body });
    const c = await h.client();
    const before = h.fake.requests.length;
    const err = await c.request('sessions.list', {}).catch((e: RpcError) => e) as RpcError;
    // The sidecar asked Hermes, Hermes refused the key, and that came back mapped
    expect(h.fake.requests.slice(before)).toEqual(expect.arrayContaining([expect.objectContaining({ method: 'GET', path: '/api/sessions', authorized: false })]));
    expect(err).toBeInstanceOf(RpcError);
    expect(err.code).toBe('INVALID_REQUEST');
    const seen = [err.message, ...lines, JSON.stringify(c.frames)].join('\n');
    for (const secret of [wrongKey, FAKE_API_KEY, TEST_TOKEN]) expect(seen).not.toContain(secret);
    const bad = await rawClient();
    await bad.connect('a-token-someone-guessed-0123').catch(() => {});
    await bad.waitForClose();
    expect(lines.join('\n')).not.toContain('a-token-someone-guessed-0123');
  });
});
