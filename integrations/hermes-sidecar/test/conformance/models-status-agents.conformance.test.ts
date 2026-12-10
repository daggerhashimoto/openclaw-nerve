// @vitest-environment jsdom
// @vitest-environment-options {"url": "http://127.0.0.1:3997/"}
/**
 * Conformance (HS-02): Nerve's own code against the sidecar and a fake Hermes, for roster, models,
 * status and one-shot runs.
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
 * - `agent`: Nerve's real Desk thread summaries (server/lib/attention-summaries.ts) and the day
 *   brief's `runOneShot` as `agent:main:main`; no throwaway session may be left or listed.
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
import { buildAgentParams, createAttentionSummaries, runOneShot } from '../../../../server/lib/attention-summaries.js';
import { GatewayProvider, useGateway } from '@/contexts/GatewayContext';
import { readAgentIdentityNames, readAgentIds } from '@/contexts/SessionContext';
import { modelDisplay } from '@/lib/modelLabels';
import { silentLogger } from '../../src/log.js';
import { THROWAWAY_PREFIX } from '../../src/methods/oneShotRuns.js';
import { startSidecar, type RunningSidecar } from '../../src/server.js';
import { startFakeHermes, type FakeHermes } from '../fake-hermes/index.js';
import { FAST_TIMING, makeTempDir, removeDir, TEST_TOKEN, testConfig } from '../helpers/harness.js';
import { expectValidPayload, readFrameLog } from '../helpers/schema.js';

const SEEDED = 'agent:hermes:direct:hs02_seed';

let fake: FakeHermes;
let sidecar: RunningSidecar;
let proxy: http.Server;
let proxyPort = 0;
let dataDir = '';
let stateDir = '';
let frameLog = '';
const created: string[] = [];

class NodeWebSocket extends WsClient {
  constructor(url: string) {
    const target = new URL(url);
    target.host = `127.0.0.1:${proxyPort}`;
    super(target.toString(), { origin: 'http://127.0.0.1:3997' });
  }
}

const wrapper = ({ children }: { children: ReactNode }) => createElement(GatewayProvider, null, children);
const gateway = renderHook(() => useGateway(), { wrapper });

const throwaways = () => [...fake.store.sessions.keys()].filter((id) => id.startsWith(THROWAWAY_PREFIX));
const fencedThrowaways = () => [...fake.store.fenced].filter((id) => id.startsWith(THROWAWAY_PREFIX));

beforeAll(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'debug').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = NodeWebSocket;
  dataDir = await makeTempDir('hs02-nerve-data');
  stateDir = await makeTempDir('hs02-state');
  created.push(dataDir, stateDir);
  frameLog = path.join(dataDir, 'frames.jsonl');
  process.env.NERVE_DATA_DIR = dataDir;
  // Nerve's model route reads the OpenClaw config only to enrich the catalog: there is none here
  process.env.OPENCLAW_CONFIG_PATH = path.join(dataDir, 'no-openclaw.json');

  fake = await startFakeHermes();
  fake.store.stepGapMs = 2;
  const session = fake.store.createSession({ id: 'hs02_seed', title: 'Files in the project' });
  fake.store.seedTurn(session.id, 'List the files here.', 'There is one file, hello.txt. Shall I open it?');
  sidecar = await startSidecar({
    config: testConfig(fake, stateDir, { HERMES_SIDECAR_FRAME_LOG: frameLog }),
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
  vi.restoreAllMocks();
});

describe('browser: GatewayProvider and SessionContext', () => {
  it('advertises models.list, status and agent', async () => {
    await act(async () => { await gateway.result.current.connect(`ws://127.0.0.1:${sidecar.port}`, ''); });
    expect(gateway.result.current.connectionState).toBe('connected');
    const methods = gateway.result.current.methods;
    for (const method of ['models.list', 'status', 'agent', 'agents.list']) expect(methods?.has(method), method).toBe(true);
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

  it('writes a Desk thread summary through agent, and leaves no session behind', async () => {
    fake.store.scripts.push([{ complete: 'SUMMARY: Listed the project files and found hello.txt.\nASK: Shall I open hello.txt?' }]);
    const summaries = createAttentionSummaries({ rpc: gatewayRpcCall, minIntervalMs: 0 });
    expect(await summaries.get([SEEDED])).toMatchObject({ [SEEDED]: { status: 'pending', lastSpeaker: 'agent' } });
    await summaries.whenIdle();
    expect(await summaries.get([SEEDED])).toMatchObject({
      [SEEDED]: { status: 'ready', text: 'Listed the project files and found hello.txt.', judged: true, ask: 'Shall I open hello.txt?' },
    });
    expect(throwaways()).toEqual([]);
    expect(fencedThrowaways()).toHaveLength(1);
    // The thread it summarised was only read
    expect(fake.store.rowsOf('hs02_seed')).toHaveLength(3);
  });

  it('runs the day brief as agent:main:main, with and without a model', async () => {
    fake.store.scripts.push([{ complete: 'A quiet day: one thread moved.' }], [{ complete: 'Same, on GLM.' }]);
    const plain = await runOneShot(gatewayRpcCall, { sessionKey: 'agent:main:main', prompt: 'Write the day brief.', modelRef: undefined, timeoutMs: 10_000 });
    expect(plain).toBe('A quiet day: one thread moved.');
    const withModel = await runOneShot(gatewayRpcCall, { sessionKey: 'agent:main:main', prompt: 'Again.', modelRef: 'opencode-go/glm-5.3', timeoutMs: 10_000 });
    expect(withModel).toBe('Same, on GLM.');
    const starts = fake.requests.filter((r) => r.path === '/v1/runs');
    expect(starts[starts.length - 1].body).toMatchObject({ input: 'Again.', provider: 'opencode-go', model: 'glm-5.3' });
    expect(throwaways()).toEqual([]);
  });

  it('turns a failed run into the error Nerve records for the thread', async () => {
    fake.store.scripts.push([{ fail: "Unknown provider 'nope'." }]);
    await expect(runOneShot(gatewayRpcCall, { sessionKey: SEEDED, prompt: 'Fail.', modelRef: undefined, timeoutMs: 10_000 }))
      .rejects.toThrow("Unknown provider 'nope'.");
    expect(throwaways()).toEqual([]);
  });

  it('never listed a throwaway session, nor mapped one to a key', async () => {
    const list = await gateway.result.current.rpc('sessions.list', { limit: 200 }) as { sessions: Array<{ key: string; sessionId?: string }> };
    expect(list.sessions.some((s) => s.sessionId?.startsWith(THROWAWAY_PREFIX))).toBe(false);
    for (const id of fencedThrowaways()) expect(sidecar.ctx.state.sessionByHermesId(id)).toBeNull();
  });
});

describe('every HS-02 payload of this session against @openclaw/gateway-protocol 2026.12.2', () => {
  it('validates the params Nerve sent and the results it got', async () => {
    await sidecar.close();
    const frames = readFrameLog(frameLog);
    const methodOf = new Map<string, string>();
    const checked: Record<string, number> = {};
    const PARAMS: Record<string, string> = { 'models.list': 'ModelsListParams', agent: 'AgentParams', 'agents.list': 'AgentsListParams' };
    const RESULTS: Record<string, string> = { 'models.list': 'ModelsListResult', 'agents.list': 'AgentsListResult' };
    for (const { dir, conn, frame } of frames) {
      if (dir === 'in' && frame.type === 'req' && typeof frame.method === 'string') {
        methodOf.set(`${conn}:${String(frame.id)}`, frame.method);
        const definition = PARAMS[frame.method];
        if (definition) {
          expectValidPayload('hs-02', definition, frame.params ?? {});
          checked[`params:${frame.method}`] = (checked[`params:${frame.method}`] ?? 0) + 1;
        }
      }
      if (dir === 'out' && frame.type === 'res' && frame.ok === true) {
        const method = methodOf.get(`${conn}:${String(frame.id)}`);
        const definition = method ? RESULTS[method] : undefined;
        if (definition) {
          expectValidPayload('hs-02', definition, frame.payload);
          checked[`result:${method}`] = (checked[`result:${method}`] ?? 0) + 1;
        }
      }
    }
    expect(checked).toMatchObject({
      'params:models.list': expect.any(Number),
      'result:models.list': expect.any(Number),
      'params:agent': 4,
      'params:agents.list': expect.any(Number),
      'result:agents.list': expect.any(Number),
    });
    // What Nerve's buildAgentParams makes, with and without a model, is valid on its own too
    expectValidPayload('hs-02', 'AgentParams', buildAgentParams(SEEDED, 'p', undefined));
    expectValidPayload('hs-02', 'AgentParams', buildAgentParams('agent:main:main', 'p', 'opencode-go/glm-5.3'));
  });
});
