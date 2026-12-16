/**
 * Routes on a gateway that lists only some methods answer the typed "not available on this
 * gateway" (501, code gateway_unsupported), and answer exactly as before when nothing says the
 * method is absent (a full gateway, or one that sends no method list).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';

/** What the real gateway client throws for a method the gateway listed itself without. */
function absent(method: string): Error {
  return Object.assign(new Error(`unknown method: ${method}`), { gatewayUnsupported: method });
}

const TYPED = { ok: false, code: 'gateway_unsupported', error: 'Not available on this gateway.' };

beforeEach(() => {
  vi.resetModules();
  vi.doMock('../middleware/rate-limit.js', () => {
    const pass = vi.fn((_c: unknown, next: () => Promise<void>) => next());
    return { rateLimitGeneral: pass, rateLimitRestart: pass, rateLimitPolling: pass };
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock('node:child_process');
  vi.doUnmock('../lib/gateway-rpc.js');
  vi.doUnmock('../lib/gateway-client.js');
  vi.doUnmock('../lib/openclaw-bin.js');
  vi.doUnmock('../lib/kanban-subagent-fallback.js');
  vi.doUnmock('../middleware/rate-limit.js');
});

/** Mount a route module with the gateway client answering through `rpc`; `lacking` is what a listing gateway left out. */
async function mount(
  route: string,
  rpc: (method: string) => unknown,
  lacking: string[] | null,
  tool: (name: string) => unknown = () => ({}),
) {
  vi.doMock('../lib/gateway-rpc.js', () => ({
    gatewayRpcCall: vi.fn(async (method: string) => rpc(method)),
    gatewayFilesList: vi.fn(),
    gatewayFilesGet: vi.fn(),
    gatewayFilesSet: vi.fn(),
  }));
  vi.doMock('../lib/gateway-client.js', () => ({ invokeGatewayTool: vi.fn(async (name: string) => tool(name)) }));
  const support = await import('../lib/gateway-support.js');
  support.setGatewayMethodProbe(lacking ? { known: (m) => lacking.includes(m), afterConnect: async (m) => lacking.includes(m) } : null);
  const mod = await import(route);
  const app = new Hono();
  app.route('/', mod.default);
  return app;
}

describe('crons on a partial gateway', () => {
  it('answers the list, a read, with the typed body and 200 when the gateway does not take cron.list', async () => {
    const app = await mount('./crons.js', (m) => { throw absent(m); }, ['cron.list']);
    const res = await app.request('/api/crons');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ...TYPED, missing: 'cron.list' });
  });

  it('answers a change, an action, with the typed body and 501 when the gateway does not take it', async () => {
    const app = await mount('./crons.js', (m) => { throw absent(m); }, ['cron.list', 'cron.remove', 'cron.update', 'cron.run']);
    for (const [path, init] of [
      ['/api/crons/job-1', { method: 'DELETE' }],
      ['/api/crons/job-1/toggle', { method: 'POST', body: '{"enabled":false}' }],
      ['/api/crons/job-1/run', { method: 'POST' }],
    ] as const) {
      const res = await app.request(path, init);
      expect(res.status).toBe(501);
      expect((await res.json() as { code: string }).code).toBe('gateway_unsupported');
    }
  });

  it('answers run history with the typed body and 200 when the gateway has no cron.runs and there is nothing else to show', async () => {
    const fs = await import('node:fs/promises');
    const os = await import('node:os');
    const path = await import('node:path');
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'crons-partial-test-'));
    try {
      vi.doMock('../lib/config.js', async (importOriginal) => {
        const actual = await importOriginal<typeof import('../lib/config.js')>();
        return { ...actual, config: { ...actual.config, home } };
      });
      const app = await mount('./crons.js', (m) => { throw absent(m); }, ['cron.runs']);
      const res = await app.request('/api/crons/job-1/runs');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        result: {
          entries: [], total: 0, offset: 0, limit: 100, hasMore: false, nextOffset: null,
          partial: true, gaps: ['history unavailable'],
        },
        ...TYPED,
        missing: 'cron.runs',
      });

      // An older manual run on this host is still history worth showing
      const dir = path.join(home, '.openclaw', 'cron', 'nerve-manual-runs');
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'job-1.jsonl'), `${JSON.stringify({ ts: 1, status: 'ok' })}\n`);
      const withManual = await app.request('/api/crons/job-1/runs');
      const body = await withManual.json() as { ok: boolean; result: { entries: unknown[] } };
      expect(body.ok).toBe(true);
      expect(body.result.entries).toHaveLength(1);
    } finally {
      vi.doUnmock('../lib/config.js');
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('lists as before on a gateway that takes it', async () => {
    const app = await mount('./crons.js', () => ({ jobs: [] }), null);
    const res = await app.request('/api/crons');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, result: { jobs: [] } });
  });

  it('keeps a real gateway failure a 502 with its message', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = await mount('./crons.js', () => { throw new Error('gateway exploded'); }, null);
    const res = await app.request('/api/crons');
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ ok: false, error: 'gateway exploded' });
  });
});

describe('skills on a partial gateway', () => {
  it('answers the typed body with 200 when this host has no OpenClaw CLI and the gateway lists no skills.status', async () => {
    vi.doMock('../lib/openclaw-bin.js', () => ({ resolveOpenclawBin: () => '/nonexistent/openclaw' }));
    const app = await mount('./skills.js', () => ({}), ['skills.status']);
    const res = await app.request('/api/skills');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ skills: [], ...TYPED, missing: 'openclaw-cli' });
  });

  it('lists this host\'s skills through its CLI even when the gateway lists no skills.status', async () => {
    vi.doMock('../lib/openclaw-bin.js', () => ({ resolveOpenclawBin: () => '/usr/local/bin/openclaw' }));
    vi.doMock('node:child_process', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:child_process')>();
      const execFile = (_bin: string, _args: string[], _opts: unknown, cb: (err: null, stdout: string, stderr: string) => void) => {
        cb(null, JSON.stringify({ skills: [{ name: 'weather', eligible: true }] }), '');
      };
      return { ...actual, execFile, default: { ...actual, execFile } };
    });
    const app = await mount('./skills.js', () => ({}), ['skills.status']);
    const res = await app.request('/api/skills');
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; skills: Array<{ name: string }> };
    expect(body.ok).toBe(true);
    expect(body.skills.map((skill) => skill.name)).toEqual(['weather']);
  });

  it('connects before calling a missing CLI a failure, when the server had no gateway connection yet', async () => {
    vi.doMock('../lib/openclaw-bin.js', () => ({ resolveOpenclawBin: () => '/nonexistent/openclaw' }));
    const app = await mount('./skills.js', () => ({}), null);
    const support = await import('../lib/gateway-support.js');
    support.setGatewayMethodProbe({ known: () => false, afterConnect: async (m) => m === 'skills.status' });
    const res = await app.request('/api/skills');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ skills: [], ...TYPED, missing: 'openclaw-cli' });
  });

  it('goes on to the CLI as before when nothing is known', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.doMock('../lib/openclaw-bin.js', () => ({ resolveOpenclawBin: () => '/nonexistent/openclaw' }));
    const app = await mount('./skills.js', () => ({}), null);
    const res = await app.request('/api/skills');
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ ok: false, error: 'openclaw CLI not found in PATH' });
  });
});

describe('gateway routes on a partial gateway', () => {
  const originalConfigPath = process.env.OPENCLAW_CONFIG_PATH;
  beforeEach(() => {
    process.env.OPENCLAW_CONFIG_PATH = '/nonexistent/openclaw-config/openclaw.json';
    vi.doMock('../lib/openclaw-bin.js', () => ({ resolveOpenclawBin: () => '/nonexistent/openclaw' }));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    if (originalConfigPath === undefined) delete process.env.OPENCLAW_CONFIG_PATH;
    else process.env.OPENCLAW_CONFIG_PATH = originalConfigPath;
  });

  it('has no model catalog to offer without models.list and without an OpenClaw config: a typed 200, not a read error', async () => {
    const app = await mount('./gateway.js', (m) => { throw absent(m); }, ['models.list']);
    const res = await app.request('/api/gateway/models');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ models: [], source: 'config', ...TYPED, missing: 'models.list' });
  });

  it('still says the config could not be read when nothing says models.list is absent', async () => {
    const app = await mount('./gateway.js', () => { throw new Error('unknown method: models.list'); }, null);
    const res = await app.request('/api/gateway/models');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ models: [], error: 'Could not read OpenClaw config.', source: 'config' });
  });

  it('answers 501 for a model change when the gateway has no session_status tool', async () => {
    const noTool = (name: string) => { throw Object.assign(new Error('Gateway tool invoke failed: 404 {}'), { gatewayUnsupported: `tool:${name}` }); };
    const app = await mount('./gateway.js', () => ({}), ['sessions.patch'], noTool);
    const res = await app.request('/api/gateway/session-patch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionKey: 'agent:ops:main', model: 'stub/model-2' }),
    });
    expect(res.status).toBe(501);
    expect(await res.json()).toEqual({ ...TYPED, missing: 'tool:session_status' });
  });

  it('keeps a failed model change a 502 when the tool fails for another reason', async () => {
    const broken = () => { throw new Error('Gateway tool invoke failed: 500 boom'); };
    const app = await mount('./gateway.js', () => ({}), null, broken);
    const res = await app.request('/api/gateway/session-patch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionKey: 'agent:ops:main', model: 'stub/model-2' }),
    });
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ ok: false, error: 'Model change failed: Gateway tool invoke failed: 500 boom' });
  });

  it('refuses a restart when the connected gateway lists no gateway.restart.request', async () => {
    const app = await mount('./gateway.js', () => ({}), ['gateway.restart.request']);
    const res = await app.request('/api/gateway/restart', { method: 'POST' });
    expect(res.status).toBe(501);
    expect(await res.json()).toEqual({ ...TYPED, missing: 'gateway.restart.request' });
  });
});

describe('usage on a partial gateway', () => {
  beforeEach(() => {
    vi.doMock('../lib/config.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../lib/config.js')>();
      return { ...actual, config: { ...actual.config, sessionsDir: '/nonexistent/agents/main/sessions' } };
    });
  });
  afterEach(() => { vi.doUnmock('../lib/config.js'); });

  it('answers the typed body with 200 when a listing gateway refused sessions.usage and there are no transcripts to scan', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const app = await mount('./tokens.js', (m) => { throw new Error(`unknown method: ${m}`); }, ['sessions.usage']);
    const res = await app.request('/api/tokens?range=7d&tz=UTC');
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body).toMatchObject({ ...TYPED, missing: 'sessions.usage', entries: [] });
  });

  it('scans transcripts as before when nothing says sessions.usage is absent', async () => {
    const app = await mount('./tokens.js', (m) => { throw new Error(`unknown method: ${m}`); }, null);
    const res = await app.request('/api/tokens?range=7d&tz=UTC');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ source: 'files', entries: [] });
  });
});

describe('Kanban execute on a partial gateway (review thread 1)', () => {
  let tmpDir: string;
  beforeEach(async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'kanban-partial-test-'));
  });
  afterEach(async () => {
    const mod = await import('./kanban.js').catch(() => null);
    await mod?.cleanupKanbanPollers();
    const fs = await import('node:fs');
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  async function mountKanban(lacking: string[] | null) {
    const path = await import('node:path');
    vi.doMock('../lib/kanban-subagent-fallback.js', () => ({
      buildKanbanFallbackRunKey: (label: string) => `kanban-root:${label}`,
      resolveKanbanFallbackParentSessionKey: () => null,
      launchKanbanFallbackSubagentViaRpc: vi.fn(async ({ label, parentSessionKey }: { label: string; parentSessionKey: string }) => ({
        sessionKey: `kanban-root:${label}`, parentSessionKey, knownSessionKeysBefore: [parentSessionKey], runId: undefined,
      })),
    }));
    const rpc = (method: string) => {
      if (lacking?.includes(method)) throw absent(method);
      if (method === 'sessions.list') return { sessions: [{ sessionKey: 'agent:main:main' }] };
      return {};
    };
    vi.doMock('../lib/gateway-rpc.js', () => ({ gatewayRpcCall: vi.fn(async (method: string) => rpc(method)) }));
    vi.doMock('../lib/gateway-client.js', () => ({ invokeGatewayTool: vi.fn(async () => ({})) }));
    const support = await import('../lib/gateway-support.js');
    support.setGatewayMethodProbe(lacking ? { known: (m) => lacking.includes(m), afterConnect: async (m) => lacking.includes(m) } : null);
    const storeModule = await import('../lib/kanban-store.js');
    const store = new storeModule.KanbanStore(path.join(tmpDir, 'tasks.json'));
    await store.init();
    storeModule.setKanbanStore(store);
    const mod = await import('./kanban.js');
    const app = new Hono();
    app.route('/', mod.default);
    const created = await app.request('/api/kanban/tasks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'A task', createdBy: 'operator' }),
    });
    const task = await created.json() as { id: string };
    return { app, task };
  }

  it('answers the typed 501 up front when the gateway lists sessions.create and sessions.send but not sessions.list', async () => {
    const { app, task } = await mountKanban(['sessions.list']);
    const res = await app.request(`/api/kanban/tasks/${task.id}/execute`, { method: 'POST', body: '{}' });
    expect(res.status).toBe(501);
    expect(await res.json()).toEqual({ ...TYPED, missing: 'sessions.list' });
  });

  it('starts the run as before when nothing is known', async () => {
    const { app, task } = await mountKanban(null);
    const res = await app.request(`/api/kanban/tasks/${task.id}/execute`, { method: 'POST', body: '{}' });
    expect(res.status).toBe(200);
    expect((await res.json() as { status: string }).status).toBe('in-progress');
  });
});

describe('Desk summaries on a gateway without agent', () => {
  it('answers both summary reads with the typed body and 200', async () => {
    const app = await mount('./attention.js', () => ({}), ['agent']);
    const threads = await app.request('/api/attention/summaries', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionKeys: ['agent:ops:main'] }),
    });
    expect(threads.status).toBe(200);
    expect(await threads.json()).toEqual({ summaries: {}, ...TYPED, missing: 'agent' });

    const day = await app.request('/api/attention/day-summary', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ facts: { day: '2026-12-10', counts: { sessions: 0, done: 0, merged: 0, cronFailed: 0 }, done: [], chats: [], missing: [] } }),
    });
    expect(day.status).toBe(200);
    expect(await day.json()).toEqual({ ...TYPED, missing: 'agent' });
  });
});
