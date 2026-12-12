// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://nerve.example/"}
/**
 * Security conformance: a stock Nerve, co-hosted with the sidecar on loopback, still connects with
 * every hardening rule on, the device allow-list included.
 *
 * Both of the connections Nerve's server makes are driven with Nerve's own code:
 * - the browser's, through Nerve's real `/ws` proxy (server/lib/ws-proxy.ts), with Nerve's real
 *   `useWebSocket` hook, from a page Nerve serves at a non-loopback origin (as over a tailnet or a
 *   LAN name): the proxy forwards that Origin and signs a device block;
 * - its own persistent RPC connection (server/lib/gateway-rpc.ts `gatewayRpcCall`), which sends
 *   NERVE_PUBLIC_ORIGIN as its Origin and signs a device block too.
 *
 * Nerve's device identity is made in a temp NERVE_DATA_DIR, and the sidecar is started with that
 * device as the only one allowed. Only Nerve's config module is mocked. As in the shared
 * conformance test, the global WebSocket is the `ws` client.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react/pure';
import WsClient from 'ws';

const PAGE_ORIGIN = 'https://nerve.example';

vi.hoisted(() => {
  // Read by Nerve's origin allow-list when it loads: the page's origin, as setup would add it
  process.env.ALLOWED_ORIGINS = 'https://nerve.example';
});

vi.mock('../../../../server/lib/config.js', () => ({
  config: {
    auth: false,
    host: '127.0.0.1',
    port: 3997,
    sslPort: 3996,
    sessionSecret: 'hardening-conformance-secret',
    gatewayToken: '',
    gatewayUrl: 'http://127.0.0.1:1',
    publicOrigin: 'https://nerve.example',
  },
  WS_ALLOWED_HOSTS: new Set(['localhost', '127.0.0.1', '::1']),
  SESSION_COOKIE_NAME: 'nerve_session_3997',
}));

import { config as nerveConfig } from '../../../../server/lib/config.js';
import { getDeviceIdentity } from '../../../../server/lib/device-identity.js';
import { closeGatewayRpc, gatewayRpcCall } from '../../../../server/lib/gateway-rpc.js';
import { closeAllWebSockets, setupWebSocketProxy } from '../../../../server/lib/ws-proxy.js';
import { useWebSocket } from '@/hooks/useWebSocket';
import { silentLogger } from '../../src/log.js';
import { startSidecar, type RunningSidecar } from '../../src/server.js';
import { startFakeHermes, type FakeHermes } from '../fake-hermes/index.js';
import { FAST_TIMING, makeTempDir, removeDir, TEST_TOKEN, testConfig } from '../helpers/harness.js';

let fake: FakeHermes;
let sidecar: RunningSidecar;
let proxy: http.Server;
let proxyPort = 0;
let nerveDevice = '';
const created: string[] = [];

class NodeWebSocket extends WsClient {
  constructor(url: string) {
    // The page is https, so the hook asks for wss://; the proxy here listens without TLS
    const target = new URL(url);
    target.protocol = 'ws:';
    target.host = `127.0.0.1:${proxyPort}`;
    super(target.toString(), { origin: PAGE_ORIGIN });
  }
}

const hook = renderHook(() => useWebSocket());

beforeAll(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'debug').mockImplementation(() => {});
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = NodeWebSocket;
  const dataDir = await makeTempDir('hardening-nerve-data');
  const stateDir = await makeTempDir('hardening-conformance-state');
  created.push(dataDir, stateDir);
  process.env.NERVE_DATA_DIR = dataDir;
  nerveDevice = getDeviceIdentity().deviceId;

  fake = await startFakeHermes();
  const env = { HERMES_SIDECAR_ALLOWED_DEVICES: nerveDevice };
  sidecar = await startSidecar({ config: testConfig(fake, stateDir), log: silentLogger, timing: FAST_TIMING, env });

  const mutable = nerveConfig as { gatewayUrl: string; gatewayToken: string };
  mutable.gatewayUrl = `http://127.0.0.1:${sidecar.port}`;
  mutable.gatewayToken = TEST_TOKEN;
  proxy = http.createServer();
  setupWebSocketProxy(proxy);
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  proxyPort = (proxy.address() as AddressInfo).port;
});

afterAll(async () => {
  act(() => hook.result.current.disconnect());
  hook.unmount();
  closeGatewayRpc({ permanent: true });
  closeAllWebSockets();
  await new Promise<void>((resolve) => proxy.close(() => resolve()));
  await sidecar.close();
  await fake.close();
  for (const dir of created) await removeDir(dir);
  delete process.env.NERVE_DATA_DIR;
  delete process.env.ALLOWED_ORIGINS;
  vi.restoreAllMocks();
});

describe('a stock Nerve with the hardening on', () => {
  it('connects the browser through its /ws proxy, its device verified and on the allow-list', async () => {
    await act(async () => { await hook.result.current.connect(`ws://127.0.0.1:${sidecar.port}`, ''); });
    expect(hook.result.current.connectError).toBe('');
    expect(hook.result.current.connectionState).toBe('connected');
    const [conn] = sidecar.ctx.hub.ready();
    expect(conn.device).toMatchObject({ status: 'verified', device: { id: nerveDevice, nonce: conn.nonce } });
    expect(conn.origin).toBe(PAGE_ORIGIN);
    expect(conn.remoteAddress).toMatch(/127\.0\.0\.1$/);
    await expect(hook.result.current.rpc('agents.list', {})).resolves.toMatchObject({ defaultId: 'hermes' });
  });

  it('connects Nerve\'s own server connection (gateway-rpc), signed and with its public origin', async () => {
    await expect(gatewayRpcCall('agents.list', {})).resolves.toMatchObject({ defaultId: 'hermes' });
    const ready = sidecar.ctx.hub.ready();
    expect(ready).toHaveLength(2);
    for (const conn of ready) {
      expect(conn.device).toMatchObject({ status: 'verified', device: { id: nerveDevice } });
      expect(conn.origin).toBe(PAGE_ORIGIN);
    }
  });

  it('still refuses a client that has the token but not Nerve\'s device key', async () => {
    const ws = new WsClient(`ws://127.0.0.1:${sidecar.port}`);
    const frames: Array<Record<string, unknown>> = [];
    ws.on('message', (data) => {
      const frame = JSON.parse(String(data)) as Record<string, unknown>;
      frames.push(frame);
      if (frame.event === 'connect.challenge') {
        ws.send(JSON.stringify({
          type: 'req', id: 'c', method: 'connect',
          params: { minProtocol: 4, maxProtocol: 4, client: { id: 'cli', version: '1', platform: 'node', mode: 'cli' }, role: 'operator', scopes: ['operator.admin'], auth: { token: TEST_TOKEN } },
        }));
      }
    });
    const code = await new Promise<number>((resolve) => ws.on('close', (c) => resolve(c)));
    expect(code).toBe(1008);
    expect(frames.find((f) => f.id === 'c')).toMatchObject({ ok: false, error: { code: 'FORBIDDEN', message: 'device identity required' } });
  });
});
