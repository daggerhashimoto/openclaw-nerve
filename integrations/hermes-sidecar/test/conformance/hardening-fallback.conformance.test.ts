// @vitest-environment jsdom
// @vitest-environment-options {"url": "http://127.0.0.1:3995/"}
/**
 * Security conformance: a Nerve whose device block does not verify, against the sidecar, with Nerve's
 * own code on both of its connections: its `/ws` proxy (server/lib/ws-proxy.ts) with the browser's
 * `useWebSocket` hook, and its RPC client (server/lib/gateway-rpc.ts).
 *
 * Nerve's identity here claims a device id that is not its key's, so every block it signs fails
 * verification, as one would after a clock went off by minutes or with a signature format the
 * sidecar does not check. What each side does then:
 *
 * - Allow-list off: the token is the credential. The sidecar records the block as rejected and lets
 *   Nerve in on its token, on the first socket: no refusal, so nothing for Nerve to retry.
 * - Nerve's proxy retries without its block on a 1008 whose reason it knows (`device signature
 *   invalid`, ...). The second test drives that retry logic with a stand-in refusal that names such
 *   a reason, through a client that keeps its socket open, and sees the proxy reconnect on the token
 *   alone. (The browser's hook closes its socket on the refusal's error reply, which the proxy
 *   passes on before it retries, and Nerve's RPC client has no such retry; that is why the sidecar
 *   does not refuse a block while the allow-list is off.)
 * - Allow-list on: the block is refused with a reason the proxy does not retry on, so it does not.
 * - A wrong token: refused as `unauthorized`, which the proxy does not retry either.
 *
 * Only Nerve's config module is mocked. As in the other conformance tests, the global WebSocket is
 * the `ws` client.
 */
import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react/pure';
import WsClient from 'ws';

vi.mock('../../../../server/lib/config.js', () => ({
  config: {
    auth: false,
    host: '127.0.0.1',
    port: 3995,
    sslPort: 3994,
    sessionSecret: 'fallback-conformance-secret',
    gatewayToken: '',
    gatewayUrl: 'http://127.0.0.1:1',
  },
  WS_ALLOWED_HOSTS: new Set(['localhost', '127.0.0.1', '::1']),
  SESSION_COOKIE_NAME: 'nerve_session_3995',
}));

import { config as nerveConfig } from '../../../../server/lib/config.js';
import { closeGatewayRpc, gatewayRpcCall } from '../../../../server/lib/gateway-rpc.js';
import { closeAllWebSockets, setupWebSocketProxy } from '../../../../server/lib/ws-proxy.js';
import { useWebSocket } from '@/hooks/useWebSocket';
import { silentLogger } from '../../src/log.js';
import { ErrorCodes } from '../../src/protocol/frames.js';
import { hardening, type Hardening } from '../../src/protocol/hardening.js';
import { startSidecar, type RunningSidecar } from '../../src/server.js';
import { startFakeHermes, type FakeHermes } from '../fake-hermes/index.js';
import { FAST_TIMING, makeTempDir, removeDir, TEST_TOKEN, testConfig } from '../helpers/harness.js';

const PAGE_ORIGIN = 'http://127.0.0.1:3995';
/** The device id Nerve's broken identity claims. */
const CLAIMED_ID = 'f'.repeat(64);

let fake: FakeHermes;
let sidecar: RunningSidecar | null = null;
let proxy: http.Server;
let proxyPort = 0;
let stateDir = '';
const created: string[] = [];
/** Connects that reached the hardening, in order: whether each carried a device block. */
const connects: Array<{ device: boolean }> = [];
/** WebSocket upgrades the sidecar took. */
let upgrades = 0;

class NodeWebSocket extends WsClient {
  constructor(url: string) {
    const target = new URL(url);
    target.host = `127.0.0.1:${proxyPort}`;
    super(target.toString(), { origin: PAGE_ORIGIN });
  }
}

const hook = renderHook(() => useWebSocket());
const mutable = nerveConfig as { gatewayUrl: string; gatewayToken: string };

/** A sidecar with these settings and hooks, Nerve's config pointed at it; the admitConnect hook records each connect. */
async function start(env: Record<string, string> = {}, admitConnect?: Hardening['admitConnect']): Promise<RunningSidecar> {
  await sidecar?.close();
  const running = await startSidecar({
    config: testConfig(fake, stateDir),
    log: silentLogger,
    timing: FAST_TIMING,
    env,
    hardening: {
      admitSocket: (req, ctx) => {
        upgrades += 1;
        return hardening.admitSocket(req, ctx);
      },
      admitConnect: (conn, request, ctx) => {
        connects.push({ device: request.device.status !== 'absent' });
        return (admitConnect ?? hardening.admitConnect)(conn, request, ctx);
      },
    },
  });
  sidecar = running;
  mutable.gatewayUrl = `http://127.0.0.1:${running.port}`;
  mutable.gatewayToken = TEST_TOKEN;
  connects.length = 0;
  upgrades = 0;
  return running;
}

interface ProxyOutcome {
  /** The answers to the client's one connect request, in order. */
  answers: Array<{ ok: boolean; message?: string }>;
  closed: boolean;
}

/**
 * A client of Nerve's proxy that sends one connect (no token: the proxy adds it, and a device
 * block) and, unlike the browser's hook, keeps its socket open after an error reply. Settles on
 * hello-ok or when the proxy closes it.
 */
function viaProxy(target: RunningSidecar): Promise<ProxyOutcome> {
  return new Promise((resolve) => {
    const url = `ws://127.0.0.1:${proxyPort}/ws?target=${encodeURIComponent(`ws://127.0.0.1:${target.port}`)}`;
    const ws = new WsClient(url, { origin: PAGE_ORIGIN });
    const outcome: ProxyOutcome = { answers: [], closed: false };
    let sent = false;
    ws.on('message', (data) => {
      const frame = JSON.parse(String(data)) as { type: string; event?: string; id?: string; ok?: boolean; error?: { message?: string } };
      if (frame.event === 'connect.challenge' && !sent) {
        sent = true;
        ws.send(JSON.stringify({
          type: 'req', id: 'c', method: 'connect',
          params: {
            minProtocol: 4, maxProtocol: 4,
            client: { id: 'openclaw-control-ui', version: '0.1.0', platform: 'web', mode: 'webchat', instanceId: 'fallback' },
            role: 'operator', scopes: ['operator.admin', 'operator.read', 'operator.write'], caps: ['tool-events'],
          },
        }));
      }
      if (frame.type === 'res' && frame.id === 'c') {
        outcome.answers.push({ ok: Boolean(frame.ok), ...(frame.error?.message ? { message: frame.error.message } : {}) });
        if (frame.ok) ws.close();
      }
    });
    ws.on('close', () => { outcome.closed = true; resolve(outcome); });
    ws.on('error', () => {});
  });
}

beforeAll(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'debug').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = NodeWebSocket;
  const dataDir = await makeTempDir('fallback-nerve-data');
  stateDir = await makeTempDir('fallback-state');
  created.push(dataDir, stateDir);
  process.env.NERVE_DATA_DIR = dataDir;
  // Nerve's identity file, with an id that is not its key's: every block it signs fails verification
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  fs.writeFileSync(path.join(dataDir, 'device-identity.json'), JSON.stringify({
    deviceId: CLAIMED_ID,
    publicKeyB64url: Buffer.from(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)).toString('base64url'),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  }), { mode: 0o600 });

  fake = await startFakeHermes();
  proxy = http.createServer();
  setupWebSocketProxy(proxy);
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  proxyPort = (proxy.address() as AddressInfo).port;
});

afterEach(() => {
  act(() => hook.result.current.disconnect());
  closeGatewayRpc();
});

afterAll(async () => {
  hook.unmount();
  closeGatewayRpc({ permanent: true });
  closeAllWebSockets();
  await new Promise<void>((resolve) => proxy.close(() => resolve()));
  await sidecar?.close();
  await fake.close();
  for (const dir of created) await removeDir(dir);
  delete process.env.NERVE_DATA_DIR;
  vi.restoreAllMocks();
});

describe('a Nerve whose device block does not verify', () => {
  it('gets in on its token, browser and server connections alike, on the first socket (allow-list off)', async () => {
    const running = await start();
    await act(async () => { await hook.result.current.connect(`ws://127.0.0.1:${running.port}`, ''); });
    expect(hook.result.current.connectError).toBe('');
    expect(hook.result.current.connectionState).toBe('connected');
    await expect(gatewayRpcCall('agents.list', {})).resolves.toMatchObject({ defaultId: 'hermes' });
    const ready = running.ctx.hub.ready();
    expect(ready).toHaveLength(2);
    for (const conn of ready) expect(conn.device).toMatchObject({ status: 'rejected', reason: 'id-mismatch', device: { id: CLAIMED_ID } });
    // One connect each, both with the block: nothing was refused, so nothing was retried
    expect(connects).toEqual([{ device: true }, { device: true }]);
    expect(upgrades).toBe(2);
  });

  it('is retried by Nerve\'s proxy without its block when a refusal names a reason the proxy knows', async () => {
    // A stand-in that refuses a block with such a reason, as an OpenClaw gateway does
    const running = await start({}, (conn, request, ctx) => (request.device.status !== 'absent'
      ? { code: ErrorCodes.INVALID_REQUEST, message: 'device signature invalid', closeReason: 'device signature invalid' } as ReturnType<Hardening['admitConnect']>
      : hardening.admitConnect(conn, request, ctx)));
    const outcome = await viaProxy(running);
    expect(outcome.answers).toEqual([{ ok: false, message: 'device signature invalid' }, { ok: true }]);
    expect(connects).toEqual([{ device: true }, { device: false }]);
    expect(upgrades).toBe(2);
  });

  it('is refused with the allow-list on, with a reason the proxy does not retry on', async () => {
    const running = await start({ HERMES_SIDECAR_ALLOWED_DEVICES: CLAIMED_ID });
    const outcome = await viaProxy(running);
    expect(outcome).toEqual({ answers: [{ ok: false, message: 'device signature invalid' }], closed: true });
    expect(connects).toEqual([{ device: true }]);
    expect(upgrades).toBe(1);
    await act(async () => { await hook.result.current.connect(`ws://127.0.0.1:${running.port}`, '').catch(() => {}); });
    expect(hook.result.current.connectionState).not.toBe('connected');
    expect(running.ctx.hub.ready()).toHaveLength(0);
  });
});

describe('a wrong token', () => {
  it('is refused, and Nerve\'s proxy does not retry it', async () => {
    const running = await start();
    mutable.gatewayToken = 'wrong-token-0123456789abcdef';
    const outcome = await viaProxy(running);
    expect(outcome).toEqual({ answers: [{ ok: false, message: 'unauthorized: gateway token missing or invalid' }], closed: true });
    // The token is checked before admitConnect, and the proxy opened no second socket
    expect(connects).toEqual([]);
    expect(upgrades).toBe(1);
  });
});
