/**
 * Conformance: `skills.status` (HS-14) read through Nerve's real code.
 *
 * Nerve's Skills tab reads `GET /api/skills` (server/routes/skills.ts). That route has two forms,
 * and this test holds for both:
 *
 * - Before #584 it runs the OpenClaw CLI on Nerve's own host (`openclaw skills list --json --agent
 *   <id>`), whose output is OpenClaw's skill status report, the shape `skills.status` answers.
 * - With #584 it asks the connected gateway's `skills.status` itself, through its RPC client, when
 *   the gateway lists the method and is not this host's OpenClaw (a loopback gateway on another
 *   port than OpenClaw's own, as here) or there is no CLI.
 *
 * So the "CLI" here asks the sidecar for `skills.status` through Nerve's real server RPC client
 * (server/lib/gateway-rpc.ts, with its device block, identity in a temp NERVE_DATA_DIR) and prints
 * the answer: whichever way the route goes, its answer is the sidecar's, and the test checks that
 * the sidecar was asked and what the tab would show. Only Nerve's config module, its rate limiter
 * and its CLI lookup are mocked. Both of the sidecar's modes are driven: with Hermes' home (the
 * full picture), and from Hermes' listing alone.
 */
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

type ExecCb = (err: (Error & { code?: string }) | null, stdout: string, stderr: string) => void;
let execFileImpl: (bin: string, args: string[], cb: ExecCb) => void = (_bin, _args, cb) => cb(Object.assign(new Error('not set'), { code: 'ENOENT' }), '', '');

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const mock = {
    ...actual,
    execFile: (...args: unknown[]) => {
      const [bin, cmdArgs, , cb] = args as [string, string[], unknown, ExecCb];
      execFileImpl(bin, cmdArgs, cb);
    },
  };
  return { ...mock, default: mock };
});

vi.mock('../../../../server/middleware/rate-limit.js', () => ({
  rateLimitGeneral: (_c: unknown, next: () => Promise<void>) => next(),
}));

vi.mock('../../../../server/lib/openclaw-bin.js', () => ({
  resolveOpenclawBin: () => 'openclaw',
}));

vi.mock('../../../../server/lib/config.js', () => ({
  config: {
    auth: false,
    host: '127.0.0.1',
    port: 3999,
    sslPort: 3998,
    sessionSecret: 'conformance-secret',
    gatewayToken: '',
    gatewayUrl: 'http://127.0.0.1:1',
    home: '/nonexistent-home',
    memoryPath: '/nonexistent-home/.openclaw/workspace/MEMORY.md',
    memoryDir: '',
  },
  WS_ALLOWED_HOSTS: new Set(['localhost', '127.0.0.1', '::1']),
  SESSION_COOKIE_NAME: 'nerve_session_3999',
}));

import { config as nerveConfig } from '../../../../server/lib/config.js';
import { closeGatewayRpc, gatewayRpcCall } from '../../../../server/lib/gateway-rpc.js';
import skillsRoutes from '../../../../server/routes/skills.js';
import type { Skill } from '@/features/workspace/hooks/useSkills';
import { silentLogger } from '../../src/log.js';
import { startSidecar, type RunningSidecar } from '../../src/server.js';
import { fakeSkills } from '../fake-hermes/skills.js';
import { startFakeHermes, type FakeHermes } from '../fake-hermes/index.js';
import { FAST_TIMING, makeTempDir, removeDir, TEST_TOKEN, testConfig } from '../helpers/harness.js';

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/skills-hermes-home');

let fake: FakeHermes;
let sidecar: RunningSidecar;
let base: string;
let stateDir: string;
let dataDir: string;
const cliCalls: string[][] = [];
/** How many times the fake Hermes was asked for its skills (each skills.status read asks once). */
let listingsBefore = 0;

/** Note the listings so far, before the route is asked. */
function markListings(): void {
  listingsBefore = fake.requests.filter((r) => r.path === '/v1/skills').length;
}

/**
 * The route's answer came from the sidecar's skills.status, by whichever way the route takes: the
 * sidecar read Hermes' listing since `markListings`, and the CLI, if the route ran it, was asked
 * for exactly this agent.
 */
function expectSidecarAsked(agentId: string): void {
  expect(fake.requests.filter((r) => r.path === '/v1/skills').length).toBeGreaterThan(listingsBefore);
  for (const args of cliCalls) expect(args).toEqual(['skills', 'list', '--json', '--agent', agentId]);
}

beforeAll(async () => {
  base = await fs.realpath(await makeTempDir('skills-conformance'));
  const home = path.join(base, 'hermes-home');
  await fs.cp(fixture, home, { recursive: true });
  await fs.writeFile(path.join(home, 'config.yaml'), 'skills:\n  disabled: [arxiv]\n');
  stateDir = path.join(base, 'state');
  dataDir = path.join(base, 'nerve-data');
  await fs.mkdir(stateDir);
  await fs.mkdir(dataDir);
  process.env.NERVE_DATA_DIR = dataDir;

  fake = await startFakeHermes();
  // Hermes on Linux with arxiv turned off offers three of the sample home's five skills
  const offered = fakeSkills(fake).filter((row) => ['hermes-agent', 'humanizer', 'spike'].includes(row.name));
  fakeSkills(fake).splice(0, Infinity, ...offered);
  sidecar = await startSidecar({
    config: testConfig(fake, stateDir),
    env: { HERMES_SIDECAR_HERMES_HOME: home },
    log: silentLogger,
    timing: FAST_TIMING,
  });
  const mutable = nerveConfig as { gatewayUrl: string; gatewayToken: string };
  mutable.gatewayUrl = `http://127.0.0.1:${sidecar.port}`;
  mutable.gatewayToken = TEST_TOKEN;

  // `openclaw skills list --json --agent <id>`, answered by the gateway's skills.status
  execFileImpl = (_bin, args, cb) => {
    cliCalls.push(args);
    if (args[0] !== 'skills' || args[1] !== 'list' || args[2] !== '--json' || args[3] !== '--agent') {
      cb(new Error(`unexpected CLI call: ${args.join(' ')}`), '', 'unexpected');
      return;
    }
    gatewayRpcCall('skills.status', { agentId: args[4] }).then(
      (result) => cb(null, JSON.stringify(result), ''),
      (err: Error) => cb(err, '', err.message),
    );
  };
});

afterAll(async () => {
  closeGatewayRpc({ permanent: true });
  await sidecar?.close();
  await fake?.close();
  delete process.env.NERVE_DATA_DIR;
  await removeDir(base);
});

describe('Nerve\'s skills route, reading skills.status', () => {
  it('lists Hermes\' skills in the shape the Skills tab renders', async () => {
    markListings();
    const res = await skillsRoutes.request('/api/skills?agentId=hermes');
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; skills: Skill[] };
    expect(body.ok).toBe(true);
    expectSidecarAsked('hermes');

    // The fields src/features/workspace/hooks/useSkills.ts `Skill` declares, with their types
    for (const skill of body.skills) {
      expect(skill).toEqual(expect.objectContaining({
        name: expect.any(String),
        description: expect.any(String),
        emoji: expect.any(String),
        eligible: expect.any(Boolean),
        disabled: expect.any(Boolean),
        blockedByAllowlist: expect.any(Boolean),
        source: expect.any(String),
        bundled: expect.any(Boolean),
      }));
    }

    // What SkillsTab.tsx splits them into: the active ones, and "Unavailable" with its reasons
    const active = body.skills.filter((s) => s.eligible).map((s) => s.name);
    const unavailable = body.skills.filter((s) => !s.eligible);
    expect(active).toEqual(['hermes-agent', 'humanizer', 'spike']);
    expect(unavailable.map((s) => [s.name, s.disabled, s.missing?.os])).toEqual([
      // macOS only: on a Mac the OS matches, and only Hermes' listing leaves it out
      ['apple-notes', false, process.platform === 'darwin' ? [] : ['macos']],
      ['arxiv', true, []],
    ]);
    // Rows are keyed by name in the tab: each name once
    expect(new Set(body.skills.map((s) => s.name)).size).toBe(body.skills.length);
  });

  it('lists them for the default agent too, which Nerve names main when it is given none', async () => {
    cliCalls.length = 0;
    markListings();
    const res = await skillsRoutes.request('/api/skills');
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; skills: Skill[] };
    expect(body.ok).toBe(true);
    expect(body.skills.filter((s) => s.eligible).map((s) => s.name)).toEqual(['hermes-agent', 'humanizer', 'spike']);
    expectSidecarAsked('main');
  });

  it('passes an unknown agent\'s refusal through as the route\'s error', async () => {
    const res = await skillsRoutes.request('/api/skills?agentId=other');
    expect(res.status).toBe(502);
    const body = await res.json() as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toContain('unknown agent id');
  });
});

describe('Nerve\'s skills route, reading skills.status from Hermes\' listing alone', () => {
  let apiOnly: RunningSidecar;
  let apiOnlyState: string;

  beforeAll(async () => {
    apiOnlyState = path.join(base, 'state-api-only');
    await fs.mkdir(apiOnlyState);
    apiOnly = await startSidecar({ config: testConfig(fake, apiOnlyState), env: {}, log: silentLogger, timing: FAST_TIMING });
    // Nerve's RPC client keeps one connection: drop it, and the next call connects to this sidecar
    closeGatewayRpc();
    (nerveConfig as { gatewayUrl: string }).gatewayUrl = `http://127.0.0.1:${apiOnly.port}`;
  });

  afterAll(async () => {
    closeGatewayRpc();
    await apiOnly?.close();
  });

  it('lists the skills Hermes offers, all active, and no Unavailable section', async () => {
    cliCalls.length = 0;
    markListings();
    const res = await skillsRoutes.request('/api/skills?agentId=hermes');
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; skills: Skill[] };
    expect(body.ok).toBe(true);
    expect(body.skills.map((s) => [s.name, s.eligible, s.disabled, s.source, s.bundled])).toEqual([
      ['hermes-agent', true, false, 'hermes', false],
      ['humanizer', true, false, 'hermes', false],
      ['spike', true, false, 'hermes', false],
    ]);
    expect(body.skills.filter((s) => !s.eligible)).toEqual([]);
    expectSidecarAsked('hermes');
  });
});
