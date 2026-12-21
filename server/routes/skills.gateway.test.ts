/**
 * Which listing the Skills route uses: this host's OpenClaw CLI for this host's OpenClaw, the
 * connected gateway's own `skills.status` when it lists it and is another gateway or there is no
 * CLI here, and "not available on this gateway" when there is neither.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';

const TYPED = { ok: false, code: 'gateway_unsupported', error: 'Not available on this gateway.' };

/** A `skills.status` answer shaped like a gateway that reports Hermes' skills in OpenClaw's skill-status shape. */
const GATEWAY_REPORT = {
  agentId: 'hermes',
  skills: [{
    name: 'arxiv',
    skillKey: 'arxiv',
    description: 'Search and read arXiv papers.',
    emoji: '',
    source: 'hermes-bundled',
    bundled: true,
    eligible: true,
    disabled: false,
    blockedByAllowlist: false,
    missing: { bins: [], anyBins: [], env: [], config: [], os: [] },
  }],
};
const CLI_REPORT = { skills: [{ name: 'weather', description: 'From the CLI', emoji: '', eligible: true, disabled: false, blockedByAllowlist: false, source: 'openclaw-bundled', bundled: true }] };

let execCalls: string[][];
let rpcCalls: Array<{ method: string; params: unknown }>;
const originalPort = process.env.OPENCLAW_GATEWAY_PORT;
const originalProfile = process.env.OPENCLAW_PROFILE;

beforeEach(() => {
  vi.resetModules();
  execCalls = [];
  rpcCalls = [];
  process.env.OPENCLAW_GATEWAY_PORT = '18789';
  delete process.env.OPENCLAW_PROFILE;
  vi.doMock('../middleware/rate-limit.js', () => ({
    rateLimitGeneral: vi.fn((_c: unknown, next: () => Promise<void>) => next()),
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const mod of ['node:child_process', '../lib/config.js', '../lib/gateway-rpc.js', '../lib/openclaw-bin.js', '../middleware/rate-limit.js']) vi.doUnmock(mod);
  if (originalPort === undefined) delete process.env.OPENCLAW_GATEWAY_PORT;
  else process.env.OPENCLAW_GATEWAY_PORT = originalPort;
  if (originalProfile === undefined) delete process.env.OPENCLAW_PROFILE;
  else process.env.OPENCLAW_PROFILE = originalProfile;
});

/**
 * Mount the route. `cli`: whether this host has an OpenClaw CLI. `listed`: the gateway's method list
 * (null for none). `gatewayUrl`: where Nerve connects.
 */
async function mount({ cli, listed, gatewayUrl }: { cli: boolean; listed: string[] | null; gatewayUrl: string }) {
  vi.doMock('../lib/config.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../lib/config.js')>();
    return { ...actual, config: { ...actual.config, gatewayUrl, home: '/nonexistent-home' } };
  });
  vi.doMock('../lib/openclaw-bin.js', () => ({ resolveOpenclawBin: () => '/usr/local/bin/openclaw' }));
  vi.doMock('node:child_process', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:child_process')>();
    const execFile = (_bin: string, args: string[], _opts: unknown, cb: (err: unknown, stdout: string, stderr: string) => void) => {
      execCalls.push(args);
      if (!cli) cb(Object.assign(new Error('spawn openclaw ENOENT'), { code: 'ENOENT' }), '', '');
      else cb(null, JSON.stringify(CLI_REPORT), '');
    };
    return { ...actual, execFile, default: { ...actual, execFile } };
  });
  vi.doMock('../lib/gateway-rpc.js', () => ({
    gatewayRpcCall: vi.fn(async (method: string, params: unknown) => {
      rpcCalls.push({ method, params });
      if (listed && !listed.includes(method)) throw Object.assign(new Error(`unknown method: ${method}`), { gatewayUnsupported: method });
      return GATEWAY_REPORT;
    }),
  }));
  const support = await import('../lib/gateway-support.js');
  support.setGatewayMethodProbe({
    known: (m) => listed !== null && !listed.includes(m),
    afterConnect: async (m) => listed !== null && !listed.includes(m),
    listsAfterConnect: async (m) => listed !== null && listed.includes(m),
  });
  const mod = await import('./skills.js');
  const app = new Hono();
  app.route('/', mod.default);
  return app;
}

describe('GET /api/skills: which listing', () => {
  it('asks another gateway on this host for its own skills.status, and does not run the CLI', async () => {
    const app = await mount({ cli: true, listed: ['chat.send', 'skills.status'], gatewayUrl: 'http://127.0.0.1:39791' });
    const res = await app.request('/api/skills?agentId=hermes');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, skills: GATEWAY_REPORT.skills });
    expect(rpcCalls).toEqual([{ method: 'skills.status', params: { agentId: 'hermes' } }]);
    expect(execCalls).toEqual([]);
  });

  it('asks the gateway when this host has no CLI and the gateway lists skills.status', async () => {
    const app = await mount({ cli: false, listed: ['chat.send', 'skills.status'], gatewayUrl: 'http://gateway.example:18789' });
    const res = await app.request('/api/skills?agentId=main');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, skills: GATEWAY_REPORT.skills });
    expect(rpcCalls.map((call) => call.method)).toEqual(['skills.status']);
  });

  it('still runs the CLI for this host\'s OpenClaw, which lists skills.status too', async () => {
    const app = await mount({ cli: true, listed: ['chat.send', 'skills.status'], gatewayUrl: 'http://127.0.0.1:18789' });
    const res = await app.request('/api/skills?agentId=main');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, skills: CLI_REPORT.skills });
    expect(execCalls[0]).toEqual(['skills', 'list', '--json', '--agent', 'main']);
    expect(rpcCalls).toEqual([]);
  });

  it('asks a remote gateway for its own skills.status instead of leaking local CLI skills', async () => {
    const app = await mount({ cli: true, listed: ['chat.send', 'skills.status'], gatewayUrl: 'http://gateway.example:18789' });
    const res = await app.request('/api/skills?agentId=main');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, skills: GATEWAY_REPORT.skills });
    expect(rpcCalls).toEqual([{ method: 'skills.status', params: { agentId: 'main' } }]);
    expect(execCalls).toEqual([]);
  });

  it('answers "not available" instead of running local CLI for a remote gateway without skills.status', async () => {
    const app = await mount({ cli: true, listed: ['chat.send'], gatewayUrl: 'http://gateway.example:18789' });
    const res = await app.request('/api/skills?agentId=main');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ skills: [], ...TYPED, missing: 'skills.status' });
    expect(rpcCalls).toEqual([]);
    expect(execCalls).toEqual([]);
  });

  it('answers "not available" instead of running local CLI for another local gateway without skills.status', async () => {
    const app = await mount({ cli: true, listed: ['chat.send'], gatewayUrl: 'http://127.0.0.1:39791' });
    const res = await app.request('/api/skills?agentId=main');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ skills: [], ...TYPED, missing: 'skills.status' });
    expect(rpcCalls).toEqual([]);
    expect(execCalls).toEqual([]);
  });

  it('asks a remote gateway skills.status even when it sends no method list, without running local CLI', async () => {
    const app = await mount({ cli: true, listed: null, gatewayUrl: 'http://gateway.example:18789' });
    const res = await app.request('/api/skills?agentId=main');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, skills: GATEWAY_REPORT.skills });
    expect(rpcCalls).toEqual([{ method: 'skills.status', params: { agentId: 'main' } }]);
    expect(execCalls).toEqual([]);
  });

  it('answers "not available" when there is neither a CLI nor skills.status on this host', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = await mount({ cli: false, listed: ['chat.send'], gatewayUrl: 'http://127.0.0.1:18789' });
    const res = await app.request('/api/skills?agentId=hermes');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ skills: [], ...TYPED, missing: 'openclaw-cli' });
    expect(rpcCalls).toEqual([]);
  });

  it('keeps the CLI error when there is no CLI for this host OpenClaw and the gateway sends no method list', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = await mount({ cli: false, listed: null, gatewayUrl: 'http://127.0.0.1:18789' });
    const res = await app.request('/api/skills?agentId=main');
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ ok: false, error: 'openclaw CLI not found in PATH' });
    expect(rpcCalls).toEqual([]);
  });

  it('does not decide for a named OpenClaw profile, whose port OpenClaw works out: the CLI runs', async () => {
    delete process.env.OPENCLAW_GATEWAY_PORT;
    process.env.OPENCLAW_PROFILE = 'work';
    const app = await mount({ cli: true, listed: ['chat.send', 'skills.status'], gatewayUrl: 'http://127.0.0.1:39791' });
    const res = await app.request('/api/skills?agentId=main');
    expect(await res.json()).toEqual({ ok: true, skills: CLI_REPORT.skills });
    expect(rpcCalls).toEqual([]);
  });
});
