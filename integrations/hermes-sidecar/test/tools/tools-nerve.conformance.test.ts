/**
 * Conformance: Nerve's own server code calling the tools facade, against the sidecar and the fake.
 *
 * Nerve calls `POST /tools/invoke` from its server, never from the browser, through
 * `invokeGatewayTool` (server/lib/gateway-client.ts). These tests run Nerve's real code on top of
 * it: the session-info and session-patch routes (server/routes/gateway.ts), which read
 * `sessions_list` and `session_status`, and the Kanban poller that a restart resumes for a run
 * launched as a subagent (server/routes/kanban.ts resumeKanbanRuns → pollSessionCompletion), which
 * reads `subagents` and `sessions_history`. Only Nerve's config (to point GATEWAY_URL at the
 * sidecar), its rate limiter, its WebSocket RPC client and the Kanban store are stand-ins.
 *
 * The session methods are a stand-in too (tools-helpers.ts).
 */
import { Hono } from 'hono';
import { CUT_MARKER } from '../../src/mapping/transcript.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { sleep, startHarness, TEST_TOKEN, type GatewayClient, type Harness } from '../helpers/harness.js';
import { detailsOf, invokeTool, MAIN, sessionsStandIn, until, withGroups, type SessionsStandIn } from './tools-helpers.js';

const target = vi.hoisted(() => ({ url: 'http://127.0.0.1:1', token: '' }));

vi.mock('../../../../server/lib/config.js', () => ({
  config: {
    auth: false,
    host: '127.0.0.1',
    port: 3999,
    sslPort: 3998,
    get gatewayUrl() { return target.url; },
    get gatewayToken() { return target.token; },
  },
  SESSION_COOKIE_NAME: 'nerve_session_3999',
}));

vi.mock('../../../../server/middleware/rate-limit.js', () => {
  const pass = (_c: unknown, next: () => Promise<void>) => next();
  return { rateLimitGeneral: pass, rateLimitRestart: pass, rateLimitPolling: pass };
});

vi.mock('../../../../server/lib/gateway-rpc.js', () => ({
  gatewayRpcCall: async (method: string) => { throw new Error(`no WebSocket RPC in this test: ${method}`); },
}));

vi.mock('../../../../server/lib/openclaw-bin.js', () => ({ resolveOpenclawBin: () => 'openclaw-not-used' }));

interface Nerve {
  app: Hono;
  resumeKanbanRuns: () => Promise<number>;
  cleanupKanbanPollers: () => Promise<void>;
  setKanbanStore: (store: never) => void;
}

/**
 * Nerve's modules, loaded for the sidecar now running: gateway-client reads GATEWAY_URL once, at
 * load, so each sidecar gets a fresh load.
 */
async function loadNerve(h: Harness): Promise<Nerve> {
  target.url = `http://127.0.0.1:${h.sidecar.port}`;
  target.token = TEST_TOKEN;
  vi.resetModules();
  const gateway = await import('../../../../server/routes/gateway.js');
  const kanban = await import('../../../../server/routes/kanban.js');
  const store = await import('../../../../server/lib/kanban-store.js');
  const app = new Hono();
  app.route('/', gateway.default);
  return {
    app,
    resumeKanbanRuns: kanban.resumeKanbanRuns,
    cleanupKanbanPollers: kanban.cleanupKanbanPollers,
    setKanbanStore: store.setKanbanStore as (store: never) => void,
  };
}

describe('Nerve\'s gateway routes on the sidecar', () => {
  let h: Harness;
  let standIn: SessionsStandIn;
  let nerve: Nerve;

  beforeAll(async () => {
    standIn = sessionsStandIn();
    h = await startHarness({
      sidecar: { groups: withGroups(standIn.group) },
      seed: (fake) => {
        // The bare model id most captured session rows carry (usage-sessions-list.json)
        fake.store.createSession({ id: 'seeded', title: 'Seeded', model: 'deepseek-v4.1-flash' });
      },
    });
    nerve = await loadNerve(h);
  });

  afterAll(async () => {
    await h?.close();
  });

  afterEach(() => {
    standIn.prefs.clear();
    standIn.calls.length = 0;
    vi.restoreAllMocks();
  });

  it('session-info finds a session\'s model, provider and effort through sessions_list', async () => {
    standIn.prefs.set(MAIN, { model: 'opencode-go/glm-5.3', thinkingLevel: 'high' });
    const res = await nerve.app.request(`/api/gateway/session-info?sessionKey=${encodeURIComponent(MAIN)}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ model: 'glm-5.3', modelProvider: 'opencode-go', thinking: 'high' });
    // With no key, Nerve picks the agent's main conversation from the list
    expect(await (await nerve.app.request('/api/gateway/session-info')).json()).toEqual({ model: 'glm-5.3', modelProvider: 'opencode-go', thinking: 'high' });
    expect(await (await nerve.app.request('/api/gateway/session-info?sessionKey=agent:hermes:direct:seeded')).json()).toEqual({ model: 'deepseek-v4.1-flash' });
  });

  it('session-info answers empty, not an error, for a model Hermes did not report', async () => {
    const res = await nerve.app.request(`/api/gateway/session-info?sessionKey=${encodeURIComponent(MAIN)}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
  });

  it('session-patch changes the model through session_status, and reads it back when it was already set', async () => {
    // Nerve logs the refusal below
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const patch = (body: Record<string, unknown>) => nerve.app.request('/api/gateway/session-patch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const first = await patch({ sessionKey: MAIN, model: 'opencode-go/glm-5.3' });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ok: true, model: 'opencode-go/glm-5.3' });
    expect(standIn.prefs.get(MAIN)?.model).toBe('opencode-go/glm-5.3');
    // Unchanged: Nerve takes the model from the status card
    const again = await patch({ sessionKey: MAIN, model: 'opencode-go/glm-5.3' });
    expect(await again.json()).toEqual({ ok: true, model: 'opencode-go/glm-5.3' });
    // No key: Nerve finds the main conversation with sessions_list
    expect((await patch({ model: 'opencode-go/deepseek-v4.1-flash' })).status).toBe(200);
    expect(standIn.prefs.get(MAIN)?.model).toBe('opencode-go/deepseek-v4.1-flash');
    // A refusal is a failed change, not a silent success
    const refused = await patch({ sessionKey: MAIN, model: 'not-a-reference' });
    expect(refused.status).toBe(502);
    expect((await refused.json() as { error: string }).error).toContain('Gateway tool invoke failed: 400');
  });
});

describe('Nerve\'s gateway routes on a sidecar without sessions.patch', () => {
  it('session-patch fails with the reason', async () => {
    const h = await startHarness({ sidecar: { groups: withGroups(sessionsStandIn({ patch: false }).group) } });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const nerve = await loadNerve(h);
      const res = await nerve.app.request('/api/gateway/session-patch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionKey: MAIN, model: 'opencode-go/glm-5.3' }),
      });
      expect(res.status).toBe(502);
      expect((await res.json() as { error: string }).error).toContain('it offers no sessions.patch');
    } finally {
      warn.mockRestore();
      await h.close();
    }
  });
});

describe('Nerve\'s Kanban poller on the sidecar', () => {
  interface Task {
    id: string;
    status: string;
    run: { sessionKey: string; childSessionKey?: string; runId?: string; status: string; startedAt: number };
  }

  /** The Kanban store the poller reads and completes runs in, as far as it uses it. */
  function kanbanStore(tasks: Task[]) {
    const completed: Array<{ taskId: string; key: string; result?: string; error?: string }> = [];
    const store = {
      async runningTasks() { return tasks.filter((t) => t.status === 'in-progress' && t.run.status === 'running'); },
      async getTask(id: string) { return tasks.find((t) => t.id === id) ?? null; },
      async attachRunIdentifiers() { return null; },
      async completeRun(taskId: string, key: string, result?: string, error?: string) {
        completed.push({ taskId, key, ...(result !== undefined ? { result } : {}), ...(error !== undefined ? { error } : {}) });
        const task = tasks.find((t) => t.id === taskId)!;
        task.status = 'review';
        task.run = { ...task.run, status: error ? 'error' : 'done' };
        return task;
      },
    };
    return { store, completed };
  }

  let h: Harness;
  let nerve: Nerve;
  let c: GatewayClient;

  beforeAll(async () => {
    h = await startHarness({ sidecar: { groups: withGroups(sessionsStandIn().group) } });
    nerve = await loadNerve(h);
    c = await h.client();
  });

  afterAll(async () => {
    await nerve?.cleanupKanbanPollers();
    vi.restoreAllMocks();
    await h?.close();
  });

  it('completes a resumed run with its result, and a failed one with its error', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const done = 'agent:hermes:subagent:5f0e1d2c-0000-4000-8000-000000000001';
    const failed = 'agent:hermes:subagent:5f0e1d2c-0000-4000-8000-000000000002';
    // Two children of the main conversation, each with a run, as a subagent launch leaves them
    await c.request('sessions.create', { key: done, parentSessionKey: MAIN, label: 'kanban-task-one' });
    h.fake.store.scripts.push([{ tool: 'terminal', preview: 'echo 42', result: '42', ms: 5 }, { delta: 'Task finished: 42' }, { complete: 'Task finished: 42' }]);
    await c.request('sessions.send', { key: done, message: 'Do task one', idempotencyKey: 'kanban-run-1' });
    await c.request('sessions.create', { key: failed, parentSessionKey: MAIN, label: 'kanban-task-two' });
    h.fake.store.scripts.push([{ fail: 'Unknown provider: nowhere' }]);
    await c.request('sessions.send', { key: failed, message: 'Do task two', idempotencyKey: 'kanban-run-2' });
    await c.waitForRunEnd('kanban-run-1');
    await c.waitForRunEnd('kanban-run-2');
    // A third with a long final reply, which ended before the poller's two-hour window: only the
    // history can tell Nerve that it is over, from the reply's marks (text cut at 4000 characters)
    const old = 'agent:hermes:subagent:5f0e1d2c-0000-4000-8000-000000000003';
    await c.request('sessions.create', { key: old, parentSessionKey: MAIN, label: 'kanban-task-three' });
    h.fake.store.scripts.push([{ delta: 'Report:' }, { complete: '€'.repeat(40_000) }]);
    await c.request('sessions.send', { key: old, message: 'Do task three', idempotencyKey: 'kanban-run-3' });
    await c.waitForRunEnd('kanban-run-3');
    // Once the chat core's second read-back has bound the run's rows, the run is made three hours old
    await until(async () => h.sidecar.ctx.state.send('kanban-run-3'), (s) => s?.terminalRowId != null, 5_000, 'the run read back');
    await sleep(300);
    const send = h.sidecar.ctx.state.send('kanban-run-3')!;
    h.sidecar.ctx.state.putSend({ ...send, endedAt: Date.now() - 3 * 60 * 60_000 });
    const listed = detailsOf(await invokeTool(h.sidecar.port, { tool: 'subagents', args: { action: 'list', recentMinutes: 120 } }));
    expect(listed.recent as Array<{ sessionKey: string }>).not.toContainEqual(expect.objectContaining({ sessionKey: old }));

    const startedAt = Date.now() - 1_000;
    const { store, completed } = kanbanStore([
      { id: 'task-1', status: 'in-progress', run: { sessionKey: 'legacy-run-1', childSessionKey: done, runId: 'kanban-run-1', status: 'running', startedAt } },
      { id: 'task-2', status: 'in-progress', run: { sessionKey: 'legacy-run-2', childSessionKey: failed, runId: 'kanban-run-2', status: 'running', startedAt } },
      { id: 'task-3', status: 'in-progress', run: { sessionKey: 'legacy-run-3', childSessionKey: old, runId: 'kanban-run-3', status: 'running', startedAt } },
    ]);
    nerve.setKanbanStore(store as never);
    expect(await nerve.resumeKanbanRuns()).toBe(3);
    // The poller's first look is 3 s after it starts
    await until(async () => completed.length, (n) => n === 3, 10_000, 'the three runs completed');
    expect(completed).toEqual(expect.arrayContaining([
      { taskId: 'task-1', key: 'legacy-run-1', result: 'Task finished: 42' },
      { taskId: 'task-2', key: 'legacy-run-2', error: 'Unknown provider: nowhere' },
      { taskId: 'task-3', key: 'legacy-run-3', result: `${'€'.repeat(4_000)}${CUT_MARKER}` },
    ]));
  }, 20_000);
});
