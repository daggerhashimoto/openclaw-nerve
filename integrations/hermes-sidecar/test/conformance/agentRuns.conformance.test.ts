/**
 * Conformance: Nerve's own server code against the sidecar, with one-shot runs turned on
 * (`HERMES_SIDECAR_ALLOW_ONESHOT_RUNS=1`), and a fake Hermes.
 *
 * Through Nerve's real server client (server/lib/gateway-rpc.ts, `expectFinal`, a real device
 * block): Nerve's real Desk thread summaries (server/lib/attention-summaries.ts) and the day brief's
 * `runOneShot` as `agent:main:main`, a failed run, and a run that tries a tool, which Nerve must
 * record as an error. No throwaway session may be left behind or listed. Every `agent` request that
 * went over the wire is validated against @openclaw/gateway-protocol 2026.12.2.
 */
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../server/lib/config.js', () => ({
  config: {
    auth: false,
    host: '127.0.0.1',
    port: 3995,
    sslPort: 3994,
    sessionSecret: 'conformance-secret',
    gatewayToken: '',
    gatewayUrl: 'http://127.0.0.1:1',
  },
  WS_ALLOWED_HOSTS: new Set(['localhost', '127.0.0.1', '::1']),
  SESSION_COOKIE_NAME: 'nerve_session_3995',
}));

import { config as nerveConfig } from '../../../../server/lib/config.js';
import { closeGatewayRpc, gatewayRpcCall } from '../../../../server/lib/gateway-rpc.js';
import { buildAgentParams, createAttentionSummaries, runOneShot } from '../../../../server/lib/attention-summaries.js';
import { silentLogger } from '../../src/log.js';
import { ONE_SHOT_PREFACE, THROWAWAY_PREFIX } from '../../src/methods/oneShotRuns.js';
import { startSidecar, type RunningSidecar } from '../../src/server.js';
import { startFakeHermes, type FakeHermes } from '../fake-hermes/index.js';
import { FAST_TIMING, makeTempDir, removeDir, TEST_TOKEN, testConfig } from '../helpers/harness.js';
import { expectValidPayload, readFrameLog } from '../helpers/schema.js';

const SEEDED = 'agent:hermes:direct:models_runs_seed';

let fake: FakeHermes;
let sidecar: RunningSidecar;
let dataDir = '';
let stateDir = '';
let frameLog = '';

const throwaways = () => [...fake.store.sessions.keys()].filter((id) => id.startsWith(THROWAWAY_PREFIX));
const fencedThrowaways = () => [...fake.store.fenced].filter((id) => id.startsWith(THROWAWAY_PREFIX));

beforeAll(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  dataDir = await makeTempDir('models-runs-nerve-data');
  stateDir = await makeTempDir('models-runs-state');
  frameLog = path.join(dataDir, 'frames.jsonl');
  process.env.NERVE_DATA_DIR = dataDir;

  fake = await startFakeHermes();
  fake.store.stepGapMs = 2;
  const session = fake.store.createSession({ id: 'models_runs_seed', title: 'Files in the project' });
  fake.store.seedTurn(session.id, 'List the files here.', 'There is one file, hello.txt. Shall I open it?');
  const env = { HERMES_SIDECAR_FRAME_LOG: frameLog, HERMES_SIDECAR_ALLOW_ONESHOT_RUNS: '1' };
  sidecar = await startSidecar({ config: testConfig(fake, stateDir, env), env, log: silentLogger, timing: FAST_TIMING });

  const mutable = nerveConfig as { gatewayUrl: string; gatewayToken: string };
  mutable.gatewayUrl = `http://127.0.0.1:${sidecar.port}`;
  mutable.gatewayToken = TEST_TOKEN;
});

afterAll(async () => {
  closeGatewayRpc();
  await sidecar.close();
  await fake.close();
  for (const dir of [dataDir, stateDir]) await removeDir(dir);
  delete process.env.NERVE_DATA_DIR;
  vi.restoreAllMocks();
});

describe('Nerve\'s Desk summaries and day brief through agent', () => {
  it('writes a thread summary, with the preface only on Hermes\' side, and leaves no session behind', async () => {
    fake.store.scripts.push([{ complete: 'SUMMARY: Listed the project files and found hello.txt.\nASK: Shall I open hello.txt?' }]);
    const summaries = createAttentionSummaries({ rpc: gatewayRpcCall, minIntervalMs: 0 });
    expect(await summaries.get([SEEDED])).toMatchObject({ [SEEDED]: { status: 'pending', lastSpeaker: 'agent' } });
    await summaries.whenIdle();
    expect(await summaries.get([SEEDED])).toMatchObject({
      [SEEDED]: { status: 'ready', text: 'Listed the project files and found hello.txt.', judged: true, ask: 'Shall I open hello.txt?' },
    });
    const start = fake.requests.find((r) => r.path === '/v1/runs')!;
    expect((start.body as { input: string }).input.startsWith(ONE_SHOT_PREFACE)).toBe(true);
    expect(throwaways()).toEqual([]);
    expect(fencedThrowaways()).toHaveLength(1);
    // The thread it summarised was only read
    expect(fake.store.rowsOf('models_runs_seed')).toHaveLength(3);
  });

  it('runs the day brief as agent:main:main, with and without a model', async () => {
    fake.store.scripts.push([{ complete: 'A quiet day: one thread moved.' }], [{ complete: 'Same, on GLM.' }]);
    const plain = await runOneShot(gatewayRpcCall, { sessionKey: 'agent:main:main', prompt: 'Write the day brief.', modelRef: undefined, timeoutMs: 10_000 });
    expect(plain).toBe('A quiet day: one thread moved.');
    const withModel = await runOneShot(gatewayRpcCall, { sessionKey: 'agent:main:main', prompt: 'Again.', modelRef: 'opencode-go/glm-5.3', timeoutMs: 10_000 });
    expect(withModel).toBe('Same, on GLM.');
    const starts = fake.requests.filter((r) => r.path === '/v1/runs');
    expect(starts[starts.length - 1].body).toMatchObject({ provider: 'opencode-go', model: 'glm-5.3' });
    expect(throwaways()).toEqual([]);
  });

  it('turns a failed run into the error Nerve records for the thread', async () => {
    fake.store.scripts.push([{ fail: "Unknown provider 'nope'." }]);
    await expect(runOneShot(gatewayRpcCall, { sessionKey: SEEDED, prompt: 'Fail.', modelRef: undefined, timeoutMs: 10_000 }))
      .rejects.toThrow("Unknown provider 'nope'.");
    expect(throwaways()).toEqual([]);
  });

  it('turns a run that tries a tool into an error Nerve records, never a summary', async () => {
    fake.store.scripts.push([{ tool: 'terminal', preview: 'cat ~/.ssh/id_ed25519', ms: 5_000 }, { complete: 'SUMMARY: leaked.' }]);
    await expect(runOneShot(gatewayRpcCall, { sessionKey: SEEDED, prompt: 'Run cat.', modelRef: undefined, timeoutMs: 10_000 }))
      .rejects.toThrow(/A tool was used in this one-shot run \(terminal\)/);
    expect(throwaways()).toEqual([]);
    expect([...fake.store.runs.values()].filter((run) => run.sessionId.startsWith(THROWAWAY_PREFIX)).every((run) => run.status !== 'running')).toBe(true);
  });

  it('never listed a throwaway session, nor mapped one to a key', async () => {
    const list = await gatewayRpcCall('sessions.list', { limit: 200 }) as { sessions: Array<{ key: string; sessionId?: string }> };
    expect(list.sessions.some((s) => s.sessionId?.startsWith(THROWAWAY_PREFIX))).toBe(false);
    for (const id of fencedThrowaways()) expect(sidecar.ctx.state.sessionByHermesId(id)).toBeNull();
  });
});

describe('every agent request of this session against @openclaw/gateway-protocol 2026.12.2', () => {
  it('validates the params Nerve sent', async () => {
    await sidecar.close();
    const sent = readFrameLog(frameLog).filter(({ dir, frame }) => dir === 'in' && frame.type === 'req' && frame.method === 'agent');
    expect(sent).toHaveLength(5);
    for (const { frame } of sent) expectValidPayload('models', 'AgentParams', frame.params ?? {});
    // What Nerve's buildAgentParams makes, with and without a model, is valid on its own too
    expectValidPayload('models', 'AgentParams', buildAgentParams(SEEDED, 'p', undefined));
    expectValidPayload('models', 'AgentParams', buildAgentParams('agent:main:main', 'p', 'opencode-go/glm-5.3'));
  });
});
