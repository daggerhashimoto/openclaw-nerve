/**
 * HS-10 against a running sidecar: device signatures, the device allow-list, failed-connect lockout,
 * request floods, oversized frames, origins and peers, and what a Hermes auth failure lets out.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createLogger } from '../../src/log.js';
import { hardening } from '../../src/protocol/hardening.js';
import { FAKE_API_KEY } from '../fake-hermes/index.js';
import { GatewayClient, RpcError, startHarness, TEST_TOKEN, type Harness } from '../helpers/harness.js';
import { makeDevice, signDevice, type TestDevice } from '../unit/hardening-signer.js';

const SCOPES = ['operator.admin', 'operator.read', 'operator.write', 'operator.approvals', 'operator.pairing'];
const CLIENT = { id: 'openclaw-control-ui', version: '0.1.0', platform: 'web', mode: 'webchat', instanceId: 'hs10' };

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
function upgradeStatus(url: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers });
    ws.on('unexpected-response', (_req, res) => { resolve(res.statusCode ?? 0); res.resume(); ws.terminate(); });
    ws.on('open', () => { resolve(101); ws.close(); });
    ws.on('error', () => resolve(0));
  });
}

function httpRequest(port: number, options: { method?: string; path: string; headers?: Record<string, string>; body?: string }): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: options.method ?? 'GET', path: options.path, headers: options.headers }, (res) => {
      let body = '';
      res.on('data', (c: Buffer) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end(options.body);
  });
}

const BROWSER = { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'websocket', 'Sec-Fetch-Dest': 'websocket' };

/** What the endpoint and /tools/invoke tell the hardening of a wrong or missing token, from loopback. */
function authFailed(harness: Harness, origin: string | null): void {
  hardening.authFailed!({ remoteAddress: '127.0.0.1', origin }, harness.sidecar.ctx);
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

  it('refuses a replayed connect: a frame signed for one connection, sent on another', async () => {
    h = await startHarness();
    const device = makeDevice();
    const first = await rawClient();
    const captured = signedConnect(device, first.nonce!);
    await first.request('connect', captured);
    const second = await rawClient();
    expect(second.nonce).not.toBe(first.nonce);
    const err = await second.request('connect', captured).catch((e: RpcError) => e);
    expect(err).toMatchObject({ code: 'INVALID_REQUEST', message: 'device signature invalid' });
    await second.waitForClose();
    expect(second.closeCode).toBe(1008);
    expect(h.sidecar.ctx.hub.ready()).toHaveLength(1);
  });

  it('refuses a forged signature, a stale one, and a malformed block, saying no more than that', async () => {
    h = await startHarness();
    const device = makeDevice();
    const forger = makeDevice();
    const cases: Array<(nonce: string) => Record<string, unknown>> = [
      (nonce) => {
        const params = signedConnect(forger, nonce);
        return { ...params, device: { ...(params.device as object), id: device.id, publicKey: device.publicKey } };
      },
      (nonce) => signedConnect(device, nonce, { signedAt: Date.now() - 5 * 60_000 }),
      () => ({ ...signedConnect(null, ''), device: { id: 'x', signature: 42 } }),
    ];
    for (const params of cases) {
      const c = await rawClient();
      const err = await c.request('connect', params(c.nonce!)).catch((e: RpcError) => e);
      expect(err).toMatchObject({ code: 'INVALID_REQUEST', message: 'device signature invalid' });
      await c.waitForClose();
    }
    expect(h.sidecar.ctx.hub.ready()).toHaveLength(0);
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
    for (let i = 0; i < 3; i++) authFailed(h, null);
    expect(await upgradeStatus(h.sidecar.url)).toBe(429);
    expect((await httpRequest(h.sidecar.port, { path: '/health' })).status).toBe(429);
    // Nerve's server sends its page's origin: another key, not locked out
    expect(await upgradeStatus(h.sidecar.url, { Origin: 'https://nerve.example' })).toBe(101);
  });

  it('gives no more guesses to a client that changes its Origin each time, and keeps a client that got in before', async () => {
    h = await startHarness({ env: { HERMES_SIDECAR_AUTH_MAX_FAILURES: '1' } });
    // Got in once (no Origin): its key is proven
    const known = await h.client();
    known.close();
    // Ten failures from ten Origins reach the peer's limit (10 x the per-client one)
    for (let i = 0; i < 10; i++) authFailed(h, `https://guess-${i}.example`);
    expect(await upgradeStatus(h.sidecar.url, { Origin: 'https://guess-new.example' })).toBe(429);
    await expect(h.client()).resolves.toBeDefined();
  });

  it('locks nobody out for a hundred reloads, or a hundred device refusals each followed by a token-only connect', async () => {
    h = await startHarness({ env: { HERMES_SIDECAR_AUTH_MAX_FAILURES: '3' } });
    const device = makeDevice();
    for (let i = 0; i < 100; i++) {
      // A reload: the socket goes before, or right after, its connect
      const tab = await rawClient();
      if (i % 2 === 1) tab.send({ type: 'req', id: 'c', method: 'connect', params: signedConnect(null, '') });
      tab.ws!.terminate();
      // Nerve's proxy with a block the sidecar refuses (here: signed for another nonce), then again on the token alone
      const signed = await rawClient();
      await expect(signed.request('connect', signedConnect(device, 'another-nonce'))).rejects.toMatchObject({ message: 'device signature invalid' });
      await signed.waitForClose();
      const plain = await rawClient();
      await plain.request('connect', signedConnect(null, ''));
      plain.close();
      await plain.waitForClose();
    }
    expect(await upgradeStatus(h.sidecar.url)).toBe(101);
    await expect(h.client()).resolves.toBeDefined();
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

  it('answers a request flood with a rate-limit error and keeps the connection', async () => {
    h = await startHarness({ env: { HERMES_SIDECAR_REQUEST_BURST: '5', HERMES_SIDECAR_REQUEST_RATE: '1' } });
    const c = await h.client();
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => c.request('agents.list')));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(5);
    const refused = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected').map((r) => r.reason as RpcError);
    expect(refused.map((e) => [e.code, e.message])).toEqual(Array(3).fill(['UNAVAILABLE', 'rate limit exceeded; retry shortly']));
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

  it('refuses a connection over the cap before the upgrade', async () => {
    h = await startHarness({ env: { HERMES_SIDECAR_MAX_CONNECTIONS: '1' } });
    await h.client();
    expect(await upgradeStatus(h.sidecar.url)).toBe(503);
  });

  it('refuses a /tools/invoke body declared over the limit before reading it', async () => {
    h = await startHarness();
    const res = await httpRequest(h.sidecar.port, {
      method: 'POST', path: '/tools/invoke',
      headers: { Authorization: `Bearer ${TEST_TOKEN}`, 'Content-Type': 'application/json', 'Content-Length': String(300 * 1024) },
      body: '',
    });
    expect(res).toEqual({ status: 413, body: JSON.stringify({ ok: false, error: { type: 'INVALID_REQUEST', message: 'request body too large' } }) });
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
  const fixture = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/hs-10-auth-sessions-wrongkey.json'), 'utf8')) as {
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
    const err = await c.request('sessions.list', {}).catch((e: RpcError) => e) as RpcError;
    expect(err).toBeInstanceOf(RpcError);
    const seen = [err.message, ...lines, JSON.stringify(c.frames)].join('\n');
    for (const secret of [wrongKey, FAKE_API_KEY, TEST_TOKEN]) expect(seen).not.toContain(secret);
    const bad = await rawClient();
    await bad.connect('a-token-someone-guessed-0123').catch(() => {});
    await bad.waitForClose();
    expect(lines.join('\n')).not.toContain('a-token-someone-guessed-0123');
  });
});
