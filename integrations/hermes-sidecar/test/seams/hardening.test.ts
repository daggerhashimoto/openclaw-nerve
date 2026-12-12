/**
 * The hardening and probes seams (src/protocol/hardening.ts, src/probes.ts): every door asks its
 * hook, and the limits and health checks come from them. Tests replace the hooks through
 * `startSidecar({ hardening, probes })`; the defaults are the real hardening and probes.
 */
import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { ErrorCodes } from '../../src/protocol/frames.js';
import { GatewayClient, sleep, startHarness, TEST_TOKEN, type Harness } from '../helpers/harness.js';

let h: Harness;
afterEach(async () => {
  await h?.close();
});

function get(port: number, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path }, (res) => {
      let body = '';
      res.on('data', (c: Buffer) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    }).on('error', reject);
  });
}

describe('hardening hooks', () => {
  it('refuses a socket before the upgrade', async () => {
    h = await startHarness({ sidecar: { hardening: { admitSocket: (req) => (req.headers.origin === 'https://evil.example' ? { code: ErrorCodes.FORBIDDEN, message: 'origin not allowed' } : null) } } });
    const refused = await new Promise<number>((resolve) => {
      const ws = new WebSocket(h.sidecar.url, { origin: 'https://evil.example' });
      ws.on('unexpected-response', (_req, res) => { resolve(res.statusCode ?? 0); ws.terminate(); });
      ws.on('open', () => { resolve(101); ws.close(); });
      ws.on('error', () => {});
    });
    expect(refused).toBe(403);
    await expect(h.client()).resolves.toBeDefined();
  });

  it('refuses a connect after the token matched, and closes the socket', async () => {
    const seen: Array<{ device: string; client: string }> = [];
    h = await startHarness({
      sidecar: {
        hardening: {
          admitConnect: (conn, request) => {
            seen.push({ device: conn.device.status, client: request.clientId });
            return request.clientId === 'openclaw-control-ui' ? null : { code: ErrorCodes.FORBIDDEN, message: 'client not allowed' };
          },
        },
      },
    });
    await h.client();
    const other = new GatewayClient(h.sidecar.url);
    h.clients.push(other);
    await other.open();
    await other.waitFor(() => other.nonce !== null);
    await expect(other.request('connect', { minProtocol: 4, maxProtocol: 4, client: { id: 'cli', version: '1', platform: 'node', mode: 'cli' }, auth: { token: TEST_TOKEN } }))
      .rejects.toMatchObject({ code: 'FORBIDDEN', message: 'client not allowed' });
    await other.waitForClose();
    expect(other.closeCode).toBe(1008);
    expect(seen).toEqual([{ device: 'absent', client: 'openclaw-control-ui' }, { device: 'absent', client: 'cli' }]);
  });

  it('refuses a request and keeps the connection', async () => {
    let calls = 0;
    h = await startHarness({ sidecar: { hardening: { admitRequest: () => (++calls === 2 ? { code: ErrorCodes.UNAVAILABLE, message: 'slow down' } : null) } } });
    const c = await h.client();
    await expect(c.request('agents.list')).resolves.toBeDefined();
    await expect(c.request('agents.list')).rejects.toMatchObject({ code: 'UNAVAILABLE', message: 'slow down' });
    await expect(c.request('agents.list')).resolves.toBeDefined();
  });

  it('passes a refusal\'s retryable on to the client', async () => {
    // Built outside the hook, so a hardening whose Refusal has no `retryable` field yet still type-checks
    const slowDown = { code: ErrorCodes.UNAVAILABLE, message: 'slow down', retryable: true };
    let calls = 0;
    h = await startHarness({ sidecar: { hardening: { admitRequest: () => (++calls === 2 ? slowDown : null) } } });
    const c = await h.client();
    await c.request('agents.list');
    c.send({ type: 'req', id: 'limited', method: 'agents.list', params: {} });
    await c.waitFor(() => c.frames.some((f) => f.id === 'limited'));
    expect(c.frames.find((f) => f.id === 'limited')).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE', message: 'slow down', retryable: true } });
  });

  it('refuses an HTTP request, and sets limits', async () => {
    h = await startHarness({
      sidecar: {
        hardening: {
          admitHttp: (req) => (req.url?.startsWith('/health') ? { code: ErrorCodes.FORBIDDEN, message: 'not from here', httpStatus: 403 } : null),
          limits: () => ({ policy: { tickIntervalMs: 12_345 }, maxConnections: 1 }),
        },
      },
    });
    expect(await get(h.sidecar.port, '/health')).toEqual({ status: 403, body: JSON.stringify({ ok: false, error: { type: 'FORBIDDEN', message: 'not from here' } }) });
    const c = await h.client();
    expect((c.hello!.policy as { tickIntervalMs: number }).tickIntervalMs).toBe(12_345);
    const second = new GatewayClient(h.sidecar.url);
    h.clients.push(second);
    await second.open();
    await second.waitForClose();
    expect(second.closeCode).toBe(1013);
  });
});

describe('what a refused connect tells the client', () => {
  async function refusedWith(closeReason: string | undefined): Promise<{ code: number | null; reason: string | null }> {
    h = await startHarness({
      sidecar: {
        hardening: {
          admitConnect: () => ({ code: ErrorCodes.FORBIDDEN, message: 'device refused', ...(closeReason !== undefined ? { closeReason: closeReason as never } : {}) }),
        },
      },
    });
    const c = new GatewayClient(h.sidecar.url);
    h.clients.push(c);
    await c.open();
    await c.waitFor(() => c.nonce !== null);
    await expect(c.request('connect', { minProtocol: 4, maxProtocol: 4, client: { id: 'cli', version: '1', platform: 'node', mode: 'cli' }, auth: { token: TEST_TOKEN } }))
      .rejects.toMatchObject({ code: 'FORBIDDEN', message: 'device refused' });
    await c.waitForClose();
    return { code: c.closeCode, reason: c.closeReason };
  }

  it('is the close reason the refusal names, when Nerve\'s proxy knows it (it then connects without its device block)', async () => {
    expect(await refusedWith('device signature invalid')).toEqual({ code: 1008, reason: 'device signature invalid' });
  });

  it('is `refused` for any other reason, and with none', async () => {
    expect(await refusedWith('anything the hook made up')).toEqual({ code: 1008, reason: 'refused' });
    await h.close();
    expect(await refusedWith(undefined)).toEqual({ code: 1008, reason: 'refused' });
  });

  it('stays `unauthorized` for a wrong token', async () => {
    h = await startHarness({ sidecar: { hardening: { admitConnect: () => ({ code: ErrorCodes.FORBIDDEN, message: 'x', closeReason: 'pairing required' }) } } });
    await expect(h.client({ token: 'wrong-token-0123456789' })).rejects.toBeDefined();
    const c = h.clients.at(-1)!;
    await c.waitForClose();
    expect({ code: c.closeCode, reason: c.closeReason }).toEqual({ code: 1008, reason: 'unauthorized' });
  });
});

describe('a connect refused for its token', () => {
  it('is told to the hardening, once per refusal, with the peer and the origin', async () => {
    const told: Array<{ remoteAddress: string | null; origin: string | null }> = [];
    h = await startHarness({ sidecar: { hardening: { noteConnectAuthFailure: (info) => { told.push(info); } } } });
    await expect(h.client({ token: 'wrong-token-0123456789' })).rejects.toBeDefined();
    await expect(h.client({ token: null })).rejects.toBeDefined();
    await h.client();
    expect(told).toEqual([
      { remoteAddress: expect.stringMatching(/127\.0\.0\.1/), origin: null },
      { remoteAddress: expect.stringMatching(/127\.0\.0\.1/), origin: null },
    ]);
  });

  it('is refused as before when the hook throws', async () => {
    h = await startHarness({ sidecar: { hardening: { noteConnectAuthFailure: () => { throw new Error('counting failed'); } } } });
    await expect(h.client({ token: 'wrong-token-0123456789' })).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(h.client()).resolves.toBeDefined();
  });
});

describe('a POST /tools/invoke the tools facade refuses with 401', () => {
  it('is told to the hardening, with the request', async () => {
    const told: Array<{ peer: string | undefined; path: string | undefined }> = [];
    h = await startHarness({ sidecar: { hardening: { noteHttpAuthFailure: (req) => { told.push({ peer: req.socket.remoteAddress, path: req.url }); } } } });
    const body = JSON.stringify({ tool: 'memory_recall', args: {}, sessionKey: 'main' });
    const post = (headers: Record<string, string>) => fetch(`http://127.0.0.1:${h.sidecar.port}/tools/invoke`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body });
    expect((await post({ Authorization: 'Bearer wrong-token-0123456789' })).status).toBe(401);
    expect((await post({})).status).toBe(401);
    expect((await post({ Authorization: `Bearer ${TEST_TOKEN}` })).status).toBe(404);
    await sleep(20);
    expect(told).toEqual([{ peer: expect.stringMatching(/127\.0\.0\.1/), path: '/tools/invoke' }, { peer: expect.stringMatching(/127\.0\.0\.1/), path: '/tools/invoke' }]);
  });
});

describe('a frame before connect', () => {
  it('is at most 64 KiB: a larger one closes the socket before the token is checked', async () => {
    h = await startHarness();
    const c = new GatewayClient(h.sidecar.url);
    h.clients.push(c);
    await c.open();
    await c.waitFor(() => c.nonce !== null);
    c.send({ type: 'req', id: 'big', method: 'connect', params: { pad: 'x'.repeat(65 * 1024) } });
    await c.waitForClose();
    expect({ code: c.closeCode, reason: c.closeReason }).toEqual({ code: 1009, reason: 'frame too large before connect' });
    // A connect of normal size, and frames after it, are unaffected
    const ok = await h.client();
    await expect(ok.request('chat.message.get', { sessionKey: 'agent:hermes:main', messageId: 'z'.repeat(100 * 1024) })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(ok.closeCode).toBeNull();
  });
});

describe('an HTTP refusal', () => {
  it('answers 413 and 429 with the types an OpenClaw gateway uses, and 429 with Retry-After', async () => {
    // Built outside the hook, so a hardening whose Refusal has no `retryAfterMs` yet still type-checks
    const limited = { code: ErrorCodes.UNAVAILABLE, message: 'slow down', httpStatus: 429, retryAfterMs: 2_500 };
    const tooBig = { code: ErrorCodes.INVALID_REQUEST, message: 'body too large', httpStatus: 413 };
    const plain429 = { code: ErrorCodes.UNAVAILABLE, message: 'slow down', httpStatus: 429 };
    let calls = 0;
    h = await startHarness({ sidecar: { hardening: { admitHttp: () => [limited, plain429, tooBig][calls++] ?? null } } });
    const url = `http://127.0.0.1:${h.sidecar.port}/health`;
    const first = await fetch(url);
    expect(first.status).toBe(429);
    expect(first.headers.get('retry-after')).toBe('3');
    expect(await first.json()).toEqual({ ok: false, error: { type: 'rate_limited', message: 'slow down' } });
    const second = await fetch(url);
    expect(second.headers.get('retry-after')).toBe('1');
    const third = await fetch(url);
    expect(third.status).toBe(413);
    expect(await third.json()).toEqual({ ok: false, error: { type: 'invalid_request_error', message: 'body too large' } });
  });
});

describe('a wait a refusal names', () => {
  it('goes with a 429 to a WebSocket upgrade as Retry-After', async () => {
    const limited = { code: ErrorCodes.UNAVAILABLE, message: 'slow down', httpStatus: 429, retryAfterMs: 2_500 };
    h = await startHarness({ sidecar: { hardening: { admitSocket: () => limited } } });
    const answer = await new Promise<{ status: number; retryAfter: string | undefined }>((resolve) => {
      const ws = new WebSocket(h.sidecar.url);
      ws.on('unexpected-response', (_req, res) => { resolve({ status: res.statusCode ?? 0, retryAfter: res.headers['retry-after'] as string | undefined }); ws.terminate(); });
      ws.on('open', () => { resolve({ status: 101, retryAfter: undefined }); ws.close(); });
      ws.on('error', () => {});
    });
    expect(answer).toEqual({ status: 429, retryAfter: '3' });
  });

  it('goes with an admitRequest refusal as retryAfterMs', async () => {
    const limited = { code: ErrorCodes.UNAVAILABLE, message: 'slow down', retryable: true, retryAfterMs: 1_500 };
    let calls = 0;
    h = await startHarness({ sidecar: { hardening: { admitRequest: () => (++calls === 2 ? limited : null) } } });
    const c = await h.client();
    await c.request('agents.list');
    c.send({ type: 'req', id: 'waited', method: 'agents.list', params: {} });
    await c.waitFor(() => c.frames.some((f) => f.id === 'waited'));
    expect(c.frames.find((f) => f.id === 'waited')).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE', message: 'slow down', retryable: true, retryAfterMs: 1_500 } });
  });
});

describe('probes', () => {
  it('run their startup check once, and add their fields to /health', async () => {
    let started = 0;
    h = await startHarness({
      sidecar: {
        probes: {
          startup: (ctx) => { started += 1; ctx.log.info('probed'); },
          health: (ctx) => ({ testedVersion: ctx.hermesVersion() === '1.0.0' }),
        },
      },
    });
    await sleep(100);
    expect(started).toBe(1);
    const health = await get(h.sidecar.port, '/health');
    expect(JSON.parse(health.body)).toEqual({ ok: true, status: 'live', hermes: 'ok', hermesVersion: '1.0.0', checks: { testedVersion: true } });
  });
});
