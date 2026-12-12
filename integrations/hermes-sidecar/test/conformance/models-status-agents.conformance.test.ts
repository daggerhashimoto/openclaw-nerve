// @vitest-environment jsdom
// @vitest-environment-options {"url": "http://127.0.0.1:3997/"}
/**
 * Conformance: Nerve's own code against the sidecar (default settings) and a fake Hermes, for
 * roster, models and status, and Desk summaries while `agent` is off (agentRuns.conformance.test.ts
 * has them on).
 *
 * Browser side, through Nerve's real `/ws` proxy (server/lib/ws-proxy.ts) as in
 * nerve-client.conformance.test.ts:
 * - `status`: Nerve's real GatewayProvider (src/contexts/GatewayContext.tsx) connects and polls it;
 *   its `model` must be Hermes' default, and its thinking level stays unknown;
 * - `agents.list`: what SessionContext reads from it (`readAgentIds`, `readAgentIdentityNames`).
 *
 * Server side, through Nerve's real server client (server/lib/gateway-rpc.ts, with `expectFinal`):
 * - `models.list`: Nerve's real `/api/gateway/models` route (server/routes/gateway.ts), with no
 *   OpenClaw config to enrich it, and the picker's labels (src/lib/modelLabels.ts);
 * - `agents.list`: server/lib/agent-names.ts;
 * - `agent` is off by default: Nerve's real Desk thread summaries (server/lib/attention-summaries.ts)
 *   get `unknown method: agent`, record an error, and nothing reaches Hermes.
 *
 * Every params and result payload of these methods that went over the wire is then validated
 * against @openclaw/gateway-protocol 2026.12.2.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { createElement, type ReactNode } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react/pure';
import WsClient from 'ws';

vi.mock('../../../../server/lib/config.js', () => ({
  config: {
    auth: false,
    host: '127.0.0.1',
    port: 3997,
    sslPort: 3996,
    sessionSecret: 'conformance-secret',
    gatewayToken: '',
    gatewayUrl: 'http://127.0.0.1:1',
  },
  WS_ALLOWED_HOSTS: new Set(['localhost', '127.0.0.1', '::1']),
  SESSION_COOKIE_NAME: 'nerve_session_3997',
}));
vi.mock('../../../../server/middleware/rate-limit.js', () => ({
  rateLimitGeneral: (_c: unknown, next: () => Promise<void>) => next(),
  rateLimitRestart: (_c: unknown, next: () => Promise<void>) => next(),
}));
vi.mock('../../../../server/lib/openclaw-bin.js', () => ({
  resolveOpenclawBin: () => '/usr/bin/openclaw',
}));

import { config as nerveConfig } from '../../../../server/lib/config.js';
import { closeAllWebSockets, setupWebSocketProxy } from '../../../../server/lib/ws-proxy.js';
import { closeGatewayRpc, gatewayRpcCall } from '../../../../server/lib/gateway-rpc.js';
import gatewayRoutes from '../../../../server/routes/gateway.js';
import { lookupAgentDisplayName, resetAgentNames } from '../../../../server/lib/agent-names.js';
import { createAttentionSummaries } from '../../../../server/lib/attention-summaries.js';
import { GatewayProvider, useGateway } from '@/contexts/GatewayContext';
import { readAgentIdentityNames, readAgentIds } from '@/contexts/SessionContext';
import { modelDisplay } from '@/lib/modelLabels';
import { silentLogger } from '../../src/log.js';
import { startSidecar, type RunningSidecar } from '../../src/server.js';
import { startFakeHermes, type FakeHermes } from '../fake-hermes/index.js';
import { FAST_TIMING, makeTempDir, removeDir, TEST_TOKEN, testConfig } from '../helpers/harness.js';
import { expectValidPayload, readFrameLog } from '../helpers/schema.js';

const SEEDED = 'agent:hermes:direct:models_seed';

let fake: FakeHermes;
let sidecar: RunningSidecar;
let proxy: http.Server;
let proxyPort = 0;
let dataDir = '';
let stateDir = '';
let frameLog = '';
const created: string[] = [];
let ambient: { name: string | undefined; allow: string | undefined } = { name: undefined, allow: undefined };

class NodeWebSocket extends WsClient {
  constructor(url: string) {
    const target = new URL(url);
    target.host = `127.0.0.1:${proxyPort}`;
    super(target.toString(), { origin: 'http://127.0.0.1:3997' });
  }
}

const wrapper = ({ children }: { children: ReactNode }) => createElement(GatewayProvider, null, children);
const gateway = renderHook(() => useGateway(), { wrapper });


beforeAll(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'debug').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = NodeWebSocket;
  dataDir = await makeTempDir('models-nerve-data');
  stateDir = await makeTempDir('models-state');
  created.push(dataDir, stateDir);
  frameLog = path.join(dataDir, 'frames.jsonl');
  process.env.NERVE_DATA_DIR = dataDir;
  // Nerve's model route reads the OpenClaw config only to enrich the catalog: there is none here
  process.env.OPENCLAW_CONFIG_PATH = path.join(dataDir, 'no-openclaw.json');

  fake = await startFakeHermes();
  fake.store.stepGapMs = 2;
  const session = fake.store.createSession({ id: 'models_seed', title: 'Files in the project' });
  fake.store.seedTurn(session.id, 'List the files here.', 'There is one file, hello.txt. Shall I open it?');
  // Settings in the process environment must not reach this suite, which tests the defaults
  ambient = { name: process.env.HERMES_SIDECAR_AGENT_NAME, allow: process.env.HERMES_SIDECAR_ALLOW_ONESHOT_RUNS };
  process.env.HERMES_SIDECAR_AGENT_NAME = 'Ambient Name';
  process.env.HERMES_SIDECAR_ALLOW_ONESHOT_RUNS = '1';
  sidecar = await startSidecar({
    config: testConfig(fake, stateDir, { HERMES_SIDECAR_FRAME_LOG: frameLog }),
    env: {},
    log: silentLogger,
    timing: FAST_TIMING,
  });

  const mutable = nerveConfig as { gatewayUrl: string; gatewayToken: string };
  mutable.gatewayUrl = `http://127.0.0.1:${sidecar.port}`;
  mutable.gatewayToken = TEST_TOKEN;
  proxy = http.createServer();
  setupWebSocketProxy(proxy);
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  proxyPort = (proxy.address() as AddressInfo).port;
});

afterAll(async () => {
  act(() => gateway.result.current.disconnect());
  gateway.unmount();
  closeAllWebSockets();
  closeGatewayRpc();
  resetAgentNames();
  await new Promise<void>((resolve) => proxy.close(() => resolve()));
  await sidecar.close();
  await fake.close();
  for (const dir of created) await removeDir(dir);
  delete process.env.NERVE_DATA_DIR;
  delete process.env.OPENCLAW_CONFIG_PATH;
  for (const [name, value] of [['HERMES_SIDECAR_AGENT_NAME', ambient.name], ['HERMES_SIDECAR_ALLOW_ONESHOT_RUNS', ambient.allow]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  vi.restoreAllMocks();
});

describe('browser: GatewayProvider and SessionContext', () => {
  it('advertises models.list, status and agents.list, and not agent', async () => {
    await act(async () => { await gateway.result.current.connect(`ws://127.0.0.1:${sidecar.port}`, ''); });
    expect(gateway.result.current.connectionState).toBe('connected');
    const methods = gateway.result.current.methods;
    for (const method of ['models.list', 'status', 'agents.list']) expect(methods?.has(method), method).toBe(true);
    expect(methods?.has('agent')).toBe(false);
  });

  it('shows Hermes\' default model from status, and no thinking level', async () => {
    await waitFor(() => expect(gateway.result.current.model).toBe('opencode-go/deepseek-v4.1-flash'), { timeout: 5_000, interval: 20 });
    expect(gateway.result.current.thinking).toBe('--');
  });

  it('reads the roster and the agent\'s name from agents.list', async () => {
    const answer = await gateway.result.current.rpc('agents.list', {});
    expect(readAgentIds(answer)).toEqual(['hermes']);
    expect(readAgentIdentityNames(answer)).toEqual({ hermes: 'Hermes' });
  });
});

describe('server: models route, agent names, Desk summaries', () => {
  type CatalogRow = { id: string; label: string; provider: string; providerName?: string; configured: boolean; role: string; available?: boolean; tags?: string[] };

  it('builds the model picker\'s catalog from models.list, with Hermes\' default as the primary model', async () => {
    const res = await gatewayRoutes.request('/api/gateway/models?agentId=hermes');
    expect(res.status).toBe(200);
    const body = await res.json() as { models: CatalogRow[]; error: string | null; source: string };
    expect(body.source).toBe('gateway');
    expect(body.error).toBeNull();
    expect(body.models).toHaveLength(63);
    const primary = body.models.filter((m) => m.role === 'primary');
    expect(primary).toEqual([{
      id: 'opencode-go/deepseek-v4.1-flash',
      label: 'deepseek-v4.1-flash',
      provider: 'opencode-go',
      providerName: 'OpenCode Go',
      configured: true,
      role: 'primary',
      available: true,
      tags: ['default'],
    }]);
    expect(body.models.every((m) => m.id.startsWith('opencode-go/') && m.provider === 'opencode-go')).toBe(true);
    expect(modelDisplay(primary[0]).short).toBe('OpenCode Go - deepseek-v4.1-flash');
    const glm = body.models.find((m) => m.id === 'opencode-go/glm-5.3')!;
    expect(glm).toMatchObject({ role: 'allowed', label: 'glm-5.3' });
  });

  it('names the agent for messages that leave Nerve', async () => {
    expect(await lookupAgentDisplayName('hermes', 5_000)).toBe('Hermes');
  });

  it('records an error for a Desk summary while agent is off, and asks Hermes for nothing', async () => {
    const summaries = createAttentionSummaries({ rpc: gatewayRpcCall, minIntervalMs: 0 });
    await summaries.get([SEEDED]);
    await summaries.whenIdle();
    expect(await summaries.get([SEEDED])).toMatchObject({ [SEEDED]: { status: 'error', lastSpeaker: 'agent' } });
    expect(fake.requests.filter((r) => r.method !== 'GET')).toEqual([]);
    expect(fake.store.rowsOf('models_seed')).toHaveLength(3);
  });
});

describe('every models payload of this session against @openclaw/gateway-protocol 2026.12.2', () => {
  it('validates the params Nerve sent and the results it got', async () => {
    await sidecar.close();
    const frames = readFrameLog(frameLog);
    const methodOf = new Map<string, string>();
    const checked: Record<string, number> = {};
    const PARAMS: Record<string, string> = { 'models.list': 'ModelsListParams', 'agents.list': 'AgentsListParams' };
    const RESULTS: Record<string, string> = { 'models.list': 'ModelsListResult', 'agents.list': 'AgentsListResult' };
    for (const { dir, conn, frame } of frames) {
      if (dir === 'in' && frame.type === 'req' && typeof frame.method === 'string') {
        methodOf.set(`${conn}:${String(frame.id)}`, frame.method);
        const definition = PARAMS[frame.method];
        if (definition) {
          expectValidPayload('models', definition, frame.params ?? {});
          checked[`params:${frame.method}`] = (checked[`params:${frame.method}`] ?? 0) + 1;
        }
      }
      if (dir === 'out' && frame.type === 'res' && frame.ok === true) {
        const method = methodOf.get(`${conn}:${String(frame.id)}`);
        const definition = method ? RESULTS[method] : undefined;
        if (definition) {
          expectValidPayload('models', definition, frame.payload);
          checked[`result:${method}`] = (checked[`result:${method}`] ?? 0) + 1;
        }
      }
    }
    expect(checked).toMatchObject({
      'params:models.list': expect.any(Number),
      'result:models.list': expect.any(Number),
      'params:agents.list': expect.any(Number),
      'result:agents.list': expect.any(Number),
    });
  });
});
