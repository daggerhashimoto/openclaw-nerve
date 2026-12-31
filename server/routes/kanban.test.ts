/** Tests for kanban API routes: CRUD, validation, CAS conflicts, reorder, config, workflow. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { compress } from 'hono/compress';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { KanbanTask } from '../lib/kanban-store.js';

let tmpDir: string;

type GatewayToolMock = (tool: string, args?: Record<string, unknown>) => Promise<unknown>;
type GatewayRpcMock = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

// Captured before any test fakes timers, so waitInRealTime can wait without moving simulated time
const realSetTimeout = globalThis.setTimeout;

/** Retry a check every 20 ms of real time, for up to 3 seconds, without advancing simulated time. */
async function waitInRealTime(check: () => void | Promise<void>): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 150; attempt += 1) {
    try {
      await check();
      return;
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => realSetTimeout(resolve, 20));
  }
  throw lastError;
}

function buildMockRootSessionKey(label: string): string {
  const normalized = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `kanban-root:${normalized}`;
}

beforeEach(async () => {
  vi.resetModules();
  tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'kanban-route-test-'));

  // Default mock for the new root-session helper (tests can override with vi.doMock before buildApp)
  vi.doMock('../lib/kanban-subagent-fallback.js', () => ({
    buildKanbanFallbackRunKey: buildMockRootSessionKey,
    resolveKanbanFallbackParentSessionKey: vi.fn((assignee?: string) => {
      if (!assignee || assignee === 'operator') return null;
      const match = assignee.match(/^agent:([^:]+)/);
      if (!match || match[1] === 'main') return null;
      return `agent:${match[1]}:main`;
    }),
    launchKanbanFallbackSubagentViaRpc: vi.fn(async ({ label, parentSessionKey }: { label: string; parentSessionKey: string }) => ({
      sessionKey: buildMockRootSessionKey(label),
      parentSessionKey,
      knownSessionKeysBefore: [parentSessionKey],
      runId: undefined,
    })),
  }));
});

afterEach(async () => {
  try {
    const mod = await import('./kanban.js');
    await mod.cleanupKanbanPollers();
  } catch {
    // route module may not have been loaded in this test
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete process.env.NERVE_KANBAN_EXECUTION_MODE;
  await new Promise(resolve => setTimeout(resolve, 50));
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY' || attempt === 4) throw error;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
});

async function buildApp(options: { invokeGatewayToolMock?: GatewayToolMock; gatewayRpcMock?: GatewayRpcMock; executionMode?: 'primary' | 'fallback'; realRateLimit?: boolean } = {}): Promise<Hono> {
  // Mock rate-limit to be a no-op for tests, unless a test needs the real limits
  if (options.realRateLimit) {
    vi.doUnmock('../middleware/rate-limit.js');
  } else {
    vi.doMock('../middleware/rate-limit.js', () => ({
      rateLimitGeneral: vi.fn((_c: unknown, next: () => Promise<void>) => next()),
      rateLimitPolling: vi.fn((_c: unknown, next: () => Promise<void>) => next()),
    }));
  }

  process.env.NERVE_KANBAN_EXECUTION_MODE = options.executionMode ?? 'primary';

  const invokeGatewayToolMock = options.invokeGatewayToolMock
    ?? (vi.fn(() => Promise.resolve({})) as GatewayToolMock);
  const gatewayRpcMock = options.gatewayRpcMock
    ?? (vi.fn(async (method: string) => {
      if (method === 'sessions.list') {
        return { sessions: [{ sessionKey: 'agent:main:main' }, { sessionKey: 'agent:reviewer:main' }] };
      }
      return {};
    }) as GatewayRpcMock);

  // Mock gateway client so fire-and-forget spawn doesn't interfere with test cleanup
  vi.doMock('../lib/gateway-client.js', () => ({
    invokeGatewayTool: invokeGatewayToolMock,
  }));
  vi.doMock('../lib/gateway-rpc.js', async (importOriginal) => ({
    ...await importOriginal<typeof import('../lib/gateway-rpc.js')>(),
    gatewayRpcCall: gatewayRpcMock,
  }));

  // Create store from the re-imported module so instanceof checks work
  const storeModule = await import('../lib/kanban-store.js');
  const store = new storeModule.KanbanStore(path.join(tmpDir, 'tasks.json'));
  await store.init();
  storeModule.setKanbanStore(store);

  const mod = await import('./kanban.js');
  // importOriginal registers a live probe independently of gatewayRpcCall.
  (await import('../lib/gateway-support.js')).setGatewayMethodProbe(null);
  const app = new Hono();
  app.route('/', mod.default);
  return app;
}

function json(body: unknown): RequestInit {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

function jsonPatch(body: unknown): RequestInit {
  return {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

function jsonPut(body: unknown): RequestInit {
  return {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

async function createTask(app: Hono, overrides: Record<string, unknown> = {}): Promise<KanbanTask> {
  const res = await app.request('/api/kanban/tasks', json({
    title: 'Test task',
    createdBy: 'operator',
    ...overrides,
  }));
  return res.json() as Promise<KanbanTask>;
}

async function overwriteStoredTaskAssignee(taskId: string, assignee?: string | null): Promise<void> {
  const storePath = path.join(tmpDir, 'tasks.json');
  const raw = JSON.parse(await fs.promises.readFile(storePath, 'utf8')) as {
    tasks: Array<Record<string, unknown>>;
  };
  const task = raw.tasks.find((item) => item.id === taskId);
  if (!task) throw new Error(`Task not found in raw fixture: ${taskId}`);

  if (assignee == null) {
    delete task.assignee;
  } else {
    task.assignee = assignee;
  }

  await fs.promises.writeFile(storePath, `${JSON.stringify(raw, null, 2)}\n`);
}

// ── Rate limits ──────────────────────────────────────────────────────

describe('kanban rate limits', () => {
  it('lets the board and Attention poll the lists without using up task creation', async () => {
    const app = await buildApp({ realRateLimit: true });

    // More than the 60 a minute that writes get: a few tabs polling a large board
    for (let i = 0; i < 100; i += 1) {
      expect((await app.request('/api/kanban/tasks?limit=200')).status).toBe(200);
      expect((await app.request('/api/kanban/proposals?status=pending')).status).toBe(200);
    }

    const created = await app.request('/api/kanban/tasks', json({ title: 'After the polls', createdBy: 'operator' }));
    expect(created.status).toBe(201);
  });

  it('still limits the task list at 150 a minute', async () => {
    const app = await buildApp({ realRateLimit: true });

    for (let i = 0; i < 150; i += 1) {
      expect((await app.request('/api/kanban/tasks')).status).toBe(200);
    }
    expect((await app.request('/api/kanban/tasks')).status).toBe(429);
  });
});

// ── GET /api/kanban/tasks ────────────────────────────────────────────

describe('advisory task links', () => {
  it('rejects a replaced task or a replaced picker target even when their versions match', async () => {
    const app = await buildApp();
    const url = '/api/kanban/tasks/';
    const original = await createTask(app, { title: 'Draft' });
    const target = await createTask(app, { title: 'Review' });
    for (const row of [original, target]) {
      expect((await app.request(url + row.id, { method: 'DELETE' })).ok).toBe(true);
    }
    const fresh = await createTask(app, { title: original.title });
    const next = await createTask(app, { title: target.title });
    expect([fresh.id, fresh.version, next.id]).toEqual([original.id, original.version, target.id]);
    const save = (creationId?: string | null, link?: string) => app.request(url + fresh.id, jsonPatch({
      version: original.version, creationId, title: 'Edited',
      prerequisiteIds: [target.id], prerequisiteCreations: [{ id: target.id, creationId: link }],
    }));
    expect((await save(original.creationId, target.creationId)).status).toBe(409);
    expect((await save(null, next.creationId)).status).toBe(409);
    expect((await save(fresh.creationId, target.creationId)).status).toBe(400);
    expect(await (await app.request(url + fresh.id)).json()).toMatchObject({ title: 'Draft', version: 1 });
    const result = await save(fresh.creationId, next.creationId);
    expect(result.status).toBe(200);
    const saved = await result.json();
    expect(saved).toMatchObject({ prerequisiteIds: [next.id], creationId: fresh.creationId, version: 2 });
    expect(saved).not.toHaveProperty('prerequisiteCreations');
  });

  it('validates ids on create and update, preserves version guards and computes counts across filters', async () => {
    const app = await buildApp();
    const url = '/api/kanban/tasks';
    const previous = await createTask(app, { title: 'Research' });
    expect(previous.prerequisiteIds).toBeUndefined();
    const current = await createTask(app, { title: 'Write', prerequisiteIds: [previous.id] });
    expect(current.prerequisiteIds).toEqual([previous.id]);
    const request = (id: string, version: number, prerequisiteIds: string[]) =>
      app.request(url + '/' + id, jsonPatch({ version, prerequisiteIds }));
    for (const links of [[current.id], [previous.id, previous.id], ['missing']]) {
      expect((await request(current.id, 1, links)).status).toBe(400);
    }
    expect((await app.request(url, json({ title: 'Impossible', prerequisiteIds: ['missing'] }))).status).toBe(400);
    expect((await request(previous.id, 1, [current.id])).status).toBe(400);
    const page = async () => {
      const res = await app.request(url + '?view=board&q=Write');
      return (await res.json() as { items: Record<string, unknown>[] }).items;
    };
    expect(await page()).toMatchObject([{ id: current.id, unresolvedPrerequisiteCount: 1 }]);
    const update = await app.request(url + '/' + previous.id, jsonPatch({ version: 1, status: 'done' }));
    expect(update.status).toBe(200);
    expect(await page()).toMatchObject([{ id: current.id, unresolvedPrerequisiteCount: 0, version: 1 }]);
    expect((await request(current.id, 1, [])).status).toBe(200);
    expect((await request(current.id, 1, [previous.id])).status).toBe(409);
  });
});

describe('GET /api/kanban/tasks', () => {
  it('shares the parsed revision across pages and proposals, scopes validators, and notices external edits', async () => {
    const app = await buildApp();
    const task = await createTask(app, { title: 'Long card', description: 'x'.repeat(750), labels: ['red', 'blue'] });
    const files = vi.spyOn(fs.promises, 'readFile');
    const url = '/api/kanban/tasks?limit=200&view=board';
    const first = await app.request(url);
    const tag = first.headers.get('ETag')!;
    const revision = first.headers.get('X-Kanban-Revision');
    expect(revision).toBeTruthy();
    const { items } = await first.json() as { items: Array<Record<string, unknown>> };
    expect(items[0]).toMatchObject({ summary: true, descriptionPreview: 'x'.repeat(180) });
    expect(items[0]).not.toHaveProperty('description');
    const conditional = { headers: { 'If-None-Match': tag } };
    const unchanged = await app.request(url, conditional);
    expect(unchanged.status).toBe(304);
    expect(await unchanged.text()).toBe('');
    for (const value of ['*', '"other", ' + tag, tag.replace('W/', '') + ', "other"']) {
      expect((await app.request(url, { headers: { 'If-None-Match': value } })).status).toBe(304);
    }
    expect((await app.request(url + '&offset=1', conditional)).status).toBe(200);
    const filtered = await app.request(url + '&label=red&label=green', conditional);
    expect(await filtered.json()).toMatchObject({ total: 0 });
    const proposals = await app.request('/api/kanban/proposals?status=pending', conditional);
    expect(proposals.status).toBe(200);
    expect(proposals.headers.get('X-Kanban-Revision')).toBe(revision);
    const proposalTag = { headers: { 'If-None-Match': proposals.headers.get('ETag')! } };
    expect((await app.request('/api/kanban/proposals?status=pending', proposalTag)).status).toBe(304);
    expect(files.mock.calls.filter(([file]) => file === path.join(tmpDir, 'tasks.json'))).toHaveLength(1);
    expect(await (await app.request('/api/kanban/tasks/' + task.id)).json()).toMatchObject({ description: 'x'.repeat(750) });
    await overwriteStoredTaskAssignee(task.id, 'agent:changed');
    const external = await app.request(url, conditional);
    expect(external.status).toBe(200);
    expect(await external.json()).toMatchObject({ items: [{ assignee: 'agent:changed' }] });
    await createTask(app, { title: 'Another' });
    expect((await app.request('/api/kanban/proposals?status=pending', proposalTag)).status).toBe(200);
    const afterWrite = await app.request(url, { headers: { 'If-None-Match': external.headers.get('ETag')! } });
    expect(await afterWrite.json()).toMatchObject({ total: 2 });
  });

  it('reuses compressed board and proposal responses, scoped to the original query', async () => {
    const app = new Hono();
    app.use('*', compress());
    app.route('/', await buildApp());
    await createTask(app, { title: 'Verify compressed polling', description: 'x'.repeat(1200) });
    for (const url of ['/api/kanban/tasks?limit=200&view=board', '/api/kanban/proposals?status=pending']) {
      const headers = { 'Accept-Encoding': 'gzip' };
      const first = await app.request(url, { headers });
      const tag = first.headers.get('ETag')!;
      expect(first.status).toBe(200);
      expect(first.headers.get('Content-Encoding')).toBe('gzip');
      expect(tag).toMatch(/^W\//);
      await first.arrayBuffer();
      const conditional = { headers: { ...headers, 'If-None-Match': tag } };
      const unchanged = await app.request(url, conditional);
      expect(unchanged.status).toBe(304);
      expect(await unchanged.text()).toBe('');
      expect(unchanged.headers.get('ETag')).toBe(tag);
      const strong = await app.request(url, { headers: { 'If-None-Match': tag.slice(2) } });
      expect(strong.status).toBe(304);
      expect((await app.request(url + '&offset=1', conditional)).status).toBe(200);
    }
  });

  it('returns empty list', async () => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/tasks');
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body.items).toEqual([]);
    expect(body.total).toBe(0);
    expect(body.hasMore).toBe(false);
  });

  it('returns created tasks', async () => {
    const app = await buildApp();
    await createTask(app, { title: 'A' });
    await createTask(app, { title: 'B' });

    const res = await app.request('/api/kanban/tasks');
    const body = await res.json() as { items: KanbanTask[]; total: number };
    expect(body.total).toBe(2);
    expect(body.items.length).toBe(2);
  });

  it('filters by status query param', async () => {
    const app = await buildApp();
    await createTask(app, { title: 'A', status: 'todo' });
    await createTask(app, { title: 'B', status: 'backlog' });

    const res = await app.request('/api/kanban/tasks?status=todo');
    const body = await res.json() as { items: KanbanTask[]; total: number };
    expect(body.total).toBe(1);
    expect(body.items[0].title).toBe('A');
  });

  it('filters by multiple status values (comma-separated)', async () => {
    const app = await buildApp();
    await createTask(app, { title: 'A', status: 'todo' });
    await createTask(app, { title: 'B', status: 'backlog' });
    await createTask(app, { title: 'C', status: 'done' });

    const res = await app.request('/api/kanban/tasks?status=todo,backlog');
    const body = await res.json() as { items: KanbanTask[]; total: number };
    expect(body.total).toBe(2);
  });

  it('filters by priority', async () => {
    const app = await buildApp();
    await createTask(app, { title: 'Critical', priority: 'critical' });
    await createTask(app, { title: 'Low', priority: 'low' });

    const res = await app.request('/api/kanban/tasks?priority=critical');
    const body = await res.json() as { items: KanbanTask[]; total: number };
    expect(body.total).toBe(1);
    expect(body.items[0].title).toBe('Critical');
  });

  it('filters by assignee', async () => {
    const app = await buildApp();
    await createTask(app, { assignee: 'agent:codex' });
    await createTask(app, { assignee: 'operator' });

    const res = await app.request('/api/kanban/tasks?assignee=agent:codex');
    const body = await res.json() as { items: KanbanTask[]; total: number };
    expect(body.total).toBe(1);
  });

  it('filters by label', async () => {
    const app = await buildApp();
    await createTask(app, { labels: ['bug'] });
    await createTask(app, { labels: ['feature'] });

    const res = await app.request('/api/kanban/tasks?label=bug');
    const body = await res.json() as { items: KanbanTask[]; total: number };
    expect(body.total).toBe(1);
  });

  it('searches by q (title/description/labels)', async () => {
    const app = await buildApp();
    await createTask(app, { title: 'Fix login page' });
    await createTask(app, { title: 'Update docs', description: 'Login flow documentation' });
    await createTask(app, { title: 'Unrelated' });

    const res = await app.request('/api/kanban/tasks?q=login');
    const body = await res.json() as { items: KanbanTask[]; total: number };
    expect(body.total).toBe(2);
  });

  it('paginates with limit and offset', async () => {
    const app = await buildApp();
    for (let i = 0; i < 5; i++) await createTask(app, { title: `Task ${i}` });

    const res = await app.request('/api/kanban/tasks?limit=2&offset=0');
    const body = await res.json() as { items: KanbanTask[]; total: number; hasMore: boolean };
    expect(body.items.length).toBe(2);
    expect(body.total).toBe(5);
    expect(body.hasMore).toBe(true);
  });
});

// ── GET /api/kanban/tasks/:id ───────────────────────────────────────

describe('GET /api/kanban/tasks/:id', () => {
  it('returns a task by path param id', async () => {
    const app = await buildApp();
    const task = await createTask(app, { title: 'Route lookup task' });

    const res = await app.request(`/api/kanban/tasks/${task.id}`);
    expect(res.status).toBe(200);
    const body = await res.json() as KanbanTask;
    expect(body.id).toBe(task.id);
    expect(body.title).toBe('Route lookup task');
  });

  it('returns 404 for missing task id', async () => {
    const app = await buildApp();

    const res = await app.request('/api/kanban/tasks/missing');
    expect(res.status).toBe(404);
    const body = await res.json() as { error: string };
    expect(body.error).toBe('not_found');
  });

  it('returns 500 when getTask throws a non-not-found error', async () => {
    const app = await buildApp();
    const storeModule = await import('../lib/kanban-store.js');
    const store = storeModule.getKanbanStore();
    vi.spyOn(store, 'getTask').mockRejectedValueOnce(new Error('boom'));

    const res = await app.request('/api/kanban/tasks/exploded');
    expect(res.status).toBe(500);
    expect(await res.text()).toContain('Internal Server Error');
  });
});

// ── POST /api/kanban/tasks ───────────────────────────────────────────

describe('POST /api/kanban/tasks', () => {
  it('creates a task and returns 201', async () => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/tasks', json({
      title: 'New task',
      createdBy: 'operator',
    }));
    expect(res.status).toBe(201);

    const task = await res.json() as KanbanTask;
    expect(task.title).toBe('New task');
    expect(task.id).toBeTruthy();
    expect(task.status).toBe('todo');
    expect(task.priority).toBe('normal');
    expect(task.version).toBe(1);
  });

  it('returns 400 for missing title', async () => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/tasks', json({
      createdBy: 'operator',
    }));
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string };
    expect(body.error).toBe('validation_error');
  });

  it('returns 400 for empty title', async () => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/tasks', json({
      title: '',
      createdBy: 'operator',
    }));
    expect(res.status).toBe(400);
  });

  it('returns 400 for title exceeding max length', async () => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/tasks', json({
      title: 'x'.repeat(501),
      createdBy: 'operator',
    }));
    expect(res.status).toBe(400);
  });

  it('returns 400 for invalid JSON body', async () => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/tasks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not json',
    });
    expect(res.status).toBe(400);
  });

  it('accepts agent actor', async () => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/tasks', json({
      title: 'Agent task',
      createdBy: 'agent:codex',
    }));
    expect(res.status).toBe(201);
    const task = await res.json() as KanbanTask;
    expect(task.createdBy).toBe('agent:codex');
  });

  it('canonicalizes assignee in the response', async () => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/tasks', json({
      title: 'Assigned task',
      createdBy: 'operator',
      assignee: 'agent:designer:main',
    }));
    expect(res.status).toBe(201);
    const task = await res.json() as KanbanTask;
    expect(task.assignee).toBe('agent:designer');
  });

  it('returns 400 for invalid root assignee', async () => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/tasks', json({
      title: 'Bad assignee',
      createdBy: 'operator',
      assignee: 'agent:main',
    }));
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string; details: string };
    expect(body.error).toBe('validation_error');
    expect(body.details).toBe('Invalid Kanban assignee: agent:main');
  });

  it('returns 400 for invalid status', async () => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/tasks', json({
      title: 'Task',
      createdBy: 'operator',
      status: 'invalid-status',
    }));
    expect(res.status).toBe(400);
  });

  it('accepts a configured custom status', async () => {
    const app = await buildApp();
    const cfgRes = await app.request('/api/kanban/config', jsonPut({
      columns: [
        { key: 'backlog', title: 'Backlog', visible: true },
        { key: 'todo', title: 'To Do', visible: true },
        { key: 'in-progress', title: 'In Progress', visible: true },
        { key: 'review', title: 'Review', visible: true },
        { key: 'blocked', title: 'Blocked', visible: true },
        { key: 'done', title: 'Done', visible: true },
      ],
    }));
    expect(cfgRes.status).toBe(200);

    const res = await app.request('/api/kanban/tasks', json({
      title: 'Blocked task',
      createdBy: 'operator',
      status: 'blocked',
    }));
    expect(res.status).toBe(201);
    const body = await res.json() as KanbanTask;
    expect(body.status).toBe('blocked');
  });

  it('returns 400 for invalid priority', async () => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/tasks', json({
      title: 'Task',
      createdBy: 'operator',
      priority: 'ultra',
    }));
    expect(res.status).toBe(400);
  });
});

// ── PATCH /api/kanban/tasks/:id ──────────────────────────────────────

describe('PATCH /api/kanban/tasks/:id', () => {
  it('updates a task', async () => {
    const app = await buildApp();
    const task = await createTask(app);

    const res = await app.request(`/api/kanban/tasks/${task.id}`, jsonPatch({
      version: 1,
      title: 'Updated',
      priority: 'high',
    }));
    expect(res.status).toBe(200);
    const updated = await res.json() as KanbanTask;
    expect(updated.title).toBe('Updated');
    expect(updated.priority).toBe('high');
    expect(updated.version).toBe(2);
  });

  it('returns 409 on version conflict', async () => {
    const app = await buildApp();
    const task = await createTask(app);

    // Update to bump version
    await app.request(`/api/kanban/tasks/${task.id}`, jsonPatch({
      version: 1,
      title: 'V2',
    }));

    // Try with stale version
    const res = await app.request(`/api/kanban/tasks/${task.id}`, jsonPatch({
      version: 1,
      title: 'Stale',
    }));
    expect(res.status).toBe(409);
    const body = await res.json() as { error: string; serverVersion: number; latest: KanbanTask };
    expect(body.error).toBe('version_conflict');
    expect(body.serverVersion).toBe(2);
    expect(body.latest.title).toBe('V2');
  });

  it('returns 404 for missing task', async () => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/tasks/nonexistent', jsonPatch({
      version: 1,
      title: 'X',
    }));
    expect(res.status).toBe(404);
    const body = await res.json() as { error: string };
    expect(body.error).toBe('not_found');
  });

  it('returns 400 for missing version', async () => {
    const app = await buildApp();
    const task = await createTask(app);
    const res = await app.request(`/api/kanban/tasks/${task.id}`, jsonPatch({
      title: 'No version',
    }));
    expect(res.status).toBe(400);
  });

  it('returns 400 for invalid JSON', async () => {
    const app = await buildApp();
    const task = await createTask(app);
    const res = await app.request(`/api/kanban/tasks/${task.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: '{bad',
    });
    expect(res.status).toBe(400);
  });

  it('ignores client attempts to patch server-owned run fields', async () => {
    const app = await buildApp();
    const task = await createTask(app);

    const res = await app.request(`/api/kanban/tasks/${task.id}`, jsonPatch({
      version: task.version,
      title: 'Updated',
      run: {
        sessionKey: 'malicious-run',
        startedAt: Date.now(),
        status: 'done',
      },
    }));
    expect(res.status).toBe(200);
    const updated = await res.json() as KanbanTask;
    expect(updated.title).toBe('Updated');
    expect(updated.run).toBeUndefined();

    const listRes = await app.request('/api/kanban/tasks');
    const body = await listRes.json() as { items: KanbanTask[] };
    const fresh = body.items.find((item) => item.id === task.id);
    expect(fresh?.run).toBeUndefined();
  });

  it('keeps the sent-back result on a feedback entry a client resends', async () => {
    const app = await buildApp();
    const task = await createTask(app);

    const res = await app.request(`/api/kanban/tasks/${task.id}`, jsonPatch({
      version: task.version,
      feedback: [{ at: 1, by: 'operator', note: 'Try again', result: 'Draft of the result' }],
    }));
    expect(res.status).toBe(200);
    const updated = await res.json() as KanbanTask;
    expect(updated.feedback).toEqual([
      { at: 1, by: 'operator', note: 'Try again', result: 'Draft of the result' },
    ]);

    // The longest a reject stores is accepted again; a longer one is refused
    const longest = `${'x'.repeat(4_000)}\n\n[truncated]`;
    const roundTrip = await app.request(`/api/kanban/tasks/${task.id}`, jsonPatch({
      version: updated.version,
      feedback: [{ at: 1, by: 'operator', note: 'Try again', result: longest }],
    }));
    expect(roundTrip.status).toBe(200);
    expect((await roundTrip.json() as KanbanTask).feedback[0].result).toBe(longest);

    const tooLong = await app.request(`/api/kanban/tasks/${task.id}`, jsonPatch({
      version: updated.version + 1,
      feedback: [{ at: 1, by: 'operator', note: 'Try again', result: `${longest}x` }],
    }));
    expect(tooLong.status).toBe(400);
  });

  it('canonicalizes assignee in the response', async () => {
    const app = await buildApp();
    const task = await createTask(app, { assignee: 'agent:codex' });

    const res = await app.request(`/api/kanban/tasks/${task.id}`, jsonPatch({
      version: task.version,
      assignee: 'agent:designer:subagent:child',
    }));
    expect(res.status).toBe(200);
    const updated = await res.json() as KanbanTask;
    expect(updated.assignee).toBe('agent:designer');
  });
});

// ── DELETE /api/kanban/tasks/:id ─────────────────────────────────────

describe('DELETE /api/kanban/tasks/:id', () => {
  it('deletes a task', async () => {
    const app = await buildApp();
    const task = await createTask(app);

    const res = await app.request(`/api/kanban/tasks/${task.id}`, { method: 'DELETE' });
    expect(res.status).toBe(200);

    // Verify gone
    const listRes = await app.request('/api/kanban/tasks');
    const body = await listRes.json() as { total: number };
    expect(body.total).toBe(0);
  });

  it('returns 404 for missing task', async () => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/tasks/missing', { method: 'DELETE' });
    expect(res.status).toBe(404);
  });

  it('keeps a task that changed since the version it was deleted at', async () => {
    const app = await buildApp();
    const task = await createTask(app);
    const changed = await (await app.request(`/api/kanban/tasks/${task.id}`, jsonPatch({ version: task.version, priority: 'high' }))).json() as KanbanTask;

    const late = await app.request(`/api/kanban/tasks/${task.id}?version=${task.version}`, { method: 'DELETE' });
    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({ error: 'version_conflict', serverVersion: changed.version, latest: { id: task.id, priority: 'high' } });
    expect((await app.request(`/api/kanban/tasks/${task.id}`)).status).toBe(200);

    expect((await app.request(`/api/kanban/tasks/${task.id}?version=soon`, { method: 'DELETE' })).status).toBe(400);
    expect((await app.request(`/api/kanban/tasks/${task.id}?version=${changed.version}`, { method: 'DELETE' })).status).toBe(200);
    expect((await app.request(`/api/kanban/tasks/${task.id}`)).status).toBe(404);
  });
});

// ── POST /api/kanban/tasks/:id/reorder ───────────────────────────────

describe('POST /api/kanban/tasks/:id/reorder', () => {
  it('resolves a filtered insertion against a visible neighbour in the full column', async () => {
    const app = await buildApp();
    const hidden = await createTask(app, { title: 'Hidden', status: 'todo' });
    const visible = await createTask(app, { title: 'Match 1', status: 'todo' });
    const moved = await createTask(app, { title: 'Match 2', status: 'backlog' });
    const conflict = await app.request(`/api/kanban/tasks/${moved.id}/reorder`, json({
      version: moved.version, targetStatus: 'todo', targetIndex: 0, anchor: { side: 'before', id: 'missing' },
    }));
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: 'anchor_changed' });
    const res = await app.request(`/api/kanban/tasks/${moved.id}/reorder`, json({
      version: moved.version, targetStatus: 'todo', targetIndex: 0, anchor: { side: 'before', id: visible.id },
    }));
    expect(res.status).toBe(200);
    const { items } = await (await app.request('/api/kanban/tasks?status=todo')).json() as { items: KanbanTask[] };
    expect(items.map(t => t.id)).toEqual([hidden.id, moved.id, visible.id]);
    expect(items.map(t => t.columnOrder)).toEqual([0, 1, 2]);
  });

  it('reorders a task within the same column', async () => {
    const app = await buildApp();
    await createTask(app, { title: 'A' });
    await createTask(app, { title: 'B' });
    const t3 = await createTask(app, { title: 'C' });

    // Move C to top
    const res = await app.request(`/api/kanban/tasks/${t3.id}/reorder`, json({
      version: t3.version,
      targetStatus: 'todo',
      targetIndex: 0,
    }));
    expect(res.status).toBe(200);
    const body = await res.json() as KanbanTask;
    expect(body.columnOrder).toBe(0);
    expect(body.version).toBe(2);
  });

  it('moves task to a different column', async () => {
    const app = await buildApp({ executionMode: 'fallback' });
    const task = await createTask(app, { status: 'todo', assignee: 'agent:reviewer' });

    const res = await app.request(`/api/kanban/tasks/${task.id}/reorder`, json({
      version: task.version,
      targetStatus: 'in-progress',
      targetIndex: 0,
    }));
    expect(res.status).toBe(200);
    const body = await res.json() as KanbanTask;
    expect(body.status).toBe('in-progress');
  });

  it('returns 409 on version conflict', async () => {
    const app = await buildApp();
    const task = await createTask(app);
    await app.request(`/api/kanban/tasks/${task.id}`, jsonPatch({
      version: 1,
      title: 'V2',
    }));

    const res = await app.request(`/api/kanban/tasks/${task.id}/reorder`, json({
      version: 1,
      targetStatus: 'backlog',
      targetIndex: 0,
    }));
    expect(res.status).toBe(409);
  });

  it('returns 404 for missing task', async () => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/tasks/missing/reorder', json({
      version: 1,
      targetStatus: 'todo',
      targetIndex: 0,
    }));
    expect(res.status).toBe(404);
  });

  it('returns 400 for invalid body', async () => {
    const app = await buildApp();
    const task = await createTask(app);

    const res = await app.request(`/api/kanban/tasks/${task.id}/reorder`, json({
      version: task.version,
      targetStatus: 'invalid',
      targetIndex: 0,
    }));
    expect(res.status).toBe(400);
  });

  it('reorders into a configured custom status', async () => {
    const app = await buildApp();
    const cfgRes = await app.request('/api/kanban/config', jsonPut({
      columns: [
        { key: 'backlog', title: 'Backlog', visible: true },
        { key: 'todo', title: 'To Do', visible: true },
        { key: 'in-progress', title: 'In Progress', visible: true },
        { key: 'review', title: 'Review', visible: true },
        { key: 'blocked', title: 'Blocked', visible: true },
        { key: 'done', title: 'Done', visible: true },
      ],
    }));
    expect(cfgRes.status).toBe(200);

    const task = await createTask(app, { status: 'todo' });
    const res = await app.request(`/api/kanban/tasks/${task.id}/reorder`, json({
      version: task.version,
      targetStatus: 'blocked',
      targetIndex: 0,
    }));
    expect(res.status).toBe(200);
    const body = await res.json() as KanbanTask;
    expect(body.status).toBe('blocked');
  });

  it('returns 400 for missing version', async () => {
    const app = await buildApp();
    const task = await createTask(app);

    const res = await app.request(`/api/kanban/tasks/${task.id}/reorder`, json({
      targetStatus: 'todo',
      targetIndex: 0,
    }));
    expect(res.status).toBe(400);
  });
});

// ── GET /api/kanban/config ───────────────────────────────────────────

describe('GET /api/kanban/config', () => {
  it('returns default config', async () => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/config');
    expect(res.status).toBe(200);
    const cfg = await res.json() as Record<string, unknown>;
    expect(cfg.proposalPolicy).toBe('confirm');
    expect(cfg.defaults).toEqual({ status: 'todo', priority: 'normal' });
  });
});

// ── PUT /api/kanban/config ───────────────────────────────────────────

describe('PUT /api/kanban/config', () => {
  it('updates config', async () => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/config', jsonPut({
      proposalPolicy: 'auto',
      defaultModel: 'claude-sonnet-4-6',
    }));
    expect(res.status).toBe(200);
    const cfg = await res.json() as Record<string, unknown>;
    expect(cfg.proposalPolicy).toBe('auto');
    expect(cfg.defaultModel).toBe('claude-sonnet-4-6');
  });

  it('returns 400 for invalid config', async () => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/config', jsonPut({
      proposalPolicy: 'invalid',
    }));
    expect(res.status).toBe(400);
  });

  it('returns 400 for invalid JSON', async () => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: 'bad json',
    });
    expect(res.status).toBe(400);
  });

  it('persists config across requests', async () => {
    const app = await buildApp();
    await app.request('/api/kanban/config', jsonPut({ proposalPolicy: 'auto' }));

    const res = await app.request('/api/kanban/config');
    const cfg = await res.json() as Record<string, unknown>;
    expect(cfg.proposalPolicy).toBe('auto');
  });

  it('returns 400 when config removes a status used by existing tasks', async () => {
    const app = await buildApp();
    const cfgRes = await app.request('/api/kanban/config', jsonPut({
      columns: [
        { key: 'backlog', title: 'Backlog', visible: true },
        { key: 'todo', title: 'To Do', visible: true },
        { key: 'in-progress', title: 'In Progress', visible: true },
        { key: 'review', title: 'Review', visible: true },
        { key: 'blocked', title: 'Blocked', visible: true },
        { key: 'done', title: 'Done', visible: true },
        { key: 'cancelled', title: 'Cancelled', visible: false },
      ],
    }));
    expect(cfgRes.status).toBe(200);
    await createTask(app, { status: 'blocked' });

    const res = await app.request('/api/kanban/config', jsonPut({
      columns: [
        { key: 'backlog', title: 'Backlog', visible: true },
        { key: 'todo', title: 'To Do', visible: true },
        { key: 'in-progress', title: 'In Progress', visible: true },
        { key: 'review', title: 'Review', visible: true },
        { key: 'done', title: 'Done', visible: true },
        { key: 'cancelled', title: 'Cancelled', visible: false },
      ],
    }));
    expect(res.status).toBe(400);
  });
});

// ── POST /api/kanban/tasks/:id/execute ───────────────────────────────

describe('POST /api/kanban/tasks/:id/execute', () => {
  it.each([
    ['hermes', undefined, 'main'], ['custom', 'operator', 'desk'], ['main', undefined, undefined],
    ['reviewer', undefined, 'work-inbox'],
  ])('uses and stores the advertised %s parent for unassigned or operator work', async (agent, assignee, mainKey) => {
    const parentSessionKey = `agent:${agent}:${mainKey ?? 'main'}`;
    const app = await buildApp({ gatewayRpcMock: async method => method === 'agents.list'
      ? { defaultId: agent, mainKey, agents: [{ id: agent }] }
      : { sessions: [{ key: 'agent:main:main' }, { key: parentSessionKey }] } });
    const task = await createTask(app, { assignee, status: 'todo' });
    const response = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({ version: task.version }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ run: { parentSessionKey } });
    const { launchKanbanFallbackSubagentViaRpc } = await import('../lib/kanban-subagent-fallback.js');
    expect(launchKanbanFallbackSubagentViaRpc).toHaveBeenCalledWith(expect.objectContaining({ parentSessionKey }));
  });

  it('keeps the main root for a legacy unknown method response and rejects a reused slug', async () => {
    const app = await buildApp({ gatewayRpcMock: async method => {
      if (method === 'agents.list') throw new Error('unknown method: agents.list');
      return { sessions: [{ key: 'agent:main:main' }] };
    } });
    const task = await createTask(app, { status: 'todo' });
    const execute = (creationId: string | null) => app.request(`/api/kanban/tasks/${task.id}/execute`, json({ version: task.version, creationId }));
    expect((await execute(null)).status).toBe(409);
    expect(await (await execute(task.creationId!)).json()).toMatchObject({ run: { parentSessionKey: 'agent:main:main' } });
  });

  it.each([
    { agents: [{ id: 'a' }, { id: 'b' }] },
    { defaultId: 'main', mainKey: 'subagent:child' },
    { defaultId: 'main', mainKey: '' },
  ])('requires a selection when the gateway advertises no usable root: %j', async roster => {
    const app = await buildApp({ gatewayRpcMock: async () => roster });
    const task = await createTask(app, { status: 'todo' });
    const response = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ details: expect.stringContaining('Choose an assignee') });
    const { launchKanbanFallbackSubagentViaRpc } = await import('../lib/kanban-subagent-fallback.js');
    expect(launchKanbanFallbackSubagentViaRpc).not.toHaveBeenCalled();
  });

  it('refuses stale execution both before and during the parent lookup', async () => {
    const app: Hono = await buildApp({ gatewayRpcMock: async method => {
      if (method === 'sessions.list') {
        await app.request(`/api/kanban/tasks/${task.id}`, jsonPatch({ version: task.version, title: 'Edited' }));
      }
      return { sessions: [{ key: 'agent:reviewer:main' }] };
    } });
    const task = await createTask(app, { status: 'todo', assignee: 'agent:reviewer' });
    const execute = () => app.request(`/api/kanban/tasks/${task.id}/execute`, json({ version: task.version }));
    expect((await execute()).status).toBe(409);
    expect((await execute()).status).toBe(409);
    const { launchKanbanFallbackSubagentViaRpc } = await import('../lib/kanban-subagent-fallback.js');
    expect(launchKanbanFallbackSubagentViaRpc).not.toHaveBeenCalled();
  });

  it('routes assigned execution through the owning root session with a 1-week preflight lookup', async () => {
    const invokeGatewayToolMock = vi.fn(async () => ({ sessionKey: 'agent:main:subagent:unexpected' }));
    const launchMock = vi.fn(async ({ label, parentSessionKey }: { label: string; parentSessionKey: string }) => ({
      sessionKey: buildMockRootSessionKey(label),
      parentSessionKey,
      knownSessionKeysBefore: [parentSessionKey],
      runId: 'run-assigned-1',
    }));
    vi.doMock('../lib/kanban-subagent-fallback.js', () => ({
      buildKanbanFallbackRunKey: buildMockRootSessionKey,
      resolveKanbanFallbackParentSessionKey: vi.fn((assignee?: string) => {
        if (!assignee || assignee === 'operator') return null;
        const match = assignee.match(/^agent:([^:]+)/);
        if (!match || match[1] === 'main') return null;
        return `agent:${match[1]}:main`;
      }),
      launchKanbanFallbackSubagentViaRpc: launchMock,
    }));

    const gatewayRpcMock: GatewayRpcMock = vi.fn(async (method) => {
      if (method === 'sessions.list') {
        return { sessions: [{ sessionKey: 'agent:reviewer:main' }] };
      }
      return {};
    });

    const app = await buildApp({ invokeGatewayToolMock, gatewayRpcMock, executionMode: 'primary' });
    const task = await createTask(app, { status: 'todo', assignee: 'agent:reviewer' });

    const res = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    expect(res.status).toBe(200);
    const body = await res.json() as KanbanTask;
    expect(body.status).toBe('in-progress');
    expect(body.run?.sessionKey).toMatch(/^kanban-root:/);

    expect(invokeGatewayToolMock).not.toHaveBeenCalledWith('sessions_spawn', expect.anything());
    expect(gatewayRpcMock).toHaveBeenCalledWith('sessions.list', {
      activeMinutes: 7 * 24 * 60,
      limit: 1000,
    });
    expect(launchMock).toHaveBeenCalledWith(expect.objectContaining({
      parentSessionKey: 'agent:reviewer:main',
    }));
  });

  it('resolves a legacy stored assignee to the owning root session', async () => {
    const launchMock = vi.fn(async ({ label, parentSessionKey }: { label: string; parentSessionKey: string }) => ({
      sessionKey: buildMockRootSessionKey(label),
      parentSessionKey,
      knownSessionKeysBefore: [parentSessionKey],
      runId: 'run-legacy-assignee',
    }));
    vi.doMock('../lib/kanban-subagent-fallback.js', () => ({
      buildKanbanFallbackRunKey: buildMockRootSessionKey,
      resolveKanbanFallbackParentSessionKey: vi.fn((assignee?: string) => {
        if (!assignee || assignee === 'operator') return null;
        const match = assignee.match(/^agent:([^:]+)/);
        if (!match || match[1] === 'main') return null;
        return `agent:${match[1]}:main`;
      }),
      launchKanbanFallbackSubagentViaRpc: launchMock,
    }));

    const gatewayRpcMock: GatewayRpcMock = vi.fn(async (method) => {
      if (method === 'sessions.list') {
        return { sessions: [{ sessionKey: 'agent:reviewer:main' }] };
      }
      return {};
    });

    const app = await buildApp({ gatewayRpcMock, executionMode: 'primary' });
    const task = await createTask(app, { status: 'todo', assignee: 'agent:codex' });
    await overwriteStoredTaskAssignee(task.id, 'agent:reviewer:subagent:child');

    const res = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    expect(res.status).toBe(200);

    expect(launchMock).toHaveBeenCalledWith(expect.objectContaining({
      parentSessionKey: 'agent:reviewer:main',
    }));
  });

  it('prefers execute-time overrides over stored task settings for assigned runs', async () => {
    const launchMock = vi.fn(async ({ label, parentSessionKey, model, thinking }: {
      label: string;
      parentSessionKey: string;
      model?: string;
      thinking?: string;
    }) => ({
      sessionKey: buildMockRootSessionKey(label),
      parentSessionKey,
      knownSessionKeysBefore: [parentSessionKey],
      runId: 'run-assigned-override',
      model,
      thinking,
    }));
    vi.doMock('../lib/kanban-subagent-fallback.js', () => ({
      buildKanbanFallbackRunKey: buildMockRootSessionKey,
      resolveKanbanFallbackParentSessionKey: vi.fn((assignee?: string) => {
        if (!assignee || assignee === 'operator') return null;
        const match = assignee.match(/^agent:([^:]+)/);
        if (!match || match[1] === 'main') return null;
        return `agent:${match[1]}:main`;
      }),
      launchKanbanFallbackSubagentViaRpc: launchMock,
    }));

    const gatewayRpcMock: GatewayRpcMock = vi.fn(async (method) => {
      if (method === 'sessions.list') {
        return { sessions: [{ sessionKey: 'agent:reviewer:main' }] };
      }
      return {};
    });

    const app = await buildApp({ gatewayRpcMock, executionMode: 'primary' });
    const task = await createTask(app, {
      status: 'todo',
      assignee: 'agent:reviewer',
      model: 'stored-model',
      thinking: 'low',
    });

    const res = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({
      model: 'override-model',
      thinking: 'high',
    }));
    expect(res.status).toBe(200);
    const body = await res.json() as KanbanTask;
    expect(body.model).toBe('override-model');
    expect(body.thinking).toBe('high');

    expect(launchMock).toHaveBeenCalledWith(expect.objectContaining({
      model: 'override-model',
      thinking: 'high',
      parentSessionKey: 'agent:reviewer:main',
    }));
  });

  it('waits for pending spawn bookkeeping during cleanup', async () => {
    let releaseAttachRunIdentifiers: (() => void) | undefined;
    const attachRunIdentifiersBlocked = new Promise<void>((resolve) => {
      releaseAttachRunIdentifiers = resolve;
    });

    vi.doMock('../lib/kanban-subagent-fallback.js', () => ({
      buildKanbanFallbackRunKey: buildMockRootSessionKey,
      launchKanbanFallbackSubagentViaRpc: vi.fn(async ({ label, parentSessionKey }: { label: string; parentSessionKey: string }) => ({
        sessionKey: buildMockRootSessionKey(label),
        parentSessionKey,
        childSessionKey: 'agent:main:subagent:new-child',
        knownSessionKeysBefore: [parentSessionKey],
      })),
    }));
    const app = await buildApp();

    const storeModule = await import('../lib/kanban-store.js');
    const store = storeModule.getKanbanStore();
    const originalAttachRunIdentifiers = store.attachRunIdentifiers.bind(store);
    vi.spyOn(store, 'attachRunIdentifiers').mockImplementation(async (...args) => {
      await attachRunIdentifiersBlocked;
      return originalAttachRunIdentifiers(...args);
    });

    const task = await createTask(app, { status: 'todo' });
    const res = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    expect(res.status).toBe(200);

    const mod = await import('./kanban.js');
    let cleanupResolved = false;
    const cleanupPromise = Promise.resolve(mod.cleanupKanbanPollers()).then(() => {
      cleanupResolved = true;
    });

    await Promise.resolve();
    expect(cleanupResolved).toBe(false);

    releaseAttachRunIdentifiers?.();
    await cleanupPromise;

    const tasksRes = await app.request('/api/kanban/tasks');
    const tasks = await tasksRes.json() as { items: KanbanTask[] };
    const updated = tasks.items.find((item) => item.id === task.id);
    expect(updated?.run?.childSessionKey).toBe('agent:main:subagent:new-child');
  });

  it('executes a todo task', async () => {
    const app = await buildApp();
    const task = await createTask(app, { status: 'todo' });

    const res = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    expect(res.status).toBe(200);
    const body = await res.json() as KanbanTask;
    expect(body.status).toBe('in-progress');
    expect(body.run).toBeDefined();
    expect(body.run!.status).toBe('running');
    expect(body.run!.sessionKey).toBeTruthy();
    expect(body.version).toBe(2);
  });

  it('executes a backlog task', async () => {
    const app = await buildApp();
    const task = await createTask(app, { status: 'backlog' });

    const res = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    expect(res.status).toBe(200);
    const body = await res.json() as KanbanTask;
    expect(body.status).toBe('in-progress');
  });

  it('accepts empty body', async () => {
    const app = await buildApp();
    const task = await createTask(app, { status: 'todo' });

    const res = await app.request(`/api/kanban/tasks/${task.id}/execute`, {
      method: 'POST',
    });
    expect(res.status).toBe(200);
  });

  it('applies model and thinking overrides', async () => {
    const app = await buildApp();
    const task = await createTask(app, { status: 'todo' });

    const res = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({
      model: 'claude-opus',
      thinking: 'high',
    }));
    expect(res.status).toBe(200);
    const body = await res.json() as KanbanTask;
    expect(body.model).toBe('claude-opus');
    expect(body.thinking).toBe('high');
  });

  it('launches assigned tasks with low thinking when nothing usable is configured', async () => {
    let launchArgs: { model?: string; thinking?: string } | undefined;

    vi.doMock('../lib/kanban-subagent-fallback.js', () => ({
      buildKanbanFallbackRunKey: buildMockRootSessionKey,
      resolveKanbanFallbackParentSessionKey: vi.fn(() => 'agent:reviewer:main'),
      launchKanbanFallbackSubagentViaRpc: vi.fn(async ({ label, parentSessionKey, model, thinking }: {
        label: string;
        parentSessionKey: string;
        model?: string;
        thinking?: string;
      }) => {
        launchArgs = { model, thinking };
        return {
          sessionKey: buildMockRootSessionKey(label),
          parentSessionKey,
          knownSessionKeysBefore: [parentSessionKey],
          runId: 'run-123',
        };
      }),
    }));

    const app = await buildApp({ executionMode: 'fallback' });
    const task = await createTask(app, { status: 'todo', assignee: 'agent:reviewer' });

    const res = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    expect(res.status).toBe(200);
    const body = await res.json() as KanbanTask;

    expect(body.thinking).toBeUndefined();
    expect(launchArgs?.thinking).toBe('low');
  });

  it.each(['off', 'OFF', ' '])('launches with low thinking when the board says %j, which some models refuse', async (defaultThinking) => {
    const launch = vi.fn(async ({ label, parentSessionKey }: { label: string; parentSessionKey: string; thinking?: string }) => ({
      sessionKey: buildMockRootSessionKey(label),
      parentSessionKey,
      knownSessionKeysBefore: [parentSessionKey],
      runId: 'run-123',
    }));
    vi.doMock('../lib/kanban-subagent-fallback.js', () => ({
      buildKanbanFallbackRunKey: buildMockRootSessionKey,
      resolveKanbanFallbackParentSessionKey: vi.fn(() => 'agent:reviewer:main'),
      launchKanbanFallbackSubagentViaRpc: launch,
    }));

    const app = await buildApp({ executionMode: 'fallback' });
    await app.request('/api/kanban/config', jsonPut({ defaultThinking }));
    const task = await createTask(app, { status: 'todo', assignee: 'agent:reviewer' });
    expect((await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}))).status).toBe(200);

    expect(launch.mock.calls[0]![0].thinking).toBe('low');
  });

  it('preserves configured board thinking for assigned launches', async () => {
    let launchArgs: { model?: string; thinking?: string } | undefined;

    vi.doMock('../lib/kanban-subagent-fallback.js', () => ({
      buildKanbanFallbackRunKey: buildMockRootSessionKey,
      resolveKanbanFallbackParentSessionKey: vi.fn(() => 'agent:reviewer:main'),
      launchKanbanFallbackSubagentViaRpc: vi.fn(async ({ label, parentSessionKey, model, thinking }: {
        label: string;
        parentSessionKey: string;
        model?: string;
        thinking?: string;
      }) => {
        launchArgs = { model, thinking };
        return {
          sessionKey: buildMockRootSessionKey(label),
          parentSessionKey,
          knownSessionKeysBefore: [parentSessionKey],
          runId: 'run-123',
        };
      }),
    }));

    const app = await buildApp({ executionMode: 'fallback' });
    await app.request('/api/kanban/config', jsonPut({ defaultThinking: 'high' }));
    const task = await createTask(app, { status: 'todo', assignee: 'agent:reviewer' });

    const res = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    expect(res.status).toBe(200);
    expect(launchArgs?.thinking).toBe('high');
  });

  it('rejects duplicate execution of already-running task', async () => {
    const app = await buildApp();
    const task = await createTask(app, { status: 'todo' });

    const res1 = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    expect(res1.status).toBe(200);

    const res2 = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    expect(res2.status).toBe(409);
  });

  it('returns 409 for invalid transition (done task)', async () => {
    const app = await buildApp();
    const task = await createTask(app, { status: 'todo' });
    // Move to done
    await app.request(`/api/kanban/tasks/${task.id}`, jsonPatch({
      version: 1,
      status: 'done',
    }));

    const res = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    expect(res.status).toBe(409);
    const body = await res.json() as { error: string; from: string; to: string; details: string };
    expect(body.error).toBe('invalid_transition');
    expect(body.from).toBe('done');
    expect(body.to).toBe('in-progress');
    // The reason the app shows, in the words of the board's own columns
    expect(body.details).toBe('This task is not waiting to run. It is in Done.');
  });

  it('returns 404 for missing task', async () => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/tasks/missing/execute', json({}));
    expect(res.status).toBe(404);
  });

  it('returns 400 for invalid body', async () => {
    const app = await buildApp();
    const task = await createTask(app, { status: 'todo' });
    const res = await app.request(`/api/kanban/tasks/${task.id}/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{bad',
    });
    expect(res.status).toBe(400);
  });

  it('launches via the macOS fallback helper', async () => {
    let rootHelperCalled = false;
    let helperLabel = '';

    vi.doMock('../lib/kanban-subagent-fallback.js', () => ({
      buildKanbanFallbackRunKey: buildMockRootSessionKey,
      resolveKanbanFallbackParentSessionKey: vi.fn(() => 'agent:reviewer:main'),
      launchKanbanFallbackSubagentViaRpc: vi.fn(async ({ label, parentSessionKey }: { label: string; parentSessionKey: string }) => {
        rootHelperCalled = true;
        helperLabel = label;
        return {
          sessionKey: buildMockRootSessionKey(label),
          parentSessionKey,
          knownSessionKeysBefore: [parentSessionKey],
          runId: 'run-123',
        };
      }),
    }));

    const app = await buildApp({ executionMode: 'fallback' });
    const task = await createTask(app, { status: 'todo', assignee: 'agent:reviewer' });

    const res = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    expect(res.status).toBe(200);
    const body = await res.json() as KanbanTask;

    expect(rootHelperCalled).toBe(true);
    expect(body.run?.sessionKey).toBe(`kanban-root:${helperLabel.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}`);
  });

  it('stores the deterministic run correlation key before macOS fallback launch completes', async () => {
    let helperLabel = '';

    vi.doMock('../lib/kanban-subagent-fallback.js', () => ({
      buildKanbanFallbackRunKey: buildMockRootSessionKey,
      resolveKanbanFallbackParentSessionKey: vi.fn(() => 'agent:reviewer:main'),
      launchKanbanFallbackSubagentViaRpc: vi.fn(async ({ label, parentSessionKey }: { label: string; parentSessionKey: string }) => {
        helperLabel = label;
        return {
          sessionKey: buildMockRootSessionKey(label),
          parentSessionKey,
          knownSessionKeysBefore: [parentSessionKey],
          runId: undefined,
        };
      }),
    }));

    const app = await buildApp({ executionMode: 'fallback' });
    const task = await createTask(app, { status: 'todo', title: 'Root session key test', assignee: 'agent:reviewer' });

    const res = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    expect(res.status).toBe(200);
    const body = await res.json() as KanbanTask;

    expect(body.status).toBe('in-progress');
    expect(body.run).toBeDefined();
    expect(body.run!.sessionKey).toBe(`kanban-root:${helperLabel.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}`);
  });

  it('returns in-progress immediately while macOS fallback launch continues in the background', async () => {
    let resolveLaunch: ((value: { sessionKey: string; parentSessionKey: string; knownSessionKeysBefore: string[]; runId?: string }) => void) | undefined;

    vi.doMock('../lib/kanban-subagent-fallback.js', () => ({
      buildKanbanFallbackRunKey: buildMockRootSessionKey,
      resolveKanbanFallbackParentSessionKey: vi.fn(() => 'agent:reviewer:main'),
      launchKanbanFallbackSubagentViaRpc: vi.fn(() => new Promise((resolve) => {
        resolveLaunch = resolve;
      })),
    }));

    const app = await buildApp({ executionMode: 'fallback' });
    const task = await createTask(app, { status: 'todo', title: 'Slow launch test', assignee: 'agent:reviewer' });

    let settled = false;
    const responsePromise = Promise.resolve(app.request(`/api/kanban/tasks/${task.id}/execute`, json({}))).then((response) => {
      settled = true;
      return response;
    });

    const deadline = Date.now() + 250;
    while (!settled && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(settled).toBe(true);

    const res = await responsePromise;
    expect(res.status).toBe(200);
    const body = await res.json() as KanbanTask;
    expect(body.status).toBe('in-progress');
    expect(body.run?.status).toBe('running');
    expect(body.run?.sessionKey).toBeTruthy();

    resolveLaunch?.({ sessionKey: body.run!.sessionKey, parentSessionKey: 'agent:reviewer:main', knownSessionKeysBefore: ['agent:reviewer:main'] });
    await new Promise(resolve => setTimeout(resolve, 20));
  });

  it('attaches child session metadata immediately when fallback launch returns it', async () => {
    const expectedRunId = 'run-xyz-789';
    const expectedChildSessionKey = 'agent:reviewer:subagent:worker-xyz';

    vi.doMock('../lib/kanban-subagent-fallback.js', () => ({
      buildKanbanFallbackRunKey: buildMockRootSessionKey,
      resolveKanbanFallbackParentSessionKey: vi.fn(() => 'agent:reviewer:main'),
      launchKanbanFallbackSubagentViaRpc: vi.fn(async ({ label, parentSessionKey }: { label: string; parentSessionKey: string }) => ({
        sessionKey: buildMockRootSessionKey(label),
        parentSessionKey,
        childSessionKey: expectedChildSessionKey,
        knownSessionKeysBefore: [parentSessionKey],
        runId: expectedRunId,
      })),
    }));

    const app = await buildApp({ executionMode: 'fallback' });
    const task = await createTask(app, { status: 'todo', title: 'RunId attachment test', assignee: 'agent:reviewer' });

    const res = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    expect(res.status).toBe(200);

    // Wait for fire-and-forget to attach launch metadata
    await new Promise(resolve => setTimeout(resolve, 100));

    const refetchRes = await app.request(`/api/kanban/tasks/${task.id}`);
    const latest = await refetchRes.json() as KanbanTask;

    expect(latest.run).toBeDefined();
    expect(latest.run!.runId).toBe(expectedRunId);
    expect(latest.run!.childSessionKey).toBe(expectedChildSessionKey);
  });

  it('marks the run back to todo with Spawn failed error after macOS fallback launch rejection', async () => {
    const errorMessage = 'RPC connection timeout';
    let rejectLaunch: ((reason?: unknown) => void) | undefined;

    vi.doMock('../lib/kanban-subagent-fallback.js', () => ({
      buildKanbanFallbackRunKey: buildMockRootSessionKey,
      resolveKanbanFallbackParentSessionKey: vi.fn(() => 'agent:reviewer:main'),
      launchKanbanFallbackSubagentViaRpc: vi.fn(() => new Promise((_, reject) => {
        rejectLaunch = reject;
      })),
    }));

    const app = await buildApp({ executionMode: 'fallback' });
    const task = await createTask(app, { status: 'todo', title: 'Helper rejection test', assignee: 'agent:reviewer' });

    const res = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    expect(res.status).toBe(200);
    const body = await res.json() as KanbanTask;

    expect(body.status).toBe('in-progress');
    expect(body.run?.status).toBe('running');
    expect(body.run?.sessionKey).toBeTruthy();

    rejectLaunch?.(new Error(errorMessage));
    await new Promise(resolve => setTimeout(resolve, 20));

    const refetchRes = await app.request(`/api/kanban/tasks/${task.id}`);
    const latest = await refetchRes.json() as KanbanTask;
    expect(latest.status).toBe('todo');
    expect(latest.run).toBeDefined();
    expect(latest.run!.status).toBe('error');
    expect(latest.run!.error).toContain('Spawn failed:');
    expect(latest.run!.error).toContain(errorMessage);
  });

  it('routes assigned normal-path execution through the owning root session', async () => {
    const invokeGatewayToolMock = vi.fn(async () => ({ sessionKey: 'agent:main:subagent:unexpected' }));
    const launchMock = vi.fn(async ({ label, parentSessionKey }: { label: string; parentSessionKey: string }) => ({
      sessionKey: buildMockRootSessionKey(label),
      parentSessionKey,
      knownSessionKeysBefore: [parentSessionKey],
      runId: 'run-assigned-primary',
    }));

    vi.doMock('../lib/kanban-subagent-fallback.js', () => ({
      buildKanbanFallbackRunKey: buildMockRootSessionKey,
      resolveKanbanFallbackParentSessionKey: vi.fn((assignee?: string) => {
        if (!assignee || assignee === 'operator') return null;
        const match = assignee.match(/^agent:([^:]+)/);
        if (!match || match[1] === 'main') return null;
        return `agent:${match[1]}:main`;
      }),
      launchKanbanFallbackSubagentViaRpc: launchMock,
    }));

    const gatewayRpcMock = vi.fn(async (method: string) => {
      if (method === 'sessions.list') {
        return { sessions: [{ sessionKey: 'agent:designer:main' }] };
      }
      return {};
    });

    const app = await buildApp({
      executionMode: 'primary',
      invokeGatewayToolMock,
      gatewayRpcMock,
    });
    const task = await createTask(app, { status: 'todo', assignee: 'agent:designer' });

    const res = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    expect(res.status).toBe(200);
    const body = await res.json() as KanbanTask;

    expect(body.status).toBe('in-progress');
    expect(launchMock).toHaveBeenCalledWith(expect.objectContaining({
      parentSessionKey: 'agent:designer:main',
    }));
    expect(gatewayRpcMock).toHaveBeenCalledWith('sessions.list', {
      activeMinutes: 7 * 24 * 60,
      limit: 1000,
    });
    expect(invokeGatewayToolMock).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'operator assignee', assignee: 'operator' },
    { label: 'unassigned task', assignee: undefined },
  ])('launches $label as a child of the main agent root, not through sessions_spawn', async ({ assignee }) => {
    // A sessions_spawn child of Nerve's HTTP caller inherits the /tools/invoke deny list (exec, shell, fs_write, ...)
    const invokeGatewayToolMock = vi.fn(async () => ({ sessionKey: 'agent:main:subagent:spawned-child' }));
    const launchMock = vi.fn(async ({ label, parentSessionKey }: { label: string; parentSessionKey: string }) => ({
      sessionKey: buildMockRootSessionKey(label),
      parentSessionKey,
      knownSessionKeysBefore: [parentSessionKey],
    }));

    vi.doMock('../lib/kanban-subagent-fallback.js', () => ({
      buildKanbanFallbackRunKey: buildMockRootSessionKey,
      launchKanbanFallbackSubagentViaRpc: launchMock,
    }));

    const app = await buildApp({ invokeGatewayToolMock });
    const task = await createTask(app, {
      status: 'todo',
      ...(assignee === undefined ? {} : { assignee }),
    });

    const res = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    expect(res.status).toBe(200);
    const body = await res.json() as KanbanTask;
    expect(body.run?.sessionKey).toMatch(/^kanban-root:kb-test-task-/);

    await waitInRealTime(() => {
      expect(launchMock).toHaveBeenCalledWith(expect.objectContaining({
        parentSessionKey: 'agent:main:main',
        thinking: 'low',
      }));
    });
    expect(invokeGatewayToolMock).not.toHaveBeenCalledWith('sessions_spawn', expect.anything());
  });

  describe('the instructions a run is sent', () => {
    it.each([
      { label: 'an assigned task', assignee: 'agent:reviewer' },
      { label: 'an unassigned task', assignee: undefined },
    ])('sends $label that was sent back the result and the note with its next run', async ({ assignee }) => {
      const launchMock = vi.fn(async ({ label, parentSessionKey }: { label: string; parentSessionKey: string; task: string }) => ({
        sessionKey: buildMockRootSessionKey(label),
        parentSessionKey,
        knownSessionKeysBefore: [parentSessionKey],
      }));
      vi.doMock('../lib/kanban-subagent-fallback.js', () => ({
        buildKanbanFallbackRunKey: buildMockRootSessionKey,
        launchKanbanFallbackSubagentViaRpc: launchMock,
      }));

      const app = await buildApp();
      const task = await createTask(app, {
        status: 'todo',
        title: 'Write a haiku about rain',
        description: 'Three lines.',
        ...(assignee === undefined ? {} : { assignee }),
      });

      const first = await (await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}))).json() as KanbanTask;
      await waitInRealTime(() => expect(launchMock).toHaveBeenCalledTimes(1));
      // A first run is sent what it always was
      expect(launchMock.mock.calls[0][0].task).toBe(
        'You are working on a Kanban task.\n\nTitle: Write a haiku about rain\n\nDescription: Three lines.\n\n'
        + 'Deliver your result as a clear summary of what was done.',
      );

      const completed = await app.request(`/api/kanban/tasks/${task.id}/complete`, json({
        sessionKey: first.run!.sessionKey,
        result: 'Rain on the tin roof',
      }));
      expect(completed.status).toBe(200);
      const rejected = await app.request(`/api/kanban/tasks/${task.id}/reject`, json({ note: 'Make it about snow' }));
      expect(rejected.status).toBe(200);

      const again = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
      expect(again.status).toBe(200);
      await waitInRealTime(() => expect(launchMock).toHaveBeenCalledTimes(2));
      expect(launchMock.mock.calls[1][0].task).toBe([
        'You are working on a Kanban task.',
        'Title: Write a haiku about rain',
        'Description: Three lines.',
        'An earlier run of this task was sent back. Its result was:\n\nRain on the tin roof',
        'Notes from the operator on earlier runs, oldest first:\n- Make it about snow',
        'Deliver your result as a clear summary of what was done.',
      ].join('\n\n'));
    });
  });

  it('fails fast when the main agent root an unassigned task runs under is missing', async () => {
    const gatewayRpcMock = vi.fn(async (method: string) => {
      if (method === 'sessions.list') return { sessions: [{ sessionKey: 'agent:reviewer:main' }] };
      return {};
    });
    const app = await buildApp({ gatewayRpcMock });
    const task = await createTask(app, { status: 'todo' });

    const res = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'invalid_execution_target',
      details: 'Parent agent session not found: agent:main:main',
    });
    expect(gatewayRpcMock).not.toHaveBeenCalledWith('sessions.create', expect.anything());
  });

  it('fails fast when an assigned normal-path root session is missing', async () => {
    const invokeGatewayToolMock = vi.fn(async () => ({ sessionKey: 'agent:main:subagent:unexpected' }));
    const launchMock = vi.fn(async ({ label, parentSessionKey }: { label: string; parentSessionKey: string }) => ({
      sessionKey: buildMockRootSessionKey(label),
      parentSessionKey,
      knownSessionKeysBefore: [parentSessionKey],
    }));

    vi.doMock('../lib/kanban-subagent-fallback.js', () => ({
      buildKanbanFallbackRunKey: buildMockRootSessionKey,
      resolveKanbanFallbackParentSessionKey: vi.fn((assignee?: string) => {
        if (!assignee || assignee === 'operator') return null;
        const match = assignee.match(/^agent:([^:]+)/);
        if (!match || match[1] === 'main') return null;
        return `agent:${match[1]}:main`;
      }),
      launchKanbanFallbackSubagentViaRpc: launchMock,
    }));

    const gatewayRpcMock = vi.fn(async (method: string) => {
      if (method === 'sessions.list') {
        return { sessions: [{ sessionKey: 'agent:reviewer:main' }] };
      }
      return {};
    });

    const app = await buildApp({
      executionMode: 'primary',
      invokeGatewayToolMock,
      gatewayRpcMock,
    });
    const task = await createTask(app, { status: 'todo', assignee: 'agent:designer' });

    const res = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'invalid_execution_target',
      details: 'Parent agent session not found: agent:designer:main',
    });
    expect(launchMock).not.toHaveBeenCalled();
    expect(invokeGatewayToolMock).not.toHaveBeenCalled();
  });

  it('falls back to the full session list when the assigned root is older than the recent-session window', async () => {
    const invokeGatewayToolMock = vi.fn(async () => ({ sessionKey: 'agent:main:subagent:unexpected' }));
    const launchMock = vi.fn(async ({ label, parentSessionKey }: { label: string; parentSessionKey: string }) => ({
      sessionKey: buildMockRootSessionKey(label),
      parentSessionKey,
      knownSessionKeysBefore: [parentSessionKey],
    }));

    vi.doMock('../lib/kanban-subagent-fallback.js', () => ({
      buildKanbanFallbackRunKey: buildMockRootSessionKey,
      resolveKanbanFallbackParentSessionKey: vi.fn((assignee?: string) => {
        if (!assignee || assignee === 'operator') return null;
        const match = assignee.match(/^agent:([^:]+)/);
        if (!match || match[1] === 'main') return null;
        return `agent:${match[1]}:main`;
      }),
      launchKanbanFallbackSubagentViaRpc: launchMock,
    }));

    const gatewayRpcMock = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'sessions.list' && params?.activeMinutes === 7 * 24 * 60) {
        return { sessions: [{ sessionKey: 'agent:reviewer:main' }] };
      }
      if (method === 'sessions.list' && params?.limit === 1000) {
        return { sessions: [{ sessionKey: 'agent:reviewer:main' }, { sessionKey: 'agent:designer:main' }] };
      }
      return {};
    });

    const app = await buildApp({
      executionMode: 'primary',
      invokeGatewayToolMock,
      gatewayRpcMock,
    });
    const task = await createTask(app, { status: 'todo', assignee: 'agent:designer' });

    const res = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    expect(res.status).toBe(200);

    expect(gatewayRpcMock).toHaveBeenCalledWith('sessions.list', {
      activeMinutes: 7 * 24 * 60,
      limit: 1000,
    });
    expect(gatewayRpcMock).toHaveBeenCalledWith('sessions.list', {
      limit: 1000,
    });
    expect(launchMock).toHaveBeenCalledWith(expect.objectContaining({
      parentSessionKey: 'agent:designer:main',
    }));
  });

  it.each([
    'agent:designer:main',
    'agent:designer:subagent:child',
  ])('routes legacy stored assignee %s through the owning root on the normal path', async (legacyAssignee) => {
    const invokeGatewayToolMock = vi.fn(async () => ({ sessionKey: 'agent:main:subagent:unexpected' }));
    const launchMock = vi.fn(async ({ label, parentSessionKey }: { label: string; parentSessionKey: string }) => ({
      sessionKey: buildMockRootSessionKey(label),
      parentSessionKey,
      knownSessionKeysBefore: [parentSessionKey],
    }));

    vi.doMock('../lib/kanban-subagent-fallback.js', () => ({
      buildKanbanFallbackRunKey: buildMockRootSessionKey,
      resolveKanbanFallbackParentSessionKey: vi.fn((assignee?: string) => {
        if (!assignee || assignee === 'operator') return null;
        const match = assignee.match(/^agent:([^:]+)/);
        if (!match || match[1] === 'main') return null;
        return `agent:${match[1]}:main`;
      }),
      launchKanbanFallbackSubagentViaRpc: launchMock,
    }));

    const gatewayRpcMock = vi.fn(async (method: string) => {
      if (method === 'sessions.list') {
        return { sessions: [{ sessionKey: 'agent:designer:main' }] };
      }
      return {};
    });

    const app = await buildApp({
      executionMode: 'primary',
      invokeGatewayToolMock,
      gatewayRpcMock,
    });
    const task = await createTask(app, { status: 'todo', assignee: 'agent:designer' });
    await overwriteStoredTaskAssignee(task.id, legacyAssignee);

    const res = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    expect(res.status).toBe(200);
    expect(launchMock).toHaveBeenCalledWith(expect.objectContaining({
      parentSessionKey: 'agent:designer:main',
    }));
    expect(invokeGatewayToolMock).not.toHaveBeenCalled();
  });

  it('runs a legacy stored agent:main assignee under the main agent root, like an unassigned task', async () => {
    const invokeGatewayToolMock = vi.fn(async () => ({ sessionKey: 'agent:main:subagent:spawned-child' }));
    const launchMock = vi.fn(async ({ label, parentSessionKey }: { label: string; parentSessionKey: string }) => ({
      sessionKey: buildMockRootSessionKey(label),
      parentSessionKey,
      knownSessionKeysBefore: [parentSessionKey],
    }));

    vi.doMock('../lib/kanban-subagent-fallback.js', () => ({
      buildKanbanFallbackRunKey: buildMockRootSessionKey,
      resolveKanbanFallbackParentSessionKey: vi.fn((assignee?: string) => {
        if (!assignee || assignee === 'operator') return null;
        const match = assignee.match(/^agent:([^:]+)/);
        if (!match || match[1] === 'main') return null;
        return `agent:${match[1]}:main`;
      }),
      launchKanbanFallbackSubagentViaRpc: launchMock,
    }));

    const app = await buildApp({ invokeGatewayToolMock });
    const task = await createTask(app, { status: 'todo', assignee: 'agent:designer' });
    await overwriteStoredTaskAssignee(task.id, 'agent:main');

    const res = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    expect(res.status).toBe(200);
    await waitInRealTime(() => {
      expect(launchMock).toHaveBeenCalledWith(expect.objectContaining({ parentSessionKey: 'agent:main:main' }));
    });
    expect(invokeGatewayToolMock).not.toHaveBeenCalled();
  });

  it('keeps stored execution settings aligned with the macOS fallback launch', async () => {
    let launchArgs: { model?: string; thinking?: string } | undefined;

    vi.doMock('../lib/kanban-subagent-fallback.js', () => ({
      buildKanbanFallbackRunKey: buildMockRootSessionKey,
      resolveKanbanFallbackParentSessionKey: vi.fn(() => 'agent:reviewer:main'),
      launchKanbanFallbackSubagentViaRpc: vi.fn(async ({ label, parentSessionKey, model, thinking }: {
        label: string;
        parentSessionKey: string;
        model?: string;
        thinking?: string;
      }) => {
        launchArgs = { model, thinking };
        return {
          sessionKey: buildMockRootSessionKey(label),
          parentSessionKey,
          knownSessionKeysBefore: [parentSessionKey],
          runId: 'run-123',
        };
      }),
    }));

    const app = await buildApp({ executionMode: 'fallback' });
    const task = await createTask(app, {
      status: 'todo',
      assignee: 'agent:reviewer',
      model: 'task-model',
      thinking: 'low',
    });

    const res = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({
      model: 'request-model',
      thinking: 'high',
    }));
    expect(res.status).toBe(200);
    const body = await res.json() as KanbanTask;

    expect(launchArgs).toBeDefined();
    expect(body.model).toBe(launchArgs?.model);
    expect(body.thinking).toBe(launchArgs?.thinking);
  });

  it('uses a fresh run correlation key when the same macOS fallback task is rerun under the same clock tick', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_716_710_400_000);

    const app = await buildApp({ executionMode: 'fallback' });
    const task = await createTask(app, { status: 'todo', title: 'Same title', assignee: 'agent:reviewer' });

    const run1Res = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    expect(run1Res.status).toBe(200);
    const run1 = await run1Res.json() as KanbanTask;

    const abortRes = await app.request(`/api/kanban/tasks/${task.id}/abort`, json({ note: 'rerun' }));
    expect(abortRes.status).toBe(200);

    const run2Res = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    expect(run2Res.status).toBe(200);
    const run2 = await run2Res.json() as KanbanTask;

    expect(run2.run?.sessionKey).toBeTruthy();
    expect(run2.run?.sessionKey).not.toBe(run1.run?.sessionKey);
  });

  it('prevents race condition: concurrent execute calls launch only one macOS fallback session', async () => {
    const launchMock = vi.fn(async ({ label, parentSessionKey }: { label: string; parentSessionKey: string }) => {
      // Simulate realistic launch delay
      await new Promise(resolve => setTimeout(resolve, 50));
      const normalized = label
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
      return {
        sessionKey: `kanban-root:${normalized}`,
        parentSessionKey,
        knownSessionKeysBefore: [parentSessionKey],
        runId: undefined,
      };
    });

    vi.doMock('../lib/kanban-subagent-fallback.js', () => ({
      buildKanbanFallbackRunKey: buildMockRootSessionKey,
      resolveKanbanFallbackParentSessionKey: vi.fn(() => 'agent:reviewer:main'),
      launchKanbanFallbackSubagentViaRpc: launchMock,
    }));

    const app = await buildApp({ executionMode: 'fallback' });
    const task = await createTask(app, { status: 'todo', assignee: 'agent:reviewer' });

    // Fire two concurrent execute requests
    const [res1, res2] = await Promise.all([
      app.request(`/api/kanban/tasks/${task.id}/execute`, json({})),
      app.request(`/api/kanban/tasks/${task.id}/execute`, json({})),
    ]);

    // One should succeed, one should be rejected
    const statuses = [res1.status, res2.status].sort();
    expect(statuses).toEqual([200, 409]);

    // Most importantly: launch helper should be called exactly once
    expect(launchMock).toHaveBeenCalledTimes(1);
  });


});

// ── Resuming runs after a restart ────────────────────────────────────

describe('resumeKanbanRuns: tasks that were running when the server restarted', () => {
  const MINUTE = 60_000;
  const HOUR = 60 * MINUTE;
  const CHILD = 'agent:reviewer:subagent:stranded-child';
  const PRIMARY_CHILD = 'agent:main:subagent:stranded-child';

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-02T12:00:00Z'));
  });

  const reply = (text: string) => [{ role: 'assistant', content: text }];

  // The last messages of a child, as the gateway writes them. A Claude CLI agent's final reply (what a
  // 2026.11.12 gateway holds for a finished subagent) carries only `stopReason: 'stop'`. An agent the gateway
  // runs itself also has `__openclaw.runTerminal` on it. A message that ends in a tool call says `tool_use`
  // (Claude CLI) or `toolUse`: that is the middle of a run, not its end.
  type History = (body: string) => Array<Record<string, unknown>>;
  const textBlock = (body: string) => ({ type: 'text', text: body });
  const cliFinalReply: History = (body) => [
    { role: 'assistant', content: [textBlock(body)], stopReason: 'stop', __openclaw: { runId: 'run-1' } },
  ];
  const embeddedFinalReply: History = (body) => [
    { role: 'assistant', content: [textBlock(body)], stopReason: 'stop', __openclaw: { runId: 'run-1', runTerminal: true } },
  ];
  const markedFinalReply: History = (body) => [
    { role: 'assistant', content: [textBlock(body)], __openclaw: { runId: 'run-1', runTerminal: true } },
  ];
  const cliNarration: History = (body) => [
    { role: 'assistant', content: [textBlock(body), { type: 'toolcall', id: 'c1', name: 'exec', arguments: {} }], stopReason: 'tool_use' },
  ];
  const embeddedNarration: History = (body) => [
    { role: 'assistant', content: [textBlock(body), { type: 'toolCall', id: 'c1', name: 'exec', arguments: {} }], stopReason: 'toolUse', __openclaw: { runId: 'run-1' } },
  ];
  const answeredByUser: History = (body) => [...cliFinalReply(body), { role: 'user', content: 'One more thing' }];
  const noHistory: History = () => [];

  /**
   * The store as a server that died mid-run leaves it: the task sits in In Progress, its run is
   * still marked running, and this process has no poller for it. It is seeded through the store,
   * not the execute route, so nothing is polling yet.
   */
  async function strandRun(app: Hono, options: {
    assignee?: string;
    /** An unassigned run launched under the main agent's root (a `kanban-root:` key), not with sessions_spawn */
    underMainRoot?: boolean;
    ranForMs: number;
    childSessionKey?: string;
    runId?: string;
  }): Promise<KanbanTask> {
    const { getKanbanStore } = await import('../lib/kanban-store.js');
    const store = getKanbanStore();
    const created = await createTask(app, { status: 'todo', title: 'Stranded task', assignee: options.assignee });

    const now = Date.now();
    vi.setSystemTime(now - options.ranForMs);
    const sessionKey = options.assignee || options.underMainRoot
      ? buildMockRootSessionKey(`kb-stranded-task-${created.id}-v2-${now}`)
      : undefined;
    const running = await store.executeTask(created.id, sessionKey ? { sessionKey } : undefined, 'operator');
    vi.setSystemTime(now);

    if (options.childSessionKey || options.runId) {
      await store.attachRunIdentifiers(created.id, running.run!.sessionKey, {
        childSessionKey: options.childSessionKey,
        runId: options.runId,
      });
    }
    return store.getTask(created.id);
  }

  async function storedTask(id: string): Promise<KanbanTask> {
    const { getKanbanStore } = await import('../lib/kanban-store.js');
    return getKanbanStore().getTask(id);
  }

  /** Let the next poll fire under simulated time, then wait in real time for what the test asserts. */
  async function pollOnce(ms: number, settled: () => void | Promise<void>): Promise<void> {
    await waitInRealTime(() => expect(vi.getTimerCount()).toBeGreaterThan(0));
    await vi.advanceTimersByTimeAsync(ms);
    await waitInRealTime(settled);
  }

  function sessionListCalls(mock: ReturnType<typeof vi.fn>): number {
    return mock.mock.calls.filter(([method]) => method === 'sessions.list').length;
  }

  /** How often a gateway mock was asked for `method` (an RPC) or `tool` (an HTTP tool). */
  function callsTo(mock: ReturnType<typeof vi.fn>, name: string): number {
    return mock.mock.calls.filter(([called]) => called === name).length;
  }

  it('does not start an identically named replacement task at the same version', async () => {
    const app = await buildApp();
    const task = await createTask(app, { title: 'Reused', status: 'todo' });
    const { getKanbanStore } = await import('../lib/kanban-store.js');
    const store = getKanbanStore();
    await store.deleteTask(task.id);
    const replacement = await createTask(app, { title: 'Reused', status: 'todo' });
    expect(replacement).toMatchObject({ id: task.id, version: task.version });
    await expect(store.executeTask(task.id, { version: task.version, creationId: task.creationId })).rejects.toThrow('version_conflict');
    expect((await store.getTask(task.id)).status).toBe('todo');
  });

  it('retries storage reads and commits the original result, markers and report once after failed writes', async () => {
    const gatewayRpcMock = vi.fn(async (method: string) => {
      if (method === 'sessions.list') return { sessions: [{ key: CHILD, status: 'done' }] };
      if (method === 'sessions.get') return { messages: reply('Finished\n[kanban:create]{"title":"Once"}[/kanban:create]') };
      return {};
    });
    const app = await buildApp({ gatewayRpcMock });
    const task = await strandRun(app, { assignee: 'agent:reviewer', childSessionKey: CHILD, ranForMs: 3 * HOUR });
    const { getKanbanStore } = await import('../lib/kanban-store.js');
    const store = getKanbanStore();
    const read = vi.spyOn(store, 'getTask').mockRejectedValueOnce(new Error('temporarily unreadable'));
    const { resumeKanbanRuns } = await import('./kanban.js');
    await resumeKanbanRuns();
    await pollOnce(3_000, () => expect(read).toHaveBeenCalledTimes(1));
    const rename = vi.spyOn(fs.promises, 'rename');
    for (let i = 0; i < 3; i++) rename.mockRejectedValueOnce(new Error('temporarily unwritable'));
    await pollOnce(5_000, () => expect(rename).toHaveBeenCalledTimes(1));
    await pollOnce(5_000, () => expect(rename).toHaveBeenCalledTimes(2));
    await pollOnce(10_000, () => expect(rename).toHaveBeenCalledTimes(3));
    expect(await store.listProposals()).toHaveLength(0);
    expect(callsTo(gatewayRpcMock, 'sessions.send')).toBe(0);
    await pollOnce(20_000, () => expect(callsTo(gatewayRpcMock, 'sessions.send')).toBe(1));
    expect(await storedTask(task.id)).toMatchObject({ status: 'review', result: expect.stringContaining('Finished') });
    expect(await store.listProposals()).toHaveLength(1);
    expect(callsTo(gatewayRpcMock, 'sessions.get')).toBe(1);
    expect(callsTo(gatewayRpcMock, 'sessions.create')).toBe(0);
  });

  it('marks missing history recoverable and retries the original child on its stored parent, without a new launch', async () => {
    const child = 'agent:hermes:subagent:child';
    let messages: Array<Record<string, unknown>> | undefined;
    const gatewayRpcMock = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'sessions.list') return { sessions: [{ key: child, status: 'done' }] };
      if (method === 'sessions.get') {
        expect(params?.key).toBe(child);
        return messages ? { messages } : { error: 'temporarily unavailable' };
      }
      return {};
    });
    const app = await buildApp({ gatewayRpcMock });
    const task = await createTask(app, { status: 'todo' });
    const { getKanbanStore } = await import('../lib/kanban-store.js');
    const store = getKanbanStore();
    const sessionKey = 'kanban-root:stored';
    await store.executeTask(task.id, { sessionKey, parentSessionKey: 'agent:hermes:main' });
    await store.attachRunIdentifiers(task.id, sessionKey, { childSessionKey: child, runId: 'original' });
    const { resumeKanbanRuns } = await import('./kanban.js');
    await resumeKanbanRuns();
    await pollOnce(3_000, () => expect(callsTo(gatewayRpcMock, 'sessions.get')).toBe(1));
    await pollOnce(5_000, () => expect(callsTo(gatewayRpcMock, 'sessions.get')).toBe(2));
    await pollOnce(10_000, async () => expect((await storedTask(task.id)).run?.resultUnavailable).toBe(true));
    const failed = await storedTask(task.id);
    expect(failed.result).toBeUndefined();
    expect(callsTo(gatewayRpcMock, 'sessions.send')).toBe(0);
    expect((await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}))).status).toBe(409);
    const retry = () => app.request(`/api/kanban/tasks/${task.id}/retry-result`, json({ sessionKey, version: failed.version }));
    expect((await retry()).status).toBe(503);
    messages = [];
    expect((await retry()).status).toBe(503);
    messages = [{ ...reply('Later')[0], runId: 'unrelated' }];
    expect((await retry()).status).toBe(503);
    messages.unshift({ ...reply('Recovered')[0], __openclaw: { runId: 'original', runTerminal: true } });
    expect(await (await retry()).json()).toMatchObject({ status: 'review', result: 'Recovered' });
    expect((await retry()).status).toBe(409);
    expect(callsTo(gatewayRpcMock, 'sessions.create')).toBe(0);
    expect(callsTo(gatewayRpcMock, 'sessions.send')).toBe(1);
    expect(gatewayRpcMock).toHaveBeenCalledWith('sessions.send', expect.objectContaining({ key: 'agent:hermes:main' }));
  });

  it('retries failed legacy history, then treats a confirmed empty result as empty', async () => {
    let reads = 0;
    const app = await buildApp({ invokeGatewayToolMock: async tool => {
      if (tool === 'subagents') return { recent: [{ childSessionKey: PRIMARY_CHILD, status: 'done' }] };
      if (++reads === 1) throw new Error('Unavailable');
      return { messages: [] };
    } });
    const task = await strandRun(app, { childSessionKey: PRIMARY_CHILD, ranForMs: 5 * MINUTE });
    const { resumeKanbanRuns } = await import('./kanban.js');
    await resumeKanbanRuns();
    await pollOnce(3_000, () => expect(reads).toBe(1));
    expect((await storedTask(task.id)).status).toBe('in-progress');
    await pollOnce(5_000, async () => expect((await storedTask(task.id)).status).toBe('review'));
    expect((await storedTask(task.id)).result).toBe('Completed (no result text)');
  });

  it('honors busy hints on session polling and terminal history, without replaying the launch', async () => {
    let lists = 0;
    let reads = 0;
    const busy = Object.assign(new Error('Gateway busy'), { retryable: true, retryAfterMs: 12_000 });
    const gatewayRpcMock = vi.fn(async (method: string) => {
      if (method === 'sessions.list') {
        if (++lists === 1) throw busy;
        return { sessions: [{ key: CHILD, status: 'done' }] };
      }
      if (method === 'sessions.get') {
        if (++reads === 1) throw busy;
        return { messages: [
          { ...reply('Recovered')[0], __openclaw: { runId: 'expected', runTerminal: true } },
          { ...reply('Later reply')[0], __openclaw: { runId: 'other', runTerminal: true } },
        ] };
      }
      return {};
    });
    const app = await buildApp({ gatewayRpcMock });
    const original = await strandRun(app, { assignee: 'agent:reviewer', childSessionKey: CHILD, ranForMs: MINUTE, runId: 'expected' });
    const { resumeKanbanRuns } = await import('./kanban.js');
    await resumeKanbanRuns();
    await pollOnce(3_000, () => expect(lists).toBe(1));
    await vi.advanceTimersByTimeAsync(11_999);
    expect(lists).toBe(1);
    await pollOnce(1, () => expect(reads).toBe(1));
    await vi.advanceTimersByTimeAsync(11_999);
    expect(reads).toBe(1);
    await pollOnce(1, () => expect(callsTo(gatewayRpcMock, 'sessions.send')).toBe(1));
    expect((await storedTask(original.id)).result).toBe('Recovered');
    expect(reads).toBe(2);
    expect(callsTo(gatewayRpcMock, 'sessions.create')).toBe(0);
  });

  it('does not persist a delayed result after the run was aborted and replaced', async () => {
    const gatewayRpcMock = vi.fn(async (method: string) => {
      if (method === 'sessions.list') return { sessions: [{ key: CHILD, status: 'done' }] };
      if (method === 'sessions.get') throw new Error('Unavailable');
      return {};
    });
    const app = await buildApp({ gatewayRpcMock });
    const task = await strandRun(app, { assignee: 'agent:reviewer', childSessionKey: CHILD, ranForMs: MINUTE });
    const { getKanbanStore } = await import('../lib/kanban-store.js');
    const store = getKanbanStore();
    const { resumeKanbanRuns } = await import('./kanban.js');
    await resumeKanbanRuns();
    await pollOnce(3_000, () => expect(callsTo(gatewayRpcMock, 'sessions.get')).toBe(1));
    await store.abortTask(task.id);
    await store.executeTask(task.id, { sessionKey: 'new-run' });
    const read = vi.spyOn(store, 'getTask');
    await pollOnce(5_000, () => expect(read).toHaveBeenCalled());
    expect(await storedTask(task.id)).toMatchObject({ status: 'in-progress', run: { sessionKey: 'new-run' } });
    expect(callsTo(gatewayRpcMock, 'sessions.get')).toBe(1);
    expect(callsTo(gatewayRpcMock, 'sessions.send')).toBe(0);
  });

  it('completes a task whose child session finished while the server was down', async () => {
    const gatewayRpcMock = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'sessions.list') {
        return { sessions: [{ sessionKey: 'agent:reviewer:main' }, { sessionKey: CHILD, status: 'done' }] };
      }
      if (method === 'sessions.get') {
        expect(params?.key).toBe(CHILD);
        return {
          messages: reply('Finished while Nerve was down\n[kanban:create]{"title":"follow-up from a resumed run"}[/kanban:create]'),
        };
      }
      return {};
    });
    const app = await buildApp({ gatewayRpcMock, executionMode: 'fallback' });
    const stranded = await strandRun(app, {
      assignee: 'agent:reviewer',
      ranForMs: 20 * MINUTE,
      childSessionKey: CHILD,
      runId: 'run-stranded',
    });
    const mod = await import('./kanban.js');

    await expect(mod.resumeKanbanRuns()).resolves.toBe(1);
    // The report to the agent's root is the last thing a finished run does
    await pollOnce(3_000, () => {
      expect(gatewayRpcMock).toHaveBeenCalledWith('sessions.send', expect.objectContaining({ key: 'agent:reviewer:main' }));
    });

    const completed = await storedTask(stranded.id);
    expect(completed.status).toBe('review');
    expect(completed.run?.status).toBe('done');
    expect(completed.result).toContain('Finished while Nerve was down');
    expect(completed.result).not.toContain('[kanban:create]');

    const proposalsRes = await app.request('/api/kanban/proposals');
    const { proposals } = await proposalsRes.json() as { proposals: Array<{ payload: Record<string, unknown> }> };
    expect(proposals.some((proposal) => proposal.payload.title === 'follow-up from a resumed run')).toBe(true);

    // The agent that owns the root hears about it, as it would from a poller that never stopped
    const report = gatewayRpcMock.mock.calls.find(([method]) => method === 'sessions.send');
    expect(String(report?.[1]?.message)).toContain(CHILD);
  });

  it('completes with the reply when the child finished days ago and has left the session list', async () => {
    const gatewayRpcMock = vi.fn(async (method: string) => {
      if (method === 'sessions.list') return { sessions: [{ sessionKey: 'agent:reviewer:main' }] };
      if (method === 'sessions.get') return { messages: cliFinalReply('Done three days ago') };
      return {};
    });
    const app = await buildApp({ gatewayRpcMock, executionMode: 'fallback' });
    const stranded = await strandRun(app, {
      assignee: 'agent:reviewer',
      ranForMs: 3 * 24 * HOUR,
      childSessionKey: CHILD,
    });
    const mod = await import('./kanban.js');

    await mod.resumeKanbanRuns();
    await pollOnce(3_000, async () => {
      expect((await storedTask(stranded.id)).status).toBe('review');
    });

    const completed = await storedTask(stranded.id);
    expect(completed.run?.status).toBe('done');
    expect(completed.result).toBe('Done three days ago');
    expect(gatewayRpcMock).toHaveBeenCalledWith('sessions.get', { key: CHILD, limit: 3, includeTools: true });
  });

  it('fails a stale run by the timeout when its child left the session list and has no history', async () => {
    // The gateway answers an empty history for a session it does not have
    const gatewayRpcMock = vi.fn(async (method: string) => {
      if (method === 'sessions.list') return { sessions: [{ sessionKey: 'agent:reviewer:main' }] };
      if (method === 'sessions.get') return { messages: [] };
      return {};
    });
    const app = await buildApp({ gatewayRpcMock, executionMode: 'fallback' });
    const stranded = await strandRun(app, {
      assignee: 'agent:reviewer',
      ranForMs: 3 * 24 * HOUR,
      childSessionKey: CHILD,
    });
    const mod = await import('./kanban.js');

    await mod.resumeKanbanRuns();
    await pollOnce(3_000, () => {
      expect(callsTo(gatewayRpcMock, 'sessions.get')).toBe(1);
    });
    // The history was read and holds nothing, so the run's age counts and the next check times it out
    expect((await storedTask(stranded.id)).run?.status).toBe('running');

    await pollOnce(5_000, async () => {
      expect((await storedTask(stranded.id)).run?.status).toBe('error');
    });
    const failed = await storedTask(stranded.id);
    expect(failed.status).toBe('todo');
    expect(failed.run?.error).toBe('Run timed out (polling limit reached)');
  });

  it('tries the history again after a read that failed, so a finished child that left the list still completes', async () => {
    // A gateway that is still starting up fails the first read; the run is days old, past any limit
    let historyUp = false;
    const gatewayRpcMock = vi.fn(async (method: string) => {
      if (method === 'sessions.list') return { sessions: [{ sessionKey: 'agent:reviewer:main' }] };
      if (method === 'sessions.get') {
        if (!historyUp) throw new Error('Session projection is unavailable before Gateway startup completes');
        return { messages: cliFinalReply('Finished before the restart') };
      }
      return {};
    });
    const app = await buildApp({ gatewayRpcMock, executionMode: 'fallback' });
    const stranded = await strandRun(app, {
      assignee: 'agent:reviewer',
      ranForMs: 3 * 24 * HOUR,
      childSessionKey: CHILD,
    });
    const mod = await import('./kanban.js');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await mod.resumeKanbanRuns();
    await pollOnce(3_000, () => {
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Could not fetch history'), expect.any(Error));
    });
    // Nothing was read, so the run's age has not counted and the run is not timed out
    expect((await storedTask(stranded.id)).run?.status).toBe('running');

    historyUp = true;
    await pollOnce(5_000, async () => {
      expect((await storedTask(stranded.id)).status).toBe('review');
    });
    expect((await storedTask(stranded.id)).result).toBe('Finished before the restart');
  });

  it('keeps reading the history of a child that cannot be read, and times the run out at the normal polling limit', async () => {
    const gatewayRpcMock = vi.fn(async (method: string) => {
      if (method === 'sessions.list') return { sessions: [{ sessionKey: 'agent:reviewer:main' }] };
      if (method === 'sessions.get') throw new Error('Gateway connection not ready');
      return {};
    });
    const app = await buildApp({ gatewayRpcMock, executionMode: 'fallback' });
    const stranded = await strandRun(app, {
      assignee: 'agent:reviewer',
      ranForMs: 3 * 24 * HOUR,
      childSessionKey: CHILD,
    });
    const mod = await import('./kanban.js');
    const { getKanbanStore } = await import('../lib/kanban-store.js');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // With the store read stubbed a poll is all microtasks, so the 720 polls run in one simulated stretch
    const getTask = vi.spyOn(getKanbanStore(), 'getTask').mockResolvedValue(stranded);

    await mod.resumeKanbanRuns();
    await vi.advanceTimersByTimeAsync(3_000 + 5_000 * 725);
    getTask.mockRestore();

    await waitInRealTime(async () => {
      expect((await storedTask(stranded.id)).run?.status).toBe('error');
    });
    expect((await storedTask(stranded.id)).run?.error).toBe('Run timed out (polling limit reached)');
    // Every one of the 720 checks tried the history again
    expect(callsTo(gatewayRpcMock, 'sessions.get')).toBe(720);
  });

  it('keeps the reply that showed a child had finished, so its result does not depend on reading it twice', async () => {
    let historyReads = 0;
    const gatewayRpcMock = vi.fn(async (method: string) => {
      if (method === 'sessions.list') return { sessions: [{ sessionKey: 'agent:reviewer:main' }] };
      if (method === 'sessions.get') {
        historyReads += 1;
        if (historyReads > 1) throw new Error('Gateway connection not ready');
        return {
          messages: cliFinalReply('Done\n[kanban:create]{"title":"follow-up from the saved reply"}[/kanban:create]'),
        };
      }
      return {};
    });
    const app = await buildApp({ gatewayRpcMock, executionMode: 'fallback' });
    const stranded = await strandRun(app, {
      assignee: 'agent:reviewer',
      ranForMs: 3 * 24 * HOUR,
      childSessionKey: CHILD,
    });
    const mod = await import('./kanban.js');
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await mod.resumeKanbanRuns();
    await pollOnce(3_000, () => {
      expect(gatewayRpcMock).toHaveBeenCalledWith('sessions.send', expect.objectContaining({ key: 'agent:reviewer:main' }));
    });

    const completed = await storedTask(stranded.id);
    expect(completed.status).toBe('review');
    expect(completed.result).toBe('Done');
    const proposalsRes = await app.request('/api/kanban/proposals');
    const { proposals } = await proposalsRes.json() as { proposals: Array<{ payload: Record<string, unknown> }> };
    expect(proposals.some((proposal) => proposal.payload.title === 'follow-up from the saved reply')).toBe(true);
    // The reply that showed the run was over is the one stored: nothing read the history a second time
    expect(historyReads).toBe(1);
  });

  it('completes an unassigned task that ran under the main agent root, and reports to that root', async () => {
    const MAIN_CHILD = 'agent:main:subagent:stranded-child';
    const gatewayRpcMock = vi.fn(async (method: string) => {
      if (method === 'sessions.list') {
        return { sessions: [{ sessionKey: 'agent:main:main' }, { sessionKey: MAIN_CHILD, status: 'done' }] };
      }
      if (method === 'sessions.get') return { messages: reply('Finished under the main root') };
      return {};
    });
    const invokeGatewayToolMock = vi.fn(async () => ({}));
    const app = await buildApp({ gatewayRpcMock, invokeGatewayToolMock });
    const stranded = await strandRun(app, {
      underMainRoot: true,
      ranForMs: 20 * MINUTE,
      childSessionKey: MAIN_CHILD,
    });
    const mod = await import('./kanban.js');

    await expect(mod.resumeKanbanRuns()).resolves.toBe(1);
    await pollOnce(3_000, () => {
      expect(gatewayRpcMock).toHaveBeenCalledWith('sessions.send', expect.objectContaining({ key: 'agent:main:main' }));
    });

    const completed = await storedTask(stranded.id);
    expect(completed.status).toBe('review');
    expect(completed.result).toBe('Finished under the main root');
    // Not the sessions_spawn poller, which reads the subagents tool and would never find this child
    expect(invokeGatewayToolMock).not.toHaveBeenCalled();
  });

  it('does the same for an unassigned task: the subagent list has dropped the child, its history has the reply', async () => {
    const invokeGatewayToolMock = vi.fn(async (tool: string) => {
      if (tool === 'subagents') return { active: [], recent: [] };
      if (tool === 'sessions_history') return { messages: cliFinalReply('Primary path result') };
      return {};
    });
    const app = await buildApp({ invokeGatewayToolMock, executionMode: 'primary' });
    const stranded = await strandRun(app, {
      ranForMs: 8 * HOUR,
      childSessionKey: PRIMARY_CHILD,
      runId: 'run-primary-stranded',
    });
    const mod = await import('./kanban.js');

    await expect(mod.resumeKanbanRuns()).resolves.toBe(1);
    await pollOnce(3_000, async () => {
      expect((await storedTask(stranded.id)).status).toBe('review');
    });

    const completed = await storedTask(stranded.id);
    expect(completed.run?.status).toBe('done');
    expect(completed.result).toBe('Primary path result');
    expect(invokeGatewayToolMock).toHaveBeenCalledWith('sessions_history', { sessionKey: PRIMARY_CHILD, limit: 3 });
  });

  it('completes an unassigned task whose subagent is listed as done', async () => {
    const invokeGatewayToolMock = vi.fn(async (tool: string) => {
      if (tool === 'subagents') {
        return { active: [], recent: [{ childSessionKey: PRIMARY_CHILD, runId: 'run-primary-listed', status: 'done' }] };
      }
      if (tool === 'sessions_history') return { messages: reply('Listed and done') };
      return {};
    });
    const app = await buildApp({ invokeGatewayToolMock, executionMode: 'primary' });
    const stranded = await strandRun(app, {
      ranForMs: 5 * MINUTE,
      childSessionKey: PRIMARY_CHILD,
      runId: 'run-primary-listed',
    });
    const mod = await import('./kanban.js');

    await mod.resumeKanbanRuns();
    await pollOnce(3_000, async () => {
      expect((await storedTask(stranded.id)).status).toBe('review');
    });
    expect((await storedTask(stranded.id)).result).toBe('Listed and done');
  });

  it('fails an unassigned task whose subagent is listed as timed out at once, not at the polling limit', async () => {
    const invokeGatewayToolMock = vi.fn(async (tool: string) => {
      if (tool === 'subagents') {
        return { active: [], recent: [{ childSessionKey: PRIMARY_CHILD, runId: 'run-primary-listed', status: 'timeout' }] };
      }
      return {};
    });
    const app = await buildApp({ invokeGatewayToolMock, executionMode: 'primary' });
    const stranded = await strandRun(app, {
      ranForMs: 5 * MINUTE,
      childSessionKey: PRIMARY_CHILD,
      runId: 'run-primary-listed',
    });
    const mod = await import('./kanban.js');

    await mod.resumeKanbanRuns();
    await pollOnce(3_000, async () => {
      expect((await storedTask(stranded.id)).status).toBe('todo');
    });
    const failed = await storedTask(stranded.id);
    expect(failed.run?.status).toBe('error');
    expect(failed.run?.error).toBe('Agent run timed out');
  });

  it('polls again when the store cannot save a timed-out run end', async () => {
    const invokeGatewayToolMock = vi.fn(async (tool: string) => {
      if (tool === 'subagents') {
        return { active: [], recent: [{ childSessionKey: PRIMARY_CHILD, runId: 'run-primary-listed', status: 'timeout' }] };
      }
      return {};
    });
    const app = await buildApp({ invokeGatewayToolMock, executionMode: 'primary' });
    const stranded = await strandRun(app, {
      ranForMs: 5 * MINUTE,
      childSessionKey: PRIMARY_CHILD,
      runId: 'run-primary-listed',
    });
    const mod = await import('./kanban.js');
    // The first attempt to save the end fails, as a full disk would fail it
    const { KanbanStore } = await import('../lib/kanban-store.js');
    const completeRun = vi.spyOn(KanbanStore.prototype, 'completeRun').mockRejectedValueOnce(new Error('disk full'));

    await mod.resumeKanbanRuns();
    await pollOnce(3_000, () => {
      expect(completeRun).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBeGreaterThan(0);
    });

    await pollOnce(5_000, async () => {
      expect((await storedTask(stranded.id)).status).toBe('todo');
    });
    expect(completeRun).toHaveBeenCalledTimes(2);
    expect((await storedTask(stranded.id)).run?.error).toBe('Agent run timed out');
  });

  it('reads a run that is past the 60 minute limit before it counts, and fails it only if it is still going', async () => {
    const gatewayRpcMock = vi.fn(async (method: string) => {
      if (method === 'sessions.list') {
        return {
          sessions: [
            { sessionKey: 'agent:reviewer:main' },
            { sessionKey: CHILD, agentState: 'busy', busy: true, processing: true },
          ],
        };
      }
      return {};
    });
    const app = await buildApp({ gatewayRpcMock, executionMode: 'fallback' });
    const stranded = await strandRun(app, {
      assignee: 'agent:reviewer',
      ranForMs: 3 * HOUR,
      childSessionKey: CHILD,
    });
    const mod = await import('./kanban.js');

    await mod.resumeKanbanRuns();
    await pollOnce(3_000, () => {
      expect(sessionListCalls(gatewayRpcMock)).toBe(1);
    });
    // Read first: the run is not failed before anything was read
    expect((await storedTask(stranded.id)).run?.status).toBe('running');

    await pollOnce(5_000, async () => {
      expect((await storedTask(stranded.id)).run?.status).toBe('error');
    });
    const failed = await storedTask(stranded.id);
    expect(failed.status).toBe('todo');
    expect(failed.run?.error).toBe('Run timed out (polling limit reached)');
    expect(sessionListCalls(gatewayRpcMock)).toBe(1);
  });

  it('counts the remaining polling attempts from when the run started', async () => {
    const gatewayRpcMock = vi.fn(async (method: string) => {
      if (method === 'sessions.list') {
        return {
          sessions: [
            { sessionKey: 'agent:reviewer:main' },
            { sessionKey: CHILD, agentState: 'busy', busy: true, processing: true },
          ],
        };
      }
      return {};
    });
    const app = await buildApp({ gatewayRpcMock, executionMode: 'fallback' });
    // 59 minutes 40 seconds in: with the first check 3 seconds after resume, 716 of the 720 checks are used up
    const stranded = await strandRun(app, {
      assignee: 'agent:reviewer',
      ranForMs: 59 * MINUTE + 40_000,
      childSessionKey: CHILD,
    });
    const mod = await import('./kanban.js');

    await mod.resumeKanbanRuns();
    await pollOnce(3_000, () => {
      expect(sessionListCalls(gatewayRpcMock)).toBe(1);
    });
    for (let read = 2; read <= 5; read += 1) {
      await pollOnce(5_000, () => {
        expect(sessionListCalls(gatewayRpcMock)).toBe(read);
      });
    }
    expect((await storedTask(stranded.id)).run?.status).toBe('running');

    await pollOnce(5_000, async () => {
      expect((await storedTask(stranded.id)).run?.status).toBe('error');
    });
    expect((await storedTask(stranded.id)).run?.error).toBe('Run timed out (polling limit reached)');
    // Four checks were left, and the one after them timed out without another read
    expect(sessionListCalls(gatewayRpcMock)).toBe(5);
  });

  it('keeps trying while the gateway is not answering yet and does not fail a finished run unread', async () => {
    let gatewayUp = false;
    const gatewayRpcMock = vi.fn(async (method: string) => {
      if (method === 'sessions.list') {
        if (!gatewayUp) throw new Error('Gateway connection not ready');
        return { sessions: [{ sessionKey: 'agent:reviewer:main' }, { sessionKey: CHILD, status: 'done' }] };
      }
      if (method === 'sessions.get') return { messages: reply('Finished before the gateway came back') };
      return {};
    });
    const app = await buildApp({ gatewayRpcMock, executionMode: 'fallback' });
    const stranded = await strandRun(app, {
      assignee: 'agent:reviewer',
      ranForMs: 5 * HOUR,
      childSessionKey: CHILD,
    });
    const mod = await import('./kanban.js');
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await mod.resumeKanbanRuns();
    await pollOnce(3_000, () => {
      expect(sessionListCalls(gatewayRpcMock)).toBe(1);
    });
    expect((await storedTask(stranded.id)).run?.status).toBe('running');

    gatewayUp = true;
    await pollOnce(5_000, async () => {
      expect((await storedTask(stranded.id)).status).toBe('review');
    });
    expect((await storedTask(stranded.id)).result).toBe('Finished before the gateway came back');
  });

  it('resumes a run only once when the start-up code runs twice', async () => {
    const gatewayRpcMock = vi.fn(async (method: string) => {
      if (method === 'sessions.list') {
        return {
          sessions: [
            { sessionKey: 'agent:reviewer:main' },
            { sessionKey: CHILD, agentState: 'busy', busy: true, processing: true },
          ],
        };
      }
      return {};
    });
    const app = await buildApp({ gatewayRpcMock, executionMode: 'fallback' });
    await strandRun(app, { assignee: 'agent:reviewer', ranForMs: 10 * MINUTE, childSessionKey: CHILD });
    const mod = await import('./kanban.js');

    await expect(mod.resumeKanbanRuns()).resolves.toBe(1);
    await expect(mod.resumeKanbanRuns()).resolves.toBe(0);

    await pollOnce(3_000, () => {
      expect(sessionListCalls(gatewayRpcMock)).toBeGreaterThan(0);
    });
    // Give a second poller, if there were one, the time to show itself
    await new Promise((resolve) => realSetTimeout(resolve, 100));
    expect(sessionListCalls(gatewayRpcMock)).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('does not wait for the gateway, so a gateway that never answers cannot hold up start-up', async () => {
    const gatewayRpcMock = vi.fn(() => new Promise<unknown>(() => {}));
    const app = await buildApp({ gatewayRpcMock, executionMode: 'fallback' });
    await strandRun(app, { assignee: 'agent:reviewer', ranForMs: 10 * MINUTE, childSessionKey: CHILD });
    const mod = await import('./kanban.js');

    await expect(mod.resumeKanbanRuns()).resolves.toBe(1);
    expect(gatewayRpcMock).not.toHaveBeenCalled();
  });

  it('never rejects, so a store that cannot be read does not stop the server starting', async () => {
    await buildApp();
    const { getKanbanStore } = await import('../lib/kanban-store.js');
    vi.spyOn(getKanbanStore(), 'runningTasks').mockRejectedValue(new Error('tasks.json is corrupt'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const mod = await import('./kanban.js');

    await expect(mod.resumeKanbanRuns()).resolves.toBe(0);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[kanban]'), expect.any(Error));
  });

  it('leaves tasks alone that are not running', async () => {
    const gatewayRpcMock = vi.fn(async () => ({ sessions: [] as unknown[] }));
    const app = await buildApp({ gatewayRpcMock, executionMode: 'fallback' });
    const { getKanbanStore } = await import('../lib/kanban-store.js');
    const store = getKanbanStore();

    await createTask(app, { status: 'todo', title: 'Waiting' });
    await createTask(app, { status: 'in-progress', title: 'Dragged here by hand' });

    const aborted = await createTask(app, { status: 'todo', title: 'Aborted' });
    await store.executeTask(aborted.id, { sessionKey: buildMockRootSessionKey('kb-aborted') }, 'operator');
    await store.abortTask(aborted.id, undefined, 'operator');

    const finished = await createTask(app, { status: 'todo', title: 'Finished' });
    const finishedRun = await store.executeTask(finished.id, { sessionKey: buildMockRootSessionKey('kb-finished') }, 'operator');
    await store.completeRun(finished.id, finishedRun.run!.sessionKey, 'All done');

    const mod = await import('./kanban.js');
    await expect(mod.resumeKanbanRuns()).resolves.toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(gatewayRpcMock).not.toHaveBeenCalled();
  });

  it('finishes a task that was executed before the restart, from what the store kept', async () => {
    vi.doMock('../lib/kanban-subagent-fallback.js', () => ({
      buildKanbanFallbackRunKey: buildMockRootSessionKey,
      resolveKanbanFallbackParentSessionKey: vi.fn(() => 'agent:reviewer:main'),
      launchKanbanFallbackSubagentViaRpc: vi.fn(async ({ label, parentSessionKey }: { label: string; parentSessionKey: string }) => ({
        sessionKey: buildMockRootSessionKey(label),
        parentSessionKey,
        childSessionKey: CHILD,
        knownSessionKeysBefore: [parentSessionKey],
        runId: 'run-before-restart',
      })),
    }));

    // The server before the restart: the agent is working when it stops
    const busyRpc = vi.fn(async (method: string) => {
      if (method === 'sessions.list') {
        return {
          sessions: [
            { sessionKey: 'agent:reviewer:main' },
            { sessionKey: CHILD, agentState: 'busy', busy: true, processing: true },
          ],
        };
      }
      return {};
    });
    const appBefore = await buildApp({ gatewayRpcMock: busyRpc, executionMode: 'fallback' });
    const task = await createTask(appBefore, { status: 'todo', title: 'Long job', assignee: 'agent:reviewer' });
    const execRes = await appBefore.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    expect(execRes.status).toBe(200);
    const modBefore = await import('./kanban.js');
    await modBefore.cleanupKanbanPollers();
    expect((await storedTask(task.id)).run?.childSessionKey).toBe(CHILD);

    // The server comes back an hour and a half later: its pollers are gone, the agent finished meanwhile
    vi.setSystemTime(Date.now() + 90 * MINUTE);
    vi.resetModules();
    const finishedRpc = vi.fn(async (method: string) => {
      if (method === 'sessions.list') {
        return { sessions: [{ sessionKey: 'agent:reviewer:main' }, { sessionKey: CHILD, status: 'done' }] };
      }
      if (method === 'sessions.get') return { messages: reply('Finished during the restart') };
      return {};
    });
    await buildApp({ gatewayRpcMock: finishedRpc, executionMode: 'fallback' });
    const modAfter = await import('./kanban.js');
    expect((await storedTask(task.id)).status).toBe('in-progress');

    await expect(modAfter.resumeKanbanRuns()).resolves.toBe(1);
    await pollOnce(3_000, async () => {
      expect((await storedTask(task.id)).status).toBe('review');
    });
    expect((await storedTask(task.id)).result).toBe('Finished during the restart');
  });

  it('keeps the reply that showed a child had finished on the unassigned path too', async () => {
    let historyReads = 0;
    const invokeGatewayToolMock = vi.fn(async (tool: string) => {
      if (tool === 'subagents') return { active: [], recent: [] };
      if (tool === 'sessions_history') {
        historyReads += 1;
        if (historyReads > 1) throw new Error('Gateway tool invoke failed: 503');
        return {
          messages: cliFinalReply('Done\n[kanban:create]{"title":"follow-up from the saved primary reply"}[/kanban:create]'),
        };
      }
      return {};
    });
    const app = await buildApp({ invokeGatewayToolMock, executionMode: 'primary' });
    const stranded = await strandRun(app, {
      ranForMs: 8 * HOUR,
      childSessionKey: PRIMARY_CHILD,
      runId: 'run-primary-kept',
    });
    const mod = await import('./kanban.js');
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await mod.resumeKanbanRuns();
    await pollOnce(3_000, async () => {
      const proposalsRes = await app.request('/api/kanban/proposals');
      const { proposals } = await proposalsRes.json() as { proposals: Array<{ payload: Record<string, unknown> }> };
      expect(proposals.some((proposal) => proposal.payload.title === 'follow-up from the saved primary reply')).toBe(true);
    });

    const completed = await storedTask(stranded.id);
    expect(completed.status).toBe('review');
    expect(completed.result).toBe('Done');
    expect(historyReads).toBe(1);
  });

  describe('a child that has left the session list', () => {
    // A child the list does not show is finished only when its history ends with the reply that ended its
    // run. Assistant text alone proves nothing: a child that is still working has written narration too.
    const finishedReplies = [
      { name: 'a Claude CLI final reply, where the model stopped', history: cliFinalReply },
      { name: 'a final reply the gateway marks runTerminal, where the model stopped', history: embeddedFinalReply },
      { name: 'a reply the gateway marks runTerminal, with no stop reason', history: markedFinalReply },
    ];
    const stillWorking = [
      { name: 'a Claude CLI message that ends in a tool call', history: cliNarration },
      { name: 'an embedded message that ends in a tool call', history: embeddedNarration },
      { name: 'a reply the user has already answered', history: answeredByUser },
      { name: 'an empty history', history: noHistory },
    ];

    it.each(finishedReplies)('completes the run on $name', async ({ history }) => {
      const gatewayRpcMock = vi.fn(async (method: string) => {
        if (method === 'sessions.list') return { sessions: [{ sessionKey: 'agent:reviewer:main' }] };
        if (method === 'sessions.get') return { messages: history('The run is over') };
        return {};
      });
      const app = await buildApp({ gatewayRpcMock, executionMode: 'fallback' });
      const stranded = await strandRun(app, { assignee: 'agent:reviewer', ranForMs: 20 * MINUTE, childSessionKey: CHILD });
      const mod = await import('./kanban.js');

      await mod.resumeKanbanRuns();
      await pollOnce(3_000, async () => {
        expect((await storedTask(stranded.id)).status).toBe('review');
      });
      expect((await storedTask(stranded.id)).result).toBe('The run is over');
    });

    it.each(stillWorking)('leaves the run going on $name, and completes it once the final reply is there', async ({ history }) => {
      let messages = history('Still reading the code');
      const gatewayRpcMock = vi.fn(async (method: string) => {
        if (method === 'sessions.list') return { sessions: [{ sessionKey: 'agent:reviewer:main' }] };
        if (method === 'sessions.get') return { messages };
        return {};
      });
      const app = await buildApp({ gatewayRpcMock, executionMode: 'fallback' });
      const stranded = await strandRun(app, { assignee: 'agent:reviewer', ranForMs: 20 * MINUTE, childSessionKey: CHILD });
      const mod = await import('./kanban.js');

      await mod.resumeKanbanRuns();
      await pollOnce(3_000, () => {
        expect(callsTo(gatewayRpcMock, 'sessions.get')).toBe(1);
      });
      // Not the end of a run: nothing is completed, no matter what the assistant wrote
      expect((await storedTask(stranded.id)).run?.status).toBe('running');
      expect(callsTo(gatewayRpcMock, 'sessions.send')).toBe(0);

      messages = cliFinalReply('All done');
      await pollOnce(5_000, async () => {
        expect((await storedTask(stranded.id)).status).toBe('review');
      });
      expect((await storedTask(stranded.id)).result).toBe('All done');
    });

    it.each(finishedReplies)('completes an unassigned run on $name', async ({ history }) => {
      const invokeGatewayToolMock = vi.fn(async (tool: string) => {
        if (tool === 'subagents') return { active: [], recent: [] };
        if (tool === 'sessions_history') return { messages: history('The run is over') };
        return {};
      });
      const app = await buildApp({ invokeGatewayToolMock, executionMode: 'primary' });
      const stranded = await strandRun(app, { ranForMs: 20 * MINUTE, childSessionKey: PRIMARY_CHILD, runId: 'run-primary-final' });
      const mod = await import('./kanban.js');

      await mod.resumeKanbanRuns();
      await pollOnce(3_000, async () => {
        expect((await storedTask(stranded.id)).status).toBe('review');
      });
      expect((await storedTask(stranded.id)).result).toBe('The run is over');
    });

    it.each(stillWorking)('leaves an unassigned run going on $name, and completes it once the final reply is there', async ({ history }) => {
      let messages = history('Still reading the code');
      const invokeGatewayToolMock = vi.fn(async (tool: string) => {
        if (tool === 'subagents') return { active: [], recent: [] };
        if (tool === 'sessions_history') return { messages };
        return {};
      });
      const app = await buildApp({ invokeGatewayToolMock, executionMode: 'primary' });
      const stranded = await strandRun(app, { ranForMs: 20 * MINUTE, childSessionKey: PRIMARY_CHILD, runId: 'run-primary-working' });
      const mod = await import('./kanban.js');

      await mod.resumeKanbanRuns();
      await pollOnce(3_000, () => {
        expect(callsTo(invokeGatewayToolMock, 'sessions_history')).toBe(1);
      });
      expect((await storedTask(stranded.id)).run?.status).toBe('running');

      messages = cliFinalReply('All done');
      await pollOnce(5_000, async () => {
        expect((await storedTask(stranded.id)).status).toBe('review');
      });
      expect((await storedTask(stranded.id)).result).toBe('All done');
    });

    it('reads the next pages of the list before it treats a child as gone: one still working there is left alone', async () => {
      const gatewayRpcMock = vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === 'sessions.list') {
          return (params?.offset ?? 0) === 0
            ? { sessions: [{ sessionKey: 'agent:reviewer:main' }], hasMore: true, nextOffset: 200 }
            : { sessions: [{ sessionKey: CHILD, agentState: 'busy', busy: true, processing: true }], hasMore: false, nextOffset: null };
        }
        if (method === 'sessions.get') return { messages: cliNarration('Let me look at the files') };
        return {};
      });
      const app = await buildApp({ gatewayRpcMock, executionMode: 'fallback' });
      const stranded = await strandRun(app, { assignee: 'agent:reviewer', ranForMs: 20 * MINUTE, childSessionKey: CHILD });
      const mod = await import('./kanban.js');

      await mod.resumeKanbanRuns();
      await pollOnce(3_000, () => {
        expect(sessionListCalls(gatewayRpcMock)).toBe(2);
      });
      // The first page is asked for as the poller always did; the next one continues where the gateway said
      expect(gatewayRpcMock).toHaveBeenNthCalledWith(1, 'sessions.list', { activeMinutes: 24 * 60, limit: 200 });
      expect(gatewayRpcMock).toHaveBeenNthCalledWith(2, 'sessions.list', { activeMinutes: 24 * 60, limit: 200, offset: 200 });
      // The child is on the second page and working: its history is not read and the run goes on
      expect(callsTo(gatewayRpcMock, 'sessions.get')).toBe(0);
      expect((await storedTask(stranded.id)).run?.status).toBe('running');
    });

    it('finds a finished child on a later page of the list by its status, whatever its history ends with', async () => {
      const gatewayRpcMock = vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === 'sessions.list') {
          return (params?.offset ?? 0) === 0
            ? { sessions: [{ sessionKey: 'agent:reviewer:main' }], hasMore: true, nextOffset: 200 }
            : { sessions: [{ sessionKey: CHILD, status: 'done' }], hasMore: false, nextOffset: null };
        }
        if (method === 'sessions.get') return { messages: cliNarration('Last words') };
        return {};
      });
      const app = await buildApp({ gatewayRpcMock, executionMode: 'fallback' });
      const stranded = await strandRun(app, { assignee: 'agent:reviewer', ranForMs: 20 * MINUTE, childSessionKey: CHILD });
      const mod = await import('./kanban.js');

      await mod.resumeKanbanRuns();
      await pollOnce(3_000, async () => {
        expect((await storedTask(stranded.id)).status).toBe('review');
      });
      expect(sessionListCalls(gatewayRpcMock)).toBe(2);
      expect(gatewayRpcMock).toHaveBeenNthCalledWith(2, 'sessions.list', { activeMinutes: 24 * 60, limit: 200, offset: 200 });
    });
  });

  describe('a run with no stored child', () => {
    const OTHER = 'agent:reviewer:subagent:another-task';
    const OTHER_LABEL = 'kb-another-task-another-task-v2-999';

    /** The label the run's own child was created with: the run key unfolded, with the dash a title cut at 40 characters can leave. */
    const ownLabelOf = (task: KanbanTask) => task.run!.sessionKey.replace(/^kanban-root:/, '').replace('kb-', 'kb--');

    it('does not attach another task\'s child, and attaches the run\'s own once it shows up', async () => {
      let listed: Array<Record<string, unknown>> = [
        { sessionKey: 'agent:reviewer:main' },
        { sessionKey: OTHER, label: OTHER_LABEL, status: 'done' },
      ];
      const gatewayRpcMock = vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === 'sessions.list') return { sessions: listed };
        if (method === 'sessions.get') {
          return { messages: cliFinalReply(params?.key === CHILD ? 'Its own result' : 'The other task result') };
        }
        return {};
      });
      const app = await buildApp({ gatewayRpcMock, executionMode: 'fallback' });
      const stranded = await strandRun(app, { assignee: 'agent:reviewer', ranForMs: 10 * MINUTE });
      const mod = await import('./kanban.js');

      await mod.resumeKanbanRuns();
      await pollOnce(3_000, () => {
        expect(sessionListCalls(gatewayRpcMock)).toBe(1);
      });
      // The only new child under the root is another task's: it is not this run's, so nothing is attached
      const waiting = await storedTask(stranded.id);
      expect(waiting.run?.status).toBe('running');
      expect(waiting.run?.childSessionKey).toBeUndefined();
      expect(callsTo(gatewayRpcMock, 'sessions.get')).toBe(0);

      listed = [...listed, { sessionKey: CHILD, label: ownLabelOf(stranded), status: 'done' }];
      await pollOnce(5_000, async () => {
        expect((await storedTask(stranded.id)).status).toBe('review');
      });
      const completed = await storedTask(stranded.id);
      expect(completed.result).toBe('Its own result');
      expect(completed.run?.childSessionKey).toBe(CHILD);
    });

    it('reconnects to the labeled child of a custom default root and reports to that root', async () => {
      const parentSessionKey = 'agent:reviewer:work-inbox';
      const gatewayRpcMock = vi.fn(async (method: string) => {
        if (method === 'sessions.list') return { sessions: [{ key: CHILD, label: 'kb-custom', status: 'done' }] };
        if (method === 'sessions.get') return { messages: cliFinalReply('Recovered') };
        return {};
      });
      const app = await buildApp({ gatewayRpcMock });
      const task = await createTask(app, { status: 'todo' });
      const { getKanbanStore } = await import('../lib/kanban-store.js');
      await getKanbanStore().executeTask(task.id, { sessionKey: 'kanban-root:kb-custom', parentSessionKey });
      const { resumeKanbanRuns } = await import('./kanban.js');
      await resumeKanbanRuns();
      await pollOnce(3_000, () => expect(gatewayRpcMock).toHaveBeenCalledWith('sessions.send', expect.objectContaining({ key: parentSessionKey })));
      expect(await storedTask(task.id)).toMatchObject({ result: 'Recovered', run: { childSessionKey: CHILD } });
    });

    it.each([
      { status: 'failed', error: 'Child failed' },
      { status: 'killed', error: 'Agent run was stopped' },
    ])('ends a resumed claim without a saved run ID when its labeled child is $status', async ({ status, error }) => {
      let label = '';
      const gatewayRpcMock = vi.fn(async (method: string) => {
        if (method === 'sessions.list') return { sessions: [
          { sessionKey: CHILD, label, status, runId: 'child-run', error: 'Child failed' },
        ] };
        return { messages: [] };
      });
      const app = await buildApp({ gatewayRpcMock });
      const task = await strandRun(app, { assignee: 'agent:reviewer', ranForMs: MINUTE });
      label = ownLabelOf(task);
      await (await import('./kanban.js')).resumeKanbanRuns();
      await pollOnce(3_000, async () => {
        expect(await storedTask(task.id)).toMatchObject({ status: 'todo', run: { status: 'error', error } });
      });
    });

    it('checks the labeled child run IDs when a resumed claim has no saved run ID', async () => {
      let label = '';
      let replyId = 'unrelated';
      const gatewayRpcMock = vi.fn(async (method: string) => {
        if (method === 'sessions.list') return { sessions: [
          { sessionKey: CHILD, label, agentState: 'idle', runId: 'older', latestRunId: 'accepted' },
        ] };
        if (method === 'sessions.get') return { messages: [
          { role: 'assistant', content: 'Recovered', __openclaw: { runId: replyId, runTerminal: true } },
        ] };
        return {};
      });
      const app = await buildApp({ gatewayRpcMock });
      const task = await strandRun(app, { assignee: 'agent:reviewer', ranForMs: MINUTE });
      label = ownLabelOf(task);
      await (await import('./kanban.js')).resumeKanbanRuns();
      await pollOnce(3_000, () => expect(callsTo(gatewayRpcMock, 'sessions.get')).toBe(1));
      expect(await storedTask(task.id)).toMatchObject({ status: 'in-progress', run: { launchUnconfirmed: true } });
      replyId = 'accepted';
      await pollOnce(5_000, async () => {
        expect(await storedTask(task.id)).toMatchObject({ status: 'review', result: 'Recovered' });
      });
    });

    it('does not complete a claim stranded before send from an idle child alone', async () => {
      let label = '';
      const gatewayRpcMock = vi.fn(async (method: string) => {
        if (method === 'sessions.list') return { sessions: [{ sessionKey: CHILD, label, agentState: 'idle' }] };
        return { messages: [] };
      });
      const app = await buildApp({ gatewayRpcMock });
      const task = await strandRun(app, { assignee: 'agent:reviewer', ranForMs: MINUTE });
      label = ownLabelOf(task);
      await (await import('./kanban.js')).resumeKanbanRuns();
      await pollOnce(3_000, () => expect(callsTo(gatewayRpcMock, 'sessions.get')).toBe(1));
      expect(await storedTask(task.id)).toMatchObject({ status: 'in-progress', run: {
        childSessionKey: CHILD, launchUnconfirmed: true,
      } });
      expect(callsTo(gatewayRpcMock, 'sessions.send')).toBe(0);
    });

    it('looks on later pages of the list for the run\'s own child', async () => {
      let ownLabel = '';
      const gatewayRpcMock = vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === 'sessions.list') {
          return (params?.offset ?? 0) === 0
            ? {
              sessions: [{ sessionKey: 'agent:reviewer:main' }, { sessionKey: OTHER, label: OTHER_LABEL, status: 'done' }],
              hasMore: true,
              nextOffset: 200,
            }
            : { sessions: [{ sessionKey: CHILD, label: ownLabel, status: 'done' }], hasMore: false, nextOffset: null };
        }
        if (method === 'sessions.get') {
          return { messages: cliFinalReply(params?.key === CHILD ? 'Its own result' : 'The other task result') };
        }
        return {};
      });
      const app = await buildApp({ gatewayRpcMock, executionMode: 'fallback' });
      const stranded = await strandRun(app, { assignee: 'agent:reviewer', ranForMs: 10 * MINUTE });
      ownLabel = ownLabelOf(stranded);
      const mod = await import('./kanban.js');

      await mod.resumeKanbanRuns();
      await pollOnce(3_000, async () => {
        expect((await storedTask(stranded.id)).status).toBe('review');
      });
      const completed = await storedTask(stranded.id);
      expect(completed.result).toBe('Its own result');
      expect(completed.run?.childSessionKey).toBe(CHILD);
    });
  });

  describe('a legacy run missing childSessionKey', () => {
    it('matches by correlation label and discovers childSessionKey from the subagent list', async () => {
      let runKey = '';
      const invokeGatewayToolMock = vi.fn(async (tool: string, args?: Record<string, unknown>) => {
        if (tool === 'subagents') {
          return { recent: [{ label: runKey, childSessionKey: PRIMARY_CHILD, status: 'done' }] };
        }
        if (tool === 'sessions_history') {
          expect(args).toEqual({ sessionKey: PRIMARY_CHILD, limit: 3 });
          return { messages: reply('Legacy label result') };
        }
        return {};
      });
      const app = await buildApp({ invokeGatewayToolMock });
      const stranded = await strandRun(app, { ranForMs: 5 * MINUTE });
      runKey = stranded.run!.sessionKey;
      expect(stranded.assignee).toBeUndefined();
      expect(stranded.run?.parentSessionKey).toBeUndefined();
      expect(stranded.run?.childSessionKey).toBeUndefined();
      expect(stranded.run?.runId).toBeUndefined();
      expect(stranded.run?.sessionKey.startsWith('kanban-root:')).toBe(false);

      const mod = await import('./kanban.js');
      await expect(mod.resumeKanbanRuns()).resolves.toBe(1);
      await pollOnce(3_000, async () => {
        expect((await storedTask(stranded.id)).status).toBe('review');
      });

      const completed = await storedTask(stranded.id);
      expect(completed.run?.status).toBe('done');
      expect(completed.run?.childSessionKey).toBe(PRIMARY_CHILD);
      expect(completed.result).toBe('Legacy label result');
      expect(invokeGatewayToolMock).toHaveBeenCalledWith('sessions_history', {
        sessionKey: PRIMARY_CHILD,
        limit: 3,
      });
      expect(callsTo(invokeGatewayToolMock, 'sessions_history')).toBe(1);
    });

    it('matches by runId when childSessionKey is missing and uses sessionKey from the list entry', async () => {
      const invokeGatewayToolMock = vi.fn(async (tool: string, args?: Record<string, unknown>) => {
        if (tool === 'subagents') {
          return {
            active: [],
            recent: [{ runId: 'legacy-run-no-child', sessionKey: PRIMARY_CHILD, status: 'done' }],
          };
        }
        if (tool === 'sessions_history') {
          expect(args?.sessionKey).toBe(PRIMARY_CHILD);
          return { messages: reply('Matched by runId') };
        }
        return {};
      });
      const app = await buildApp({ invokeGatewayToolMock });
      const stranded = await strandRun(app, { runId: 'legacy-run-no-child', ranForMs: 5 * MINUTE });
      expect(stranded.run?.childSessionKey).toBeUndefined();
      expect(stranded.run?.runId).toBe('legacy-run-no-child');

      const mod = await import('./kanban.js');
      await mod.resumeKanbanRuns();
      await pollOnce(3_000, async () => {
        expect((await storedTask(stranded.id)).status).toBe('review');
      });

      const completed = await storedTask(stranded.id);
      expect(completed.run?.status).toBe('done');
      expect(completed.run?.childSessionKey).toBe(PRIMARY_CHILD);
      expect(completed.result).toBe('Matched by runId');
      expect(callsTo(invokeGatewayToolMock, 'sessions_history')).toBe(1);
    });

    it('marks a done subagent without a child key unavailable, and retry-result stays 503', async () => {
      let runKey = '';
      const invokeGatewayToolMock = vi.fn(async (tool: string) => {
        if (tool === 'subagents') return { recent: [{ label: runKey, status: 'done' }] };
        if (tool === 'sessions_history') return { messages: reply('Should not be read') };
        return {};
      });
      const app = await buildApp({ invokeGatewayToolMock });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const stranded = await strandRun(app, { ranForMs: 5 * MINUTE });
      runKey = stranded.run!.sessionKey;

      const mod = await import('./kanban.js');
      await mod.resumeKanbanRuns();
      await pollOnce(3_000, () => expect(warn).toHaveBeenCalledTimes(1));
      await pollOnce(5_000, () => expect(warn).toHaveBeenCalledTimes(2));
      await pollOnce(10_000, async () => {
        expect((await storedTask(stranded.id)).run?.resultUnavailable).toBe(true);
      });
      expect(warn).toHaveBeenCalledTimes(3);

      const failed = await storedTask(stranded.id);
      expect(failed.status).toBe('todo');
      expect(failed.run?.status).toBe('error');
      expect(failed.run?.error).toBe('Result unavailable');
      expect(failed.run?.resultUnavailable).toBe(true);
      expect(failed.result).toBeUndefined();
      expect(failed.run?.childSessionKey).toBeUndefined();
      expect(callsTo(invokeGatewayToolMock, 'sessions_history')).toBe(0);

      const res = await app.request(`/api/kanban/tasks/${stranded.id}/retry-result`, json({
        version: failed.version,
        sessionKey: failed.run!.sessionKey,
      }));
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ error: 'result_unavailable' });

      const after = await storedTask(stranded.id);
      expect(after.status).toBe('todo');
      expect(after.version).toBe(failed.version);
      expect(after.run?.resultUnavailable).toBe(true);
      expect(after.run?.status).toBe('error');
      expect(after.result).toBeUndefined();
      expect(callsTo(invokeGatewayToolMock, 'sessions_history')).toBe(0);
    });

    it('keeps polling a recent run whose child is not listed yet, then completes when it appears', async () => {
      let runKey = '';
      let listed: Array<Record<string, unknown>> = [];
      const invokeGatewayToolMock = vi.fn(async (tool: string) => {
        if (tool === 'subagents') return { active: [], recent: listed };
        if (tool === 'sessions_history') return { messages: reply('Found on a later poll') };
        return {};
      });
      const app = await buildApp({ invokeGatewayToolMock });
      const stranded = await strandRun(app, { ranForMs: 5 * MINUTE });
      runKey = stranded.run!.sessionKey;

      const mod = await import('./kanban.js');
      await mod.resumeKanbanRuns();
      await pollOnce(3_000, () => expect(callsTo(invokeGatewayToolMock, 'subagents')).toBe(1));

      const waiting = await storedTask(stranded.id);
      expect(waiting.status).toBe('in-progress');
      expect(waiting.run?.status).toBe('running');
      expect(callsTo(invokeGatewayToolMock, 'sessions_history')).toBe(0);
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      listed = [{ label: runKey, childSessionKey: PRIMARY_CHILD, status: 'done' }];
      await pollOnce(5_000, async () => {
        expect((await storedTask(stranded.id)).status).toBe('review');
      });

      const completed = await storedTask(stranded.id);
      expect(completed.result).toBe('Found on a later poll');
      expect(completed.run?.status).toBe('done');
      expect(completed.run?.childSessionKey).toBe(PRIMARY_CHILD);
      expect(callsTo(invokeGatewayToolMock, 'sessions_history')).toBe(1);
    });

    it('counts the age of an expired legacy run on the first poll and times it out on the next', async () => {
      const invokeGatewayToolMock = vi.fn(async (tool: string) => {
        if (tool === 'subagents') return { active: [], recent: [] };
        if (tool === 'sessions_history') return { messages: reply('Should not be read') };
        return {};
      });
      const app = await buildApp({ invokeGatewayToolMock });
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const stranded = await strandRun(app, { ranForMs: 2 * HOUR });

      const mod = await import('./kanban.js');
      await expect(mod.resumeKanbanRuns()).resolves.toBe(1);
      await pollOnce(3_000, () => expect(callsTo(invokeGatewayToolMock, 'subagents')).toBe(1));

      const waiting = await storedTask(stranded.id);
      expect(waiting.status).toBe('in-progress');
      expect(waiting.run?.status).toBe('running');
      expect(callsTo(invokeGatewayToolMock, 'sessions_history')).toBe(0);
      expect(callsTo(invokeGatewayToolMock, 'subagents')).toBe(1);

      await pollOnce(5_000, async () => {
        expect((await storedTask(stranded.id)).run?.status).toBe('error');
      });

      const failed = await storedTask(stranded.id);
      expect(failed.status).toBe('todo');
      expect(failed.run?.error).toBe('Run timed out (polling limit reached)');
      expect(failed.result).toBeUndefined();
      expect(callsTo(invokeGatewayToolMock, 'subagents')).toBe(1);
      expect(callsTo(invokeGatewayToolMock, 'sessions_history')).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('a reused child session with two completed turns and no runId', () => {
    const finalReplyAt = (text: string, timestamp: number) => ({
      role: 'assistant',
      content: [{ type: 'text', text }],
      stopReason: 'stop',
      timestamp,
    });

    const userAt = (content: string, timestamp: number) => ({
      role: 'user',
      content,
      timestamp,
    });

    async function expectResultUnavailable(taskId: string): Promise<KanbanTask> {
      const { getKanbanStore } = await import('../lib/kanban-store.js');
      const store = getKanbanStore();
      const failed = await store.getTask(taskId);
      expect(failed.status).toBe('todo');
      expect(failed.run?.status).toBe('error');
      expect(failed.run?.error).toBe('Result unavailable');
      expect(failed.run?.resultUnavailable).toBe(true);
      expect(failed.result).toBeUndefined();
      expect(await store.listProposals()).toHaveLength(0);
      return failed;
    }

    async function retryResult(app: Hono, task: KanbanTask): Promise<Response> {
      return app.request(`/api/kanban/tasks/${task.id}/retry-result`, json({
        version: task.version,
        sessionKey: task.run!.sessionKey,
      }));
    }

    it('rejects two completed turns inside the run window as ambiguous on retry and retry-result', async () => {
      let history: Array<Record<string, unknown>> = [];
      let reads = 0;
      const invokeGatewayToolMock = vi.fn(async (tool: string) => {
        if (tool === 'subagents') {
          return { active: [], recent: [{ childSessionKey: PRIMARY_CHILD, status: 'done' }] };
        }
        if (tool === 'sessions_history') {
          reads += 1;
          if (reads === 1) throw new Error('History unavailable');
          return { messages: history };
        }
        return {};
      });
      const app = await buildApp({ invokeGatewayToolMock });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const stranded = await strandRun(app, { childSessionKey: PRIMARY_CHILD, ranForMs: 5 * MINUTE });
      const startedAt = stranded.run!.startedAt;
      history = [
        userAt('Turn 1 request', startedAt + 60_000),
        finalReplyAt('Turn 1 result\n[kanban:create]{"title":"Turn 1 would leak"}[/kanban:create]', startedAt + 61_000),
        userAt('Turn 2 request', startedAt + 120_000),
        finalReplyAt('Turn 2 result\n[kanban:create]{"title":"Turn 2 would leak"}[/kanban:create]', startedAt + 121_000),
      ];

      const mod = await import('./kanban.js');
      await mod.resumeKanbanRuns();
      await pollOnce(3_000, () => expect(warn).toHaveBeenCalledTimes(1));
      await pollOnce(5_000, () => expect(warn).toHaveBeenCalledTimes(2));
      await pollOnce(10_000, async () => {
        expect((await storedTask(stranded.id)).run?.resultUnavailable).toBe(true);
      });
      expect(warn).toHaveBeenCalledTimes(3);
      expect(reads).toBe(3);

      const failed = await expectResultUnavailable(stranded.id);
      const res = await retryResult(app, failed);
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ error: 'result_unavailable' });
      const after = await storedTask(stranded.id);
      expect(after.status).toBe('todo');
      expect(after.version).toBe(failed.version);
      expect(after.run?.resultUnavailable).toBe(true);
      expect(after.result).toBeUndefined();
      expect(reads).toBe(4);
      const { getKanbanStore } = await import('../lib/kanban-store.js');
      expect(await getKanbanStore().listProposals()).toHaveLength(0);
    });

    it('rejects two final assistant replies inside the run window without user messages as ambiguous', async () => {
      let history: Array<Record<string, unknown>> = [];
      let reads = 0;
      const invokeGatewayToolMock = vi.fn(async (tool: string) => {
        if (tool === 'subagents') {
          return { active: [], recent: [{ childSessionKey: PRIMARY_CHILD, status: 'done' }] };
        }
        if (tool === 'sessions_history') {
          reads += 1;
          if (reads === 1) throw new Error('History unavailable');
          return { messages: history };
        }
        return {};
      });
      const app = await buildApp({ invokeGatewayToolMock });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const stranded = await strandRun(app, { childSessionKey: PRIMARY_CHILD, ranForMs: 5 * MINUTE });
      const startedAt = stranded.run!.startedAt;
      history = [
        finalReplyAt('Bare reply one\n[kanban:create]{"title":"Bare one would leak"}[/kanban:create]', startedAt + 60_000),
        finalReplyAt('Bare reply two\n[kanban:create]{"title":"Bare two would leak"}[/kanban:create]', startedAt + 120_000),
      ];

      const mod = await import('./kanban.js');
      await mod.resumeKanbanRuns();
      await pollOnce(3_000, () => expect(warn).toHaveBeenCalledTimes(1));
      await pollOnce(5_000, () => expect(warn).toHaveBeenCalledTimes(2));
      await pollOnce(10_000, async () => {
        expect((await storedTask(stranded.id)).run?.resultUnavailable).toBe(true);
      });
      expect(warn).toHaveBeenCalledTimes(3);
      expect(reads).toBe(3);

      const failed = await expectResultUnavailable(stranded.id);
      const res = await retryResult(app, failed);
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ error: 'result_unavailable' });
      const after = await storedTask(stranded.id);
      expect(after.status).toBe('todo');
      expect(after.run?.resultUnavailable).toBe(true);
      expect(after.result).toBeUndefined();
      expect(reads).toBe(4);
      const { getKanbanStore } = await import('../lib/kanban-store.js');
      expect(await getKanbanStore().listProposals()).toHaveLength(0);
    });

    it('attributes only the in-window turn when the child was reused after the run ended', async () => {
      let history: Array<Record<string, unknown>> = [];
      let reads = 0;
      const invokeGatewayToolMock = vi.fn(async (tool: string) => {
        if (tool === 'subagents') {
          return { active: [], recent: [{ childSessionKey: PRIMARY_CHILD, status: 'done' }] };
        }
        if (tool === 'sessions_history') {
          reads += 1;
          if (reads === 1) throw new Error('History unavailable');
          return { messages: history };
        }
        return {};
      });
      const app = await buildApp({ invokeGatewayToolMock });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const stranded = await strandRun(app, { childSessionKey: PRIMARY_CHILD, ranForMs: 5 * MINUTE });
      const startedAt = stranded.run!.startedAt;
      history = [
        userAt('Current request', startedAt + 60_000),
        finalReplyAt('Turn 1 result\n[kanban:create]{"title":"Turn one proposal"}[/kanban:create]', startedAt + 61_000),
        userAt('Later request', startedAt + 360_000),
        finalReplyAt('Turn 2 unrelated\n[kanban:create]{"title":"Must not leak"}[/kanban:create]', startedAt + 361_000),
      ];

      const mod = await import('./kanban.js');
      await mod.resumeKanbanRuns();
      await pollOnce(3_000, () => expect(warn).toHaveBeenCalledTimes(1));
      await pollOnce(5_000, async () => {
        expect((await storedTask(stranded.id)).status).toBe('review');
      });

      const completed = await storedTask(stranded.id);
      expect(completed.result).toBe('Turn 1 result');
      expect(completed.run?.status).toBe('done');
      expect(reads).toBe(2);
      expect(warn).toHaveBeenCalledTimes(1);
      const { getKanbanStore } = await import('../lib/kanban-store.js');
      const proposals = await getKanbanStore().listProposals();
      expect(proposals).toHaveLength(1);
      expect(proposals[0].payload.title).toBe('Turn one proposal');
      expect(proposals.some((proposal) => proposal.payload.title === 'Must not leak')).toBe(false);
    });

    it('attributes only the in-window turn on retry-result after later turns happened after the run ended', async () => {
      let history: Array<Record<string, unknown>> = [];
      let failReads = true;
      const invokeGatewayToolMock = vi.fn(async (tool: string) => {
        if (tool === 'subagents') {
          return { active: [], recent: [{ childSessionKey: PRIMARY_CHILD, status: 'done' }] };
        }
        if (tool === 'sessions_history') {
          if (failReads) throw new Error('History unavailable');
          return { messages: history };
        }
        return {};
      });
      const app = await buildApp({ invokeGatewayToolMock });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const stranded = await strandRun(app, { childSessionKey: PRIMARY_CHILD, ranForMs: 5 * MINUTE });
      const startedAt = stranded.run!.startedAt;
      history = [
        userAt('Current request', startedAt + 60_000),
        finalReplyAt('Turn 1 result\n[kanban:create]{"title":"Turn one retry proposal"}[/kanban:create]', startedAt + 61_000),
        userAt('Later request', startedAt + 360_000),
        finalReplyAt('Turn 2 unrelated\n[kanban:create]{"title":"Must not leak on retry"}[/kanban:create]', startedAt + 361_000),
      ];

      const mod = await import('./kanban.js');
      await mod.resumeKanbanRuns();
      await pollOnce(3_000, () => expect(warn).toHaveBeenCalledTimes(1));
      await pollOnce(5_000, () => expect(warn).toHaveBeenCalledTimes(2));
      await pollOnce(10_000, async () => {
        expect((await storedTask(stranded.id)).run?.resultUnavailable).toBe(true);
      });
      expect(warn).toHaveBeenCalledTimes(3);

      const failed = await expectResultUnavailable(stranded.id);
      failReads = false;
      const res = await retryResult(app, failed);
      expect(res.status).toBe(200);
      const completed = await res.json() as KanbanTask;
      expect(completed.status).toBe('review');
      expect(completed.result).toBe('Turn 1 result');
      expect(completed.run?.status).toBe('done');
      expect(completed.run?.resultUnavailable).toBeUndefined();
      const { getKanbanStore } = await import('../lib/kanban-store.js');
      const proposals = await getKanbanStore().listProposals();
      expect(proposals).toHaveLength(1);
      expect(proposals[0].payload.title).toBe('Turn one retry proposal');
      expect(proposals.some((proposal) => proposal.payload.title === 'Must not leak on retry')).toBe(false);
    });

    it('attributes only the in-window turn when an older completed turn happened before the run started', async () => {
      let history: Array<Record<string, unknown>> = [];
      let reads = 0;
      const invokeGatewayToolMock = vi.fn(async (tool: string) => {
        if (tool === 'subagents') {
          return { active: [], recent: [{ childSessionKey: PRIMARY_CHILD, status: 'done' }] };
        }
        if (tool === 'sessions_history') {
          reads += 1;
          if (reads === 1) throw new Error('History unavailable');
          return { messages: history };
        }
        return {};
      });
      const app = await buildApp({ invokeGatewayToolMock });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const stranded = await strandRun(app, { childSessionKey: PRIMARY_CHILD, ranForMs: 5 * MINUTE });
      const startedAt = stranded.run!.startedAt;
      history = [
        userAt('Older request', startedAt - 120_000),
        finalReplyAt('Older result\n[kanban:create]{"title":"Older must not leak"}[/kanban:create]', startedAt - 119_000),
        userAt('Current request', startedAt + 60_000),
        finalReplyAt('In-window result\n[kanban:create]{"title":"In-window proposal"}[/kanban:create]', startedAt + 61_000),
      ];

      const mod = await import('./kanban.js');
      await mod.resumeKanbanRuns();
      await pollOnce(3_000, () => expect(warn).toHaveBeenCalledTimes(1));
      await pollOnce(5_000, async () => {
        expect((await storedTask(stranded.id)).status).toBe('review');
      });

      const completed = await storedTask(stranded.id);
      expect(completed.result).toBe('In-window result');
      expect(completed.run?.status).toBe('done');
      expect(reads).toBe(2);
      const { getKanbanStore } = await import('../lib/kanban-store.js');
      const proposals = await getKanbanStore().listProposals();
      expect(proposals).toHaveLength(1);
      expect(proposals[0].payload.title).toBe('In-window proposal');
      expect(proposals.some((proposal) => proposal.payload.title === 'Older must not leak')).toBe(false);
    });

    it('does not fabricate an empty result on manual retry-result for a legacy run without a runId', async () => {
      let readable = false;
      const invokeGatewayToolMock = vi.fn(async (tool: string) => {
        if (tool === 'subagents') {
          return { active: [], recent: [{ childSessionKey: PRIMARY_CHILD, status: 'done' }] };
        }
        if (tool === 'sessions_history') {
          if (!readable) throw new Error('History unavailable');
          return { messages: [] };
        }
        return {};
      });
      const app = await buildApp({ invokeGatewayToolMock });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const stranded = await strandRun(app, { childSessionKey: PRIMARY_CHILD, ranForMs: 5 * MINUTE });

      const mod = await import('./kanban.js');
      await mod.resumeKanbanRuns();
      await pollOnce(3_000, () => expect(warn).toHaveBeenCalledTimes(1));
      await pollOnce(5_000, () => expect(warn).toHaveBeenCalledTimes(2));
      await pollOnce(10_000, async () => {
        expect((await storedTask(stranded.id)).run?.resultUnavailable).toBe(true);
      });
      const failed = await expectResultUnavailable(stranded.id);

      readable = true;
      const res = await retryResult(app, failed);
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ error: 'result_unavailable' });
      const after = await storedTask(stranded.id);
      expect(after.status).toBe('todo');
      expect(after.run?.resultUnavailable).toBe(true);
      expect(after.result).toBeUndefined();
      expect(after.result).not.toBe('Completed (no result text)');
      const { getKanbanStore } = await import('../lib/kanban-store.js');
      expect(await getKanbanStore().listProposals()).toHaveLength(0);
    });

    it('does not treat an empty retry history as confirmed when the legacy run has a runId', async () => {
      let reads = 0;
      const invokeGatewayToolMock = vi.fn(async (tool: string) => {
        if (tool === 'subagents') {
          return {
            active: [],
            recent: [{ childSessionKey: PRIMARY_CHILD, status: 'done', runId: 'legacy-run-with-id' }],
          };
        }
        if (tool === 'sessions_history') {
          reads += 1;
          if (reads === 1) throw new Error('History unavailable');
          return { messages: [] };
        }
        return {};
      });
      const app = await buildApp({ invokeGatewayToolMock });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const stranded = await strandRun(app, {
        childSessionKey: PRIMARY_CHILD,
        runId: 'legacy-run-with-id',
        ranForMs: 5 * MINUTE,
      });

      const mod = await import('./kanban.js');
      await mod.resumeKanbanRuns();
      await pollOnce(3_000, () => expect(warn).toHaveBeenCalledTimes(1));
      await pollOnce(5_000, () => expect(warn).toHaveBeenCalledTimes(2));
      await pollOnce(10_000, async () => {
        expect((await storedTask(stranded.id)).run?.resultUnavailable).toBe(true);
      });
      expect(warn).toHaveBeenCalledTimes(3);
      expect(reads).toBe(3);
      const failed = await expectResultUnavailable(stranded.id);
      expect(failed.run?.runId).toBe('legacy-run-with-id');
      expect(failed.result).not.toBe('Completed (no result text)');
    });

    it('does not treat an empty retry history as confirmed on an assigned-root run', async () => {
      let reads = 0;
      const gatewayRpcMock = vi.fn(async (method: string) => {
        if (method === 'sessions.list') {
          return { sessions: [{ sessionKey: 'agent:reviewer:main' }, { sessionKey: CHILD, status: 'done' }] };
        }
        if (method === 'sessions.get') {
          reads += 1;
          if (reads === 1) throw new Error('History unavailable');
          return { messages: [] };
        }
        return {};
      });
      const app = await buildApp({ gatewayRpcMock, executionMode: 'fallback' });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const stranded = await strandRun(app, {
        assignee: 'agent:reviewer',
        childSessionKey: CHILD,
        ranForMs: 5 * MINUTE,
      });

      const mod = await import('./kanban.js');
      await mod.resumeKanbanRuns();
      await pollOnce(3_000, () => expect(warn).toHaveBeenCalledTimes(1));
      await pollOnce(5_000, () => expect(warn).toHaveBeenCalledTimes(2));
      await pollOnce(10_000, async () => {
        expect((await storedTask(stranded.id)).run?.resultUnavailable).toBe(true);
      });
      expect(warn).toHaveBeenCalledTimes(3);
      expect(callsTo(gatewayRpcMock, 'sessions.get')).toBe(3);

      const failed = await storedTask(stranded.id);
      expect(failed.status).toBe('todo');
      expect(failed.run?.status).toBe('error');
      expect(failed.run?.error).toBe('Result unavailable');
      expect(failed.run?.resultUnavailable).toBe(true);
      expect(failed.run?.parentSessionKey).toBe('agent:reviewer:main');
      expect(failed.result).toBeUndefined();
      expect(callsTo(gatewayRpcMock, 'sessions.send')).toBe(0);
      expect(gatewayRpcMock).toHaveBeenCalledWith('sessions.get', { key: CHILD, limit: 3, includeTools: true });
      expect(gatewayRpcMock).toHaveBeenCalledWith('sessions.get', { key: CHILD, limit: 100, includeTools: true });
    });

    it('treats a whitespace-only in-window final reply as ambiguous during finish retries', async () => {
      let history: Array<Record<string, unknown>> = [];
      let reads = 0;
      const invokeGatewayToolMock = vi.fn(async (tool: string) => {
        if (tool === 'subagents') {
          return { active: [], recent: [{ childSessionKey: PRIMARY_CHILD, status: 'done' }] };
        }
        if (tool === 'sessions_history') {
          reads += 1;
          if (reads === 1) throw new Error('History unavailable');
          return { messages: history };
        }
        return {};
      });
      const app = await buildApp({ invokeGatewayToolMock });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const stranded = await strandRun(app, { childSessionKey: PRIMARY_CHILD, ranForMs: 5 * MINUTE });
      const startedAt = stranded.run!.startedAt;
      history = [
        userAt('Older request', startedAt - 60_000),
        finalReplyAt('Earlier unrelated result', startedAt - 59_000),
        userAt('Current request', startedAt + 60_000),
        { role: 'assistant', content: '   ', stopReason: 'stop', timestamp: startedAt + 61_000 },
      ];

      const mod = await import('./kanban.js');
      await mod.resumeKanbanRuns();
      await pollOnce(3_000, () => expect(warn).toHaveBeenCalledTimes(1));
      await pollOnce(5_000, () => expect(warn).toHaveBeenCalledTimes(2));
      await pollOnce(10_000, async () => {
        expect((await storedTask(stranded.id)).run?.resultUnavailable).toBe(true);
      });
      expect(reads).toBe(3);
      const failed = await expectResultUnavailable(stranded.id);
      expect(failed.result).not.toBe('Earlier unrelated result');
      expect(failed.result).not.toBe('Completed (no result text)');
    });

    it('rejects a whitespace-only in-window final reply on manual retry-result', async () => {
      let history: Array<Record<string, unknown>> = [];
      let readable = false;
      const invokeGatewayToolMock = vi.fn(async (tool: string) => {
        if (tool === 'subagents') {
          return { active: [], recent: [{ childSessionKey: PRIMARY_CHILD, status: 'done' }] };
        }
        if (tool === 'sessions_history') {
          if (!readable) throw new Error('History unavailable');
          return { messages: history };
        }
        return {};
      });
      const app = await buildApp({ invokeGatewayToolMock });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const stranded = await strandRun(app, { childSessionKey: PRIMARY_CHILD, ranForMs: 5 * MINUTE });
      const startedAt = stranded.run!.startedAt;
      history = [
        userAt('Older request', startedAt - 60_000),
        finalReplyAt('Earlier unrelated result', startedAt - 59_000),
        userAt('Current request', startedAt + 60_000),
        { role: 'assistant', content: '   ', stopReason: 'stop', timestamp: startedAt + 61_000 },
      ];

      const mod = await import('./kanban.js');
      await mod.resumeKanbanRuns();
      await pollOnce(3_000, () => expect(warn).toHaveBeenCalledTimes(1));
      await pollOnce(5_000, () => expect(warn).toHaveBeenCalledTimes(2));
      await pollOnce(10_000, async () => {
        expect((await storedTask(stranded.id)).run?.resultUnavailable).toBe(true);
      });
      const failed = await expectResultUnavailable(stranded.id);

      readable = true;
      const res = await retryResult(app, failed);
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ error: 'result_unavailable' });
      const after = await storedTask(stranded.id);
      expect(after.status).toBe('todo');
      expect(after.run?.resultUnavailable).toBe(true);
      expect(after.result).toBeUndefined();
      expect(after.result).not.toBe('Earlier unrelated result');
      expect(after.result).not.toBe('Completed (no result text)');
    });
  });
});

// ── POST /api/kanban/tasks/:id/approve ───────────────────────────────

describe('POST /api/kanban/tasks/:id/approve', () => {
  it('approves a review task', async () => {
    const app = await buildApp();
    const task = await createTask(app, { status: 'todo' });
    // Move to review
    await app.request(`/api/kanban/tasks/${task.id}`, jsonPatch({
      version: 1,
      status: 'review',
    }));

    const res = await app.request(`/api/kanban/tasks/${task.id}/approve`, json({}));
    expect(res.status).toBe(200);
    const body = await res.json() as KanbanTask;
    expect(body.status).toBe('done');
  });

  it('approves with a note', async () => {
    const app = await buildApp();
    const task = await createTask(app, { status: 'todo' });
    await app.request(`/api/kanban/tasks/${task.id}`, jsonPatch({
      version: 1,
      status: 'review',
    }));

    const res = await app.request(`/api/kanban/tasks/${task.id}/approve`, json({
      note: 'Ship it!',
    }));
    expect(res.status).toBe(200);
    const body = await res.json() as KanbanTask;
    expect(body.feedback.length).toBe(1);
    expect(body.feedback[0].note).toBe('Ship it!');
  });

  it('accepts empty body', async () => {
    const app = await buildApp();
    const task = await createTask(app, { status: 'todo' });
    await app.request(`/api/kanban/tasks/${task.id}`, jsonPatch({
      version: 1,
      status: 'review',
    }));

    const res = await app.request(`/api/kanban/tasks/${task.id}/approve`, {
      method: 'POST',
    });
    expect(res.status).toBe(200);
  });

  it('returns 409 for non-review task', async () => {
    const app = await buildApp();
    const task = await createTask(app, { status: 'todo' });

    const res = await app.request(`/api/kanban/tasks/${task.id}/approve`, json({}));
    expect(res.status).toBe(409);
    const body = await res.json() as { error: string; details: string };
    expect(body.error).toBe('invalid_transition');
    expect(body.details).toBe('This task is not waiting for review. It is in To do.');
  });

  it('returns 404 for missing task', async () => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/tasks/missing/approve', json({}));
    expect(res.status).toBe(404);
  });

  it('approves when the version matches the one reviewed', async () => {
    const app = await buildApp();
    const task = await createTask(app, { status: 'todo' });
    const moved = await (await app.request(`/api/kanban/tasks/${task.id}`, jsonPatch({ version: 1, status: 'review' }))).json() as KanbanTask;

    const res = await app.request(`/api/kanban/tasks/${task.id}/approve`, json({ version: moved.version }));
    expect(res.status).toBe(200);
    expect((await res.json() as KanbanTask).status).toBe('done');
  });

  it('returns 409 and leaves the task in review when it changed since the review', async () => {
    const app = await buildApp();
    const task = await createTask(app, { status: 'todo' });
    const seen = await (await app.request(`/api/kanban/tasks/${task.id}`, jsonPatch({ version: 1, status: 'review' }))).json() as KanbanTask;
    await app.request(`/api/kanban/tasks/${task.id}`, jsonPatch({ version: seen.version, result: 'A newer result' }));

    const res = await app.request(`/api/kanban/tasks/${task.id}/approve`, json({ version: seen.version }));
    expect(res.status).toBe(409);
    const body = await res.json() as { error: string; details: string; serverVersion: number; latest: KanbanTask };
    expect(body.error).toBe('version_conflict');
    expect(body.details).toMatch(/changed since you reviewed it/);
    expect(body.serverVersion).toBe(seen.version + 1);
    expect(body.latest.status).toBe('review');
  });

  it('rejects a version that is not a positive integer', async () => {
    const app = await buildApp();
    const task = await createTask(app, { status: 'todo' });
    const res = await app.request(`/api/kanban/tasks/${task.id}/approve`, json({ version: 'latest' }));
    expect(res.status).toBe(400);
  });
});

// ── POST /api/kanban/tasks/:id/reject ────────────────────────────────

describe('POST /api/kanban/tasks/:id/reject', () => {
  it('rejects a review task with required note', async () => {
    const app = await buildApp();
    const task = await createTask(app, { status: 'todo' });
    await app.request(`/api/kanban/tasks/${task.id}`, jsonPatch({
      version: 1,
      status: 'review',
    }));

    const res = await app.request(`/api/kanban/tasks/${task.id}/reject`, json({
      note: 'Needs more work',
    }));
    expect(res.status).toBe(200);
    const body = await res.json() as KanbanTask;
    expect(body.status).toBe('todo');
    expect(body.feedback.length).toBe(1);
    expect(body.feedback[0].note).toBe('Needs more work');
  });

  it('returns 400 when note is missing', async () => {
    const app = await buildApp();
    const task = await createTask(app, { status: 'todo' });
    await app.request(`/api/kanban/tasks/${task.id}`, jsonPatch({
      version: 1,
      status: 'review',
    }));

    const res = await app.request(`/api/kanban/tasks/${task.id}/reject`, json({}));
    expect(res.status).toBe(400);
  });

  it('starts the agent on the note in the same request', async () => {
    const launchMock = vi.fn(async ({ label, parentSessionKey }: { label: string; parentSessionKey: string; task: string }) => ({
      sessionKey: buildMockRootSessionKey(label), parentSessionKey, knownSessionKeysBefore: [parentSessionKey],
    }));
    vi.doMock('../lib/kanban-subagent-fallback.js', () => ({ buildKanbanFallbackRunKey: buildMockRootSessionKey, launchKanbanFallbackSubagentViaRpc: launchMock }));
    const app = await buildApp();
    const task = await createTask(app, { status: 'review', assignee: 'agent:reviewer' });

    const res = await app.request(`/api/kanban/tasks/${task.id}/reject`, json({ note: 'Make it about snow', start: true, version: task.version }));
    expect(res.status).toBe(200);
    const started = await res.json() as KanbanTask;
    expect(started).toMatchObject({ status: 'in-progress', run: { status: 'running' }, feedback: [{ note: 'Make it about snow' }] });
    expect(started).not.toHaveProperty('startError');
    await waitInRealTime(() => expect(launchMock).toHaveBeenCalledTimes(1));
    expect(launchMock.mock.calls[0][0].task).toContain('Make it about snow');
  });

  it('only returns a task that no agent has', async () => {
    const app = await buildApp();
    const task = await createTask(app, { status: 'review', assignee: 'operator' });
    const back = await (await app.request(`/api/kanban/tasks/${task.id}/reject`, json({ note: 'Again', start: true }))).json() as KanbanTask;
    expect(back.status).toBe('todo');
    expect(back.run).toBeUndefined();
  });

  it('keeps the note and says on the card why the agent did not start', async () => {
    const app = await buildApp({ gatewayRpcMock: vi.fn(async (method: string) => (method === 'sessions.list' ? { sessions: [] } : {})) });
    const task = await createTask(app, { status: 'review', assignee: 'agent:reviewer' });

    const res = await app.request(`/api/kanban/tasks/${task.id}/reject`, json({ note: 'Make it about snow', start: true }));
    expect(res.status).toBe(200);
    const why = 'Parent agent session not found: agent:reviewer:main';
    expect(await res.json()).toMatchObject({ status: 'todo', startError: { error: 'invalid_execution_target', details: why } });

    // Whoever opens the board later sees it as well
    const later = await (await app.request(`/api/kanban/tasks/${task.id}`)).json() as KanbanTask;
    expect(later).toMatchObject({ status: 'todo', feedback: [{ note: 'Make it about snow' }], run: { status: 'error', error: why } });
    expect(later).not.toHaveProperty('startError');
  });

  it('returns 400 when note is empty string', async () => {
    const app = await buildApp();
    const task = await createTask(app, { status: 'todo' });
    await app.request(`/api/kanban/tasks/${task.id}`, jsonPatch({
      version: 1,
      status: 'review',
    }));

    const res = await app.request(`/api/kanban/tasks/${task.id}/reject`, json({
      note: '',
    }));
    expect(res.status).toBe(400);
  });

  it('returns 409 for non-review task', async () => {
    const app = await buildApp();
    const task = await createTask(app, { status: 'todo' });

    const res = await app.request(`/api/kanban/tasks/${task.id}/reject`, json({
      note: 'nope',
    }));
    expect(res.status).toBe(409);
    expect((await res.json() as { details: string }).details).toBe('This task is not waiting for review. It is in To do.');

    // A column the operator renamed is named as they typed it
    const columns = [
      { key: 'backlog', title: 'Backlog', visible: true },
      { key: 'todo', title: 'Up next', visible: true },
      { key: 'in-progress', title: 'In Progress', visible: true },
      { key: 'review', title: 'Review', visible: true },
      { key: 'done', title: 'Done', visible: true },
    ];
    expect((await app.request('/api/kanban/config', jsonPut({ columns }))).status).toBe(200);
    const renamed = await app.request(`/api/kanban/tasks/${task.id}/reject`, json({ note: 'nope' }));
    expect((await renamed.json() as { details: string }).details).toBe('This task is not waiting for review. It is in Up next.');
  });

  it('returns 404 for missing task', async () => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/tasks/missing/reject', json({
      note: 'nope',
    }));
    expect(res.status).toBe(404);
  });

  it('returns 400 for invalid JSON', async () => {
    const app = await buildApp();
    const task = await createTask(app);
    const res = await app.request(`/api/kanban/tasks/${task.id}/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not json',
    });
    expect(res.status).toBe(400);
  });
});

// ── POST /api/kanban/tasks/:id/abort ─────────────────────────────────

describe('POST /api/kanban/tasks/:id/abort', () => {
  it('aborts a running task', async () => {
    const app = await buildApp();
    const task = await createTask(app, { status: 'todo' });

    // Execute first
    await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));

    const res = await app.request(`/api/kanban/tasks/${task.id}/abort`, json({
      note: 'Taking too long',
    }));
    expect(res.status).toBe(200);
    const body = await res.json() as KanbanTask;
    expect(body.status).toBe('todo');
    expect(body.run!.status).toBe('aborted');
    expect(body.run!.endedAt).toBeGreaterThan(0);
    expect(body.feedback.length).toBe(1);
  });

  it('aborts without note', async () => {
    const app = await buildApp();
    const task = await createTask(app, { status: 'todo' });
    await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));

    const res = await app.request(`/api/kanban/tasks/${task.id}/abort`, {
      method: 'POST',
    });
    expect(res.status).toBe(200);
    const body = await res.json() as KanbanTask;
    expect(body.status).toBe('todo');
    expect(body.feedback.length).toBe(0);
  });

  describe('stops the agent session', () => {
    const childSessionKey = 'agent:reviewer:subagent:abort-child';

    /** An app whose fallback launch links a child session, and a gateway mock that records chat.abort calls. */
    async function buildAppWithChild(chatAbort?: () => Promise<unknown>) {
      // The first launch links childSessionKey; a card executed later gets a session of its own.
      let launches = 0;
      vi.doMock('../lib/kanban-subagent-fallback.js', () => ({
        buildKanbanFallbackRunKey: buildMockRootSessionKey,
        resolveKanbanFallbackParentSessionKey: vi.fn(() => 'agent:reviewer:main'),
        launchKanbanFallbackSubagentViaRpc: vi.fn(async ({ label, parentSessionKey }: { label: string; parentSessionKey: string }) => ({
          sessionKey: buildMockRootSessionKey(label),
          parentSessionKey,
          childSessionKey: launches++ === 0 ? childSessionKey : `${childSessionKey}-later`,
          knownSessionKeysBefore: [parentSessionKey],
          runId: 'run-abort',
        })),
      }));
      const gatewayRpcMock = vi.fn(async (method: string) => {
        if (method === 'chat.abort' && chatAbort) return chatAbort();
        if (method === 'sessions.list') return { sessions: [{ sessionKey: 'agent:reviewer:main' }] };
        return {};
      });
      const app = await buildApp({ executionMode: 'fallback', gatewayRpcMock });
      const task = await createTask(app, { status: 'todo', assignee: 'agent:reviewer' });
      await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
      await waitInRealTime(async () => {
        const latest = await (await app.request(`/api/kanban/tasks/${task.id}`)).json() as KanbanTask;
        expect(latest.run?.childSessionKey).toBe(childSessionKey);
      });
      return { app, task, gatewayRpcMock };
    }

    it('rejects a stale Desk confirmation before changing the task or stopping a replacement', async () => {
      const { app, task, gatewayRpcMock } = await buildAppWithChild();
      const res = await app.request(`/api/kanban/tasks/${task.id}/abort`, json({ expectedRunKey: 'old' }));
      expect(res.status).toBe(409);
      expect(gatewayRpcMock.mock.calls.some(([method]) => method === 'chat.abort')).toBe(false);
      const current = await (await app.request(`/api/kanban/tasks/${task.id}`)).json() as KanbanTask;
      expect(current.run?.status).toBe('running');
    });

    it('sends chat.abort for the run\'s child session', async () => {
      const { app, task, gatewayRpcMock } = await buildAppWithChild();

      const res = await app.request(`/api/kanban/tasks/${task.id}/abort`, json({ note: 'wrong way' }));
      expect(res.status).toBe(200);
      const body = await res.json() as KanbanTask;
      expect(body.status).toBe('todo');
      expect(body.run!.status).toBe('aborted');

      const abortCalls = gatewayRpcMock.mock.calls.filter((call) => call[0] === 'chat.abort');
      expect(abortCalls).toHaveLength(1);
      expect(abortCalls[0]).toEqual(['chat.abort', { sessionKey: childSessionKey, runId: 'run-abort' }, expect.any(Number)]);
    });

    it('still succeeds when the gateway call fails', async () => {
      const { app, task, gatewayRpcMock } = await buildAppWithChild(async () => {
        throw new Error('gateway down');
      });

      const res = await app.request(`/api/kanban/tasks/${task.id}/abort`, json({}));
      expect(res.status).toBe(200);
      const body = await res.json() as KanbanTask;
      expect(body.status).toBe('todo');
      expect(body.run!.status).toBe('aborted');
      expect(gatewayRpcMock.mock.calls.some((call) => call[0] === 'chat.abort')).toBe(true);
    });

    it('says on the stopped run when the gateway did not confirm the stop, outside the next run\'s notes', async () => {
      const { app, task } = await buildAppWithChild(async () => {
        throw new Error('Task run is not active on this connection');
      });
      const latest = async () => await (await app.request(`/api/kanban/tasks/${task.id}`)).json() as KanbanTask;

      const stopped = await (await app.request(`/api/kanban/tasks/${task.id}/abort`, json({}))).json() as KanbanTask;
      await waitInRealTime(async () => {
        expect((await latest()).run?.error).toMatch(/may still be working/);
      });
      expect(await latest()).toMatchObject({ status: 'todo', version: stopped.version + 1, feedback: [], run: { status: 'aborted' } });

      const unseen = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({ version: stopped.version }));
      expect(unseen.status).toBe(409);
      expect((await latest()).run?.error).toMatch(/may still be working/);

      const rerun = await (await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}))).json() as KanbanTask;
      expect(rerun.run).toMatchObject({ status: 'running' });
      expect(rerun.run?.error).toBeUndefined();
    });

    it('does not mark a newer run when the stop of an older one fails late', async () => {
      let fail!: (error: Error) => void;
      const { app, task } = await buildAppWithChild(() => new Promise((_resolve, reject) => { fail = reject; }));
      await app.request(`/api/kanban/tasks/${task.id}/abort`, json({}));
      await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      fail(new Error('Timed out'));
      await waitInRealTime(() => {
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('Could not stop agent session'), expect.any(Error));
      });
      const latest = await (await app.request(`/api/kanban/tasks/${task.id}`)).json() as KanbanTask;
      expect(latest.run).toMatchObject({ status: 'running' });
      expect(latest.run?.error).toBeUndefined();
    });

    it('answers without waiting for a gateway call that never returns', async () => {
      const { app, task } = await buildAppWithChild(() => new Promise(() => {}));

      const res = await app.request(`/api/kanban/tasks/${task.id}/abort`, json({}));
      expect(res.status).toBe(200);
    });

    it('sends nothing when the run has no child session key yet', async () => {
      const gatewayRpcMock = vi.fn(async (method: string) => {
        if (method === 'sessions.list') return { sessions: [{ sessionKey: 'agent:reviewer:main' }] };
        return {};
      });
      const app = await buildApp({ executionMode: 'fallback', gatewayRpcMock });
      const task = await createTask(app, { status: 'todo', assignee: 'agent:reviewer' });
      await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));

      const res = await app.request(`/api/kanban/tasks/${task.id}/abort`, json({}));
      expect(res.status).toBe(200);
      expect(gatewayRpcMock.mock.calls.some((call) => call[0] === 'chat.abort')).toBe(false);
    });

    describe('when the run ends while the launch is still in flight', () => {
      /** An app whose launch waits until the test releases it, then links a child session. */
      async function buildAppWithSlowLaunch() {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        vi.doMock('../lib/kanban-subagent-fallback.js', () => ({
          buildKanbanFallbackRunKey: buildMockRootSessionKey,
          resolveKanbanFallbackParentSessionKey: vi.fn(() => 'agent:reviewer:main'),
          launchKanbanFallbackSubagentViaRpc: vi.fn(async ({ label, parentSessionKey }: { label: string; parentSessionKey: string }) => {
            await gate;
            return {
              sessionKey: buildMockRootSessionKey(label),
              parentSessionKey,
              childSessionKey,
              knownSessionKeysBefore: [parentSessionKey],
              runId: 'run-late',
            };
          }),
        }));
        const gatewayRpcMock = vi.fn(async (method: string) => {
          if (method === 'sessions.list') return { sessions: [{ sessionKey: 'agent:reviewer:main' }] };
          return {};
        });
        const app = await buildApp({ executionMode: 'fallback', gatewayRpcMock });
        const task = await createTask(app, { status: 'todo', assignee: 'agent:reviewer' });
        const executed = await (await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}))).json() as KanbanTask;
        expect(executed.run?.status).toBe('running');
        expect(executed.run?.childSessionKey).toBeUndefined();
        return { app, task, executed, gatewayRpcMock, release };
      }

      function chatAbortCalls(gatewayRpcMock: { mock: { calls: unknown[][] } }) {
        return gatewayRpcMock.mock.calls.filter((call) => call[0] === 'chat.abort');
      }

      it('an abort sends nothing at first, then stops the child the launch started', async () => {
        const { app, task, gatewayRpcMock, release } = await buildAppWithSlowLaunch();

        const res = await app.request(`/api/kanban/tasks/${task.id}/abort`, json({}));
        expect(res.status).toBe(200);
        expect(chatAbortCalls(gatewayRpcMock)).toHaveLength(0);

        release();
        await waitInRealTime(() => {
          expect(chatAbortCalls(gatewayRpcMock)).toHaveLength(1);
        });
        expect(chatAbortCalls(gatewayRpcMock)[0]).toEqual(['chat.abort', { sessionKey: childSessionKey, runId: 'run-late' }, expect.any(Number)]);

        const latest = await (await app.request(`/api/kanban/tasks/${task.id}`)).json() as KanbanTask;
        expect(latest.status).toBe('todo');
        expect(latest.run?.status).toBe('aborted');
        expect(latest.run?.childSessionKey).toBeUndefined();
      });

      it('a move out of In Progress sends nothing at first, then stops the child the launch started', async () => {
        const { app, task, executed, gatewayRpcMock, release } = await buildAppWithSlowLaunch();

        const res = await app.request(`/api/kanban/tasks/${task.id}`, jsonPatch({
          version: executed.version,
          status: 'review',
        }));
        expect(res.status).toBe(200);
        expect(((await res.json()) as KanbanTask).run?.status).toBe('aborted');
        expect(chatAbortCalls(gatewayRpcMock)).toHaveLength(0);

        release();
        await waitInRealTime(() => {
          expect(chatAbortCalls(gatewayRpcMock)).toHaveLength(1);
        });
        expect(chatAbortCalls(gatewayRpcMock)[0]).toEqual(['chat.abort', { sessionKey: childSessionKey, runId: 'run-late' }, expect.any(Number)]);

        const latest = await (await app.request(`/api/kanban/tasks/${task.id}`)).json() as KanbanTask;
        expect(latest.status).toBe('review');
        expect(latest.run?.status).toBe('aborted');
      });

      it('a drag to another column behaves the same', async () => {
        const { app, task, executed, gatewayRpcMock, release } = await buildAppWithSlowLaunch();

        const res = await app.request(`/api/kanban/tasks/${task.id}/reorder`, json({
          version: executed.version,
          targetStatus: 'done',
          targetIndex: 0,
        }));
        expect(res.status).toBe(200);
        expect(chatAbortCalls(gatewayRpcMock)).toHaveLength(0);

        release();
        await waitInRealTime(() => {
          expect(chatAbortCalls(gatewayRpcMock)).toHaveLength(1);
        });
        expect(chatAbortCalls(gatewayRpcMock)[0]).toEqual(['chat.abort', { sessionKey: childSessionKey, runId: 'run-late' }, expect.any(Number)]);
      });

      it('leaves the child alone when the run is still going once the launch finishes', async () => {
        const { app, task, gatewayRpcMock, release } = await buildAppWithSlowLaunch();

        release();
        await waitInRealTime(async () => {
          const latest = await (await app.request(`/api/kanban/tasks/${task.id}`)).json() as KanbanTask;
          expect(latest.run?.childSessionKey).toBe(childSessionKey);
        });

        const latest = await (await app.request(`/api/kanban/tasks/${task.id}`)).json() as KanbanTask;
        expect(latest.run?.status).toBe('running');
        expect(chatAbortCalls(gatewayRpcMock)).toHaveLength(0);
      });
    });

    describe('when a running card is moved out of In Progress instead', () => {
      async function latestOf(app: Awaited<ReturnType<typeof buildApp>>, id: string) {
        return await (await app.request(`/api/kanban/tasks/${id}`)).json() as KanbanTask;
      }

      function chatAbortCalls(gatewayRpcMock: { mock: { calls: unknown[][] } }) {
        return gatewayRpcMock.mock.calls.filter((call) => call[0] === 'chat.abort');
      }

      it('a PATCH of the status ends the run and sends chat.abort for the child session', async () => {
        const { app, task, gatewayRpcMock } = await buildAppWithChild();
        const running = await latestOf(app, task.id);

        const res = await app.request(`/api/kanban/tasks/${task.id}`, jsonPatch({
          version: running.version,
          status: 'review',
        }));
        expect(res.status).toBe(200);
        const body = await res.json() as KanbanTask;
        expect(body.status).toBe('review');
        expect(body.run!.status).toBe('aborted');
        expect(body.run!.endedAt).toBeGreaterThan(0);

        const abortCalls = chatAbortCalls(gatewayRpcMock);
        expect(abortCalls).toHaveLength(1);
        expect(abortCalls[0]).toEqual(['chat.abort', { sessionKey: childSessionKey, runId: 'run-abort' }, expect.any(Number)]);
      });

      it('a drag to another column ends the run and sends chat.abort for the child session', async () => {
        const { app, task, gatewayRpcMock } = await buildAppWithChild();
        const running = await latestOf(app, task.id);

        const res = await app.request(`/api/kanban/tasks/${task.id}/reorder`, json({
          version: running.version,
          targetStatus: 'done',
          targetIndex: 0,
        }));
        expect(res.status).toBe(200);
        const body = await res.json() as KanbanTask;
        expect(body.status).toBe('done');
        expect(body.run!.status).toBe('aborted');

        const abortCalls = chatAbortCalls(gatewayRpcMock);
        expect(abortCalls).toHaveLength(1);
        expect(abortCalls[0]).toEqual(['chat.abort', { sessionKey: childSessionKey, runId: 'run-abort' }, expect.any(Number)]);
      });

      it('still succeeds when the gateway call fails', async () => {
        const { app, task, gatewayRpcMock } = await buildAppWithChild(async () => {
          throw new Error('gateway down');
        });
        const running = await latestOf(app, task.id);

        const res = await app.request(`/api/kanban/tasks/${task.id}`, jsonPatch({
          version: running.version,
          status: 'todo',
        }));
        expect(res.status).toBe(200);
        const body = await res.json() as KanbanTask;
        expect(body.run!.status).toBe('aborted');
        expect(chatAbortCalls(gatewayRpcMock)).toHaveLength(1);
      });

      it('sends nothing for an edit that leaves the card in In Progress', async () => {
        const { app, task, gatewayRpcMock } = await buildAppWithChild();
        const running = await latestOf(app, task.id);

        const edited = await app.request(`/api/kanban/tasks/${task.id}`, jsonPatch({
          version: running.version,
          title: 'Renamed while running',
        }));
        expect(edited.status).toBe(200);
        const afterEdit = await edited.json() as KanbanTask;
        expect(afterEdit.run!.status).toBe('running');

        const reordered = await app.request(`/api/kanban/tasks/${task.id}/reorder`, json({
          version: afterEdit.version,
          targetStatus: 'in-progress',
          targetIndex: 0,
        }));
        expect(reordered.status).toBe(200);
        const afterReorder = await reordered.json() as KanbanTask;
        expect(afterReorder.status).toBe('in-progress');
        expect(afterReorder.run!.status).toBe('running');

        expect(chatAbortCalls(gatewayRpcMock)).toHaveLength(0);
      });

      it('sends nothing when the card of an already aborted run is moved again', async () => {
        const { app, task, gatewayRpcMock } = await buildAppWithChild();
        const abortRes = await app.request(`/api/kanban/tasks/${task.id}/abort`, json({}));
        const aborted = await abortRes.json() as KanbanTask;
        expect(chatAbortCalls(gatewayRpcMock)).toHaveLength(1);

        const res = await app.request(`/api/kanban/tasks/${task.id}`, jsonPatch({
          version: aborted.version,
          status: 'review',
        }));
        expect(res.status).toBe(200);
        expect(chatAbortCalls(gatewayRpcMock)).toHaveLength(1);
      });

      it('ends the run but sends nothing when the run has no child session key yet', async () => {
        const gatewayRpcMock = vi.fn(async (method: string) => {
          if (method === 'sessions.list') return { sessions: [{ sessionKey: 'agent:reviewer:main' }] };
          return {};
        });
        const app = await buildApp({ executionMode: 'fallback', gatewayRpcMock });
        const task = await createTask(app, { status: 'todo', assignee: 'agent:reviewer' });
        const executed = await (await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}))).json() as KanbanTask;

        const res = await app.request(`/api/kanban/tasks/${task.id}`, jsonPatch({
          version: executed.version,
          status: 'review',
        }));
        expect(res.status).toBe(200);
        const body = await res.json() as KanbanTask;
        expect(body.run!.status).toBe('aborted');
        expect(chatAbortCalls(gatewayRpcMock)).toHaveLength(0);
      });

      async function proposeUpdate(app: Awaited<ReturnType<typeof buildApp>>, payload: Record<string, unknown>) {
        const res = await app.request('/api/kanban/proposals', json({
          type: 'update',
          payload,
          proposedBy: 'agent:codex',
        }));
        expect(res.status).toBe(201);
        return await res.json() as { id: string; status: string };
      }

      it('approving a proposal that moves the card ends the run and sends chat.abort for the child session', async () => {
        const { app, task, gatewayRpcMock } = await buildAppWithChild();
        const proposal = await proposeUpdate(app, { id: task.id, status: 'done' });
        expect(chatAbortCalls(gatewayRpcMock)).toHaveLength(0);

        const res = await app.request(`/api/kanban/proposals/${proposal.id}/approve`, { method: 'POST' });
        expect(res.status).toBe(200);
        const body = await res.json() as { task: KanbanTask };
        expect(body.task.status).toBe('done');
        expect(body.task.run!.status).toBe('aborted');
        expect(body.task.run!.endedAt).toBeGreaterThan(0);

        const abortCalls = chatAbortCalls(gatewayRpcMock);
        expect(abortCalls).toHaveLength(1);
        expect(abortCalls[0]).toEqual(['chat.abort', { sessionKey: childSessionKey, runId: 'run-abort' }, expect.any(Number)]);
      });

      it('approving a proposal that only changes the title sends nothing and the run keeps running', async () => {
        const { app, task, gatewayRpcMock } = await buildAppWithChild();
        const proposal = await proposeUpdate(app, { id: task.id, title: 'Retitled by agent' });

        const res = await app.request(`/api/kanban/proposals/${proposal.id}/approve`, { method: 'POST' });
        expect(res.status).toBe(200);
        const body = await res.json() as { task: KanbanTask };
        expect(body.task.title).toBe('Retitled by agent');
        expect(body.task.run!.status).toBe('running');
        expect(chatAbortCalls(gatewayRpcMock)).toHaveLength(0);
      });

      it('a proposal the board applies at once (auto mode) stops the agent too', async () => {
        const { app, task, gatewayRpcMock } = await buildAppWithChild();
        await app.request('/api/kanban/config', jsonPut({ proposalPolicy: 'auto' }));

        const proposal = await proposeUpdate(app, { id: task.id, status: 'todo' });
        expect(proposal.status).toBe('approved');

        const latest = await latestOf(app, task.id);
        expect(latest.status).toBe('todo');
        expect(latest.run!.status).toBe('aborted');
        const abortCalls = chatAbortCalls(gatewayRpcMock);
        expect(abortCalls).toHaveLength(1);
        expect(abortCalls[0]).toEqual(['chat.abort', { sessionKey: childSessionKey, runId: 'run-abort' }, expect.any(Number)]);
      });

      describe('with markers from another card\'s result (auto mode)', () => {
        /** Card B runs; card A runs and completes through the API with `resultText` for a marker on B. */
        async function completeOtherCardWith(markerFor: (taskId: string) => string) {
          const { app, task, gatewayRpcMock } = await buildAppWithChild();
          await app.request('/api/kanban/config', jsonPut({ proposalPolicy: 'auto' }));

          const other = await createTask(app, { status: 'todo', assignee: 'agent:reviewer' });
          const executed = await (await app.request(`/api/kanban/tasks/${other.id}/execute`, json({}))).json() as KanbanTask;
          // Complete only after the launch has linked its child, so a late link cannot send its own chat.abort.
          await waitInRealTime(async () => {
            expect((await latestOf(app, other.id)).run?.childSessionKey).toBe(`${childSessionKey}-later`);
          });
          const res = await app.request(`/api/kanban/tasks/${other.id}/complete`, json({
            sessionKey: executed.run!.sessionKey,
            result: `Done.\n${markerFor(task.id)}`,
          }));
          expect(res.status).toBe(200);
          return { app, task, gatewayRpcMock };
        }

        it('a marker that moves the running card sends one chat.abort for its child session', async () => {
          const { app, task, gatewayRpcMock } = await completeOtherCardWith(
            (id) => `[kanban:update]{"id":"${id}","status":"todo"}[/kanban:update]`,
          );

          const latest = await latestOf(app, task.id);
          expect(latest.status).toBe('todo');
          expect(latest.run!.status).toBe('aborted');
          const abortCalls = chatAbortCalls(gatewayRpcMock);
          expect(abortCalls).toHaveLength(1);
          expect(abortCalls[0]).toEqual(['chat.abort', { sessionKey: childSessionKey, runId: 'run-abort' }, expect.any(Number)]);
        });

        it('a marker that only changes the title sends none and the run keeps running', async () => {
          const { app, task, gatewayRpcMock } = await completeOtherCardWith(
            (id) => `[kanban:update]{"id":"${id}","title":"Retitled by marker"}[/kanban:update]`,
          );

          const latest = await latestOf(app, task.id);
          expect(latest.title).toBe('Retitled by marker');
          expect(latest.run!.status).toBe('running');
          expect(chatAbortCalls(gatewayRpcMock)).toHaveLength(0);
        });
      });

      it('still answers 404 for a missing task', async () => {
        const app = await buildApp();
        const res = await app.request('/api/kanban/tasks/missing', jsonPatch({ version: 1, status: 'review' }));
        expect(res.status).toBe(404);
        const reorder = await app.request('/api/kanban/tasks/missing/reorder', json({
          version: 1,
          targetStatus: 'review',
          targetIndex: 0,
        }));
        expect(reorder.status).toBe(404);
      });
    });
  });

  it('returns 409 for non-in-progress task', async () => {
    const app = await buildApp();
    const task = await createTask(app, { status: 'todo' });

    const res = await app.request(`/api/kanban/tasks/${task.id}/abort`, json({}));
    expect(res.status).toBe(409);
    const body = await res.json() as { error: string; details: string };
    expect(body.error).toBe('invalid_transition');
    expect(body.details).toBe('This task is not running. It is in To do.');
  });

  it('returns 404 for missing task', async () => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/tasks/missing/abort', json({}));
    expect(res.status).toBe(404);
  });
});

// ── GET /api/kanban/proposals ─────────────────────────────────────────

describe('GET /api/kanban/proposals', () => {
  it('returns empty list when no proposals', async () => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/proposals');
    expect(res.status).toBe(200);
    const body = await res.json() as { proposals: unknown[] };
    expect(body.proposals).toEqual([]);
  });

  it('returns pending proposals', async () => {
    const app = await buildApp();
    await app.request('/api/kanban/proposals', json({
      type: 'create',
      payload: { title: 'Test' },
      proposedBy: 'agent:codex',
    }));

    const res = await app.request('/api/kanban/proposals?status=pending');
    expect(res.status).toBe(200);
    const body = await res.json() as { proposals: unknown[] };
    expect(body.proposals).toHaveLength(1);
  });

  it('filters by status', async () => {
    const app = await buildApp();
    const createRes = await app.request('/api/kanban/proposals', json({
      type: 'create',
      payload: { title: 'Test' },
      proposedBy: 'agent:codex',
    }));
    const proposal = await createRes.json() as { id: string };

    // Approve it
    await app.request(`/api/kanban/proposals/${proposal.id}/approve`, { method: 'POST' });

    // Should not appear in pending
    const res = await app.request('/api/kanban/proposals?status=pending');
    const body = await res.json() as { proposals: unknown[] };
    expect(body.proposals).toHaveLength(0);

    // Should appear in approved
    const res2 = await app.request('/api/kanban/proposals?status=approved');
    const body2 = await res2.json() as { proposals: unknown[] };
    expect(body2.proposals).toHaveLength(1);
  });

  it('returns 400 for invalid status', async () => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/proposals?status=invalid');
    expect(res.status).toBe(400);
  });
});

// ── POST /api/kanban/proposals ───────────────────────────────────────

describe('POST /api/kanban/proposals', () => {
  it('creates a create proposal', async () => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/proposals', json({
      type: 'create',
      payload: { title: 'New task', priority: 'high' },
      proposedBy: 'agent:codex',
    }));
    expect(res.status).toBe(201);
    const body = await res.json() as { id: string; type: string; status: string };
    expect(body.type).toBe('create');
    expect(body.status).toBe('pending');
    expect(body.id).toBeTruthy();
  });

  it('canonicalizes assignee in the returned payload', async () => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/proposals', json({
      type: 'create',
      payload: { title: 'New task', assignee: 'agent:designer:main' },
      proposedBy: 'agent:codex',
    }));
    expect(res.status).toBe(201);
    const body = await res.json() as { payload: { assignee?: string } };
    expect(body.payload.assignee).toBe('agent:designer');
  });

  it('creates an update proposal', async () => {
    const app = await buildApp();
    const task = await createTask(app);

    const res = await app.request('/api/kanban/proposals', json({
      type: 'update',
      payload: { id: task.id, status: 'done' },
      proposedBy: 'agent:codex',
    }));
    expect(res.status).toBe(201);
    const body = await res.json() as { type: string; status: string };
    expect(body.type).toBe('update');
  });

  it('returns 400 for create payload without title', async () => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/proposals', json({
      type: 'create',
      payload: { priority: 'high' },
      proposedBy: 'agent:codex',
    }));
    expect(res.status).toBe(400);
  });

  it('returns 400 for update payload without id', async () => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/proposals', json({
      type: 'update',
      payload: { status: 'done' },
      proposedBy: 'agent:codex',
    }));
    expect(res.status).toBe(400);
  });

  it('returns 404 for update referencing nonexistent task', async () => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/proposals', json({
      type: 'update',
      payload: { id: 'nonexistent', status: 'done' },
      proposedBy: 'agent:codex',
    }));
    expect(res.status).toBe(404);
  });

  it('returns 400 for invalid JSON', async () => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/proposals', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not json',
    });
    expect(res.status).toBe(400);
  });

  it('returns 400 for missing type', async () => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/proposals', json({
      payload: { title: 'test' },
      proposedBy: 'agent:codex',
    }));
    expect(res.status).toBe(400);
  });

  it('returns 400 for invalid custom status on create proposal', async () => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/proposals', json({
      type: 'create',
      payload: { title: 'Bad proposal', status: 'blocked' },
      proposedBy: 'agent:codex',
    }));
    expect(res.status).toBe(400);
  });

  it('accepts configured custom status on create proposal', async () => {
    const app = await buildApp();
    const cfgRes = await app.request('/api/kanban/config', jsonPut({
      columns: [
        { key: 'backlog', title: 'Backlog', visible: true },
        { key: 'todo', title: 'To Do', visible: true },
        { key: 'in-progress', title: 'In Progress', visible: true },
        { key: 'review', title: 'Review', visible: true },
        { key: 'blocked', title: 'Blocked', visible: true },
        { key: 'done', title: 'Done', visible: true },
      ],
    }));
    expect(cfgRes.status).toBe(200);

    const res = await app.request('/api/kanban/proposals', json({
      type: 'create',
      payload: { title: 'Blocked proposal', status: 'blocked' },
      proposedBy: 'agent:codex',
    }));
    expect(res.status).toBe(201);
    const body = await res.json() as { status: string; type: string };
    expect(body.status).toBe('pending');
    expect(body.type).toBe('create');
  });

  it('returns 400 for invalid custom status on update proposal', async () => {
    const app = await buildApp();
    const task = await createTask(app);

    const res = await app.request('/api/kanban/proposals', json({
      type: 'update',
      payload: { id: task.id, status: 'blocked' },
      proposedBy: 'agent:codex',
    }));
    expect(res.status).toBe(400);
  });

  it('accepts configured custom status on update proposal', async () => {
    const app = await buildApp();
    const cfgRes = await app.request('/api/kanban/config', jsonPut({
      columns: [
        { key: 'backlog', title: 'Backlog', visible: true },
        { key: 'todo', title: 'To Do', visible: true },
        { key: 'in-progress', title: 'In Progress', visible: true },
        { key: 'review', title: 'Review', visible: true },
        { key: 'blocked', title: 'Blocked', visible: true },
        { key: 'done', title: 'Done', visible: true },
      ],
    }));
    expect(cfgRes.status).toBe(200);
    const task = await createTask(app);

    const res = await app.request('/api/kanban/proposals', json({
      type: 'update',
      payload: { id: task.id, status: 'blocked' },
      proposedBy: 'agent:codex',
    }));
    expect(res.status).toBe(201);
    const proposal = await res.json() as { id: string };

    const approveRes = await app.request(`/api/kanban/proposals/${proposal.id}/approve`, { method: 'POST' });
    expect(approveRes.status).toBe(200);
    const approveBody = await approveRes.json() as { task: KanbanTask };
    expect(approveBody.task.status).toBe('blocked');
  });
});

// ── POST /api/kanban/proposals/:id/approve ───────────────────────────

describe('POST /api/kanban/proposals/:id/approve', () => {
  it('approves a create proposal and returns task', async () => {
    const app = await buildApp();
    const createRes = await app.request('/api/kanban/proposals', json({
      type: 'create',
      payload: { title: 'Approve me', priority: 'high' },
      proposedBy: 'agent:codex',
    }));
    const proposal = await createRes.json() as { id: string };

    const res = await app.request(`/api/kanban/proposals/${proposal.id}/approve`, { method: 'POST' });
    expect(res.status).toBe(200);
    const body = await res.json() as { proposal: { status: string }; task: KanbanTask };
    expect(body.proposal.status).toBe('approved');
    expect(body.task.title).toBe('Approve me');
    expect(body.task.id).toBeTruthy();
  });

  it('approves an update proposal', async () => {
    const app = await buildApp();
    const task = await createTask(app, { title: 'Original' });

    const createRes = await app.request('/api/kanban/proposals', json({
      type: 'update',
      payload: { id: task.id, title: 'Updated' },
      proposedBy: 'agent:codex',
    }));
    const proposal = await createRes.json() as { id: string };

    const res = await app.request(`/api/kanban/proposals/${proposal.id}/approve`, { method: 'POST' });
    expect(res.status).toBe(200);
    const body = await res.json() as { proposal: { status: string }; task: KanbanTask };
    expect(body.task.title).toBe('Updated');
  });

  it('returns 404 for missing proposal', async () => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/proposals/nonexistent/approve', { method: 'POST' });
    expect(res.status).toBe(404);
  });

  it('returns 409 for already-approved proposal', async () => {
    const app = await buildApp();
    const createRes = await app.request('/api/kanban/proposals', json({
      type: 'create',
      payload: { title: 'Double approve' },
      proposedBy: 'agent:codex',
    }));
    const proposal = await createRes.json() as { id: string };

    await app.request(`/api/kanban/proposals/${proposal.id}/approve`, { method: 'POST' });
    const res = await app.request(`/api/kanban/proposals/${proposal.id}/approve`, { method: 'POST' });
    expect(res.status).toBe(409);
    const body = await res.json() as { error: string };
    expect(body.error).toBe('already_resolved');
  });
});

// ── POST /api/kanban/proposals/:id/reject ────────────────────────────

describe('POST /api/kanban/proposals/:id/reject', () => {
  it('rejects a proposal with reason', async () => {
    const app = await buildApp();
    const createRes = await app.request('/api/kanban/proposals', json({
      type: 'create',
      payload: { title: 'Reject me' },
      proposedBy: 'agent:codex',
    }));
    const proposal = await createRes.json() as { id: string };

    const res = await app.request(`/api/kanban/proposals/${proposal.id}/reject`, json({
      reason: 'Not useful',
    }));
    expect(res.status).toBe(200);
    const body = await res.json() as { proposal: { status: string; reason: string } };
    expect(body.proposal.status).toBe('rejected');
    expect(body.proposal.reason).toBe('Not useful');
  });

  it('rejects without reason (empty body)', async () => {
    const app = await buildApp();
    const createRes = await app.request('/api/kanban/proposals', json({
      type: 'create',
      payload: { title: 'Reject' },
      proposedBy: 'agent:codex',
    }));
    const proposal = await createRes.json() as { id: string };

    const res = await app.request(`/api/kanban/proposals/${proposal.id}/reject`, { method: 'POST' });
    expect(res.status).toBe(200);
  });

  it('returns 404 for missing proposal', async () => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/proposals/nonexistent/reject', json({}));
    expect(res.status).toBe(404);
  });

  it('returns 409 for already-rejected proposal', async () => {
    const app = await buildApp();
    const createRes = await app.request('/api/kanban/proposals', json({
      type: 'create',
      payload: { title: 'Double reject' },
      proposedBy: 'agent:codex',
    }));
    const proposal = await createRes.json() as { id: string };

    await app.request(`/api/kanban/proposals/${proposal.id}/reject`, { method: 'POST' });
    const res = await app.request(`/api/kanban/proposals/${proposal.id}/reject`, { method: 'POST' });
    expect(res.status).toBe(409);
  });
});

// ── Auto mode proposals ──────────────────────────────────────────────

describe('proposal auto mode via HTTP', () => {
  it('auto mode creates task immediately', async () => {
    const app = await buildApp();

    // Set auto mode
    await app.request('/api/kanban/config', jsonPut({ proposalPolicy: 'auto' }));

    const res = await app.request('/api/kanban/proposals', json({
      type: 'create',
      payload: { title: 'Auto task' },
      proposedBy: 'agent:codex',
    }));
    expect(res.status).toBe(201);
    const body = await res.json() as { status: string; resultTaskId: string };
    expect(body.status).toBe('approved');
    expect(body.resultTaskId).toBeTruthy();

    // Verify task exists
    const listRes = await app.request('/api/kanban/tasks');
    const tasks = await listRes.json() as { items: KanbanTask[] };
    expect(tasks.items.some(t => t.title === 'Auto task')).toBe(true);
  });

  it('auto mode applies update immediately', async () => {
    const app = await buildApp();
    const task = await createTask(app, { title: 'Before' });

    await app.request('/api/kanban/config', jsonPut({ proposalPolicy: 'auto' }));

    const res = await app.request('/api/kanban/proposals', json({
      type: 'update',
      payload: { id: task.id, title: 'After auto' },
      proposedBy: 'agent:codex',
    }));
    expect(res.status).toBe(201);
    const body = await res.json() as { status: string };
    expect(body.status).toBe('approved');

    // Verify update applied
    const getRes = await app.request('/api/kanban/tasks');
    const tasks = await getRes.json() as { items: KanbanTask[] };
    const found = tasks.items.find(t => t.id === task.id);
    expect(found?.title).toBe('After auto');
  });
});

// ── POST /api/kanban/tasks/:id/complete (marker parsing) ─────────────

describe('POST /api/kanban/tasks/:id/complete — marker parsing', () => {
  async function setupRunningTask(app: Hono): Promise<KanbanTask> {
    const task = await createTask(app, { status: 'todo' });
    const execRes = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    return execRes.json() as Promise<KanbanTask>;
  }

  it('creates proposals from markers in result text', async () => {
    const app = await buildApp();
    const task = await setupRunningTask(app);

    const resultText = 'Task done.\n[kanban:create]{"title":"Follow-up task","priority":"high"}[/kanban:create]\nEnd.';
    const res = await app.request(`/api/kanban/tasks/${task.id}/complete`, json({
      sessionKey: task.run!.sessionKey,
      result: resultText,
    }));
    expect(res.status).toBe(200);

    // Verify proposal was created
    const proposalsRes = await app.request('/api/kanban/proposals?status=pending');
    const proposals = await proposalsRes.json() as { proposals: Array<{ type: string; payload: Record<string, unknown> }> };
    expect(proposals.proposals.length).toBeGreaterThanOrEqual(1);
    const found = proposals.proposals.find(p => p.payload.title === 'Follow-up task');
    expect(found).toBeDefined();
    expect(found!.type).toBe('create');
  });

  it('strips markers from stored result', async () => {
    const app = await buildApp();
    const task = await setupRunningTask(app);

    const resultText = 'Task done.\n[kanban:create]{"title":"Follow-up"}[/kanban:create]\nEnd.';
    const res = await app.request(`/api/kanban/tasks/${task.id}/complete`, json({
      sessionKey: task.run!.sessionKey,
      result: resultText,
    }));
    expect(res.status).toBe(200);
    const completed = await res.json() as KanbanTask;
    expect(completed.result).not.toContain('[kanban:create]');
    expect(completed.result).toContain('Task done.');
    expect(completed.result).toContain('End.');
  });

  it('handles result with no markers (no proposals, result unchanged)', async () => {
    const app = await buildApp();
    const task = await setupRunningTask(app);

    const resultText = 'All work completed successfully.';
    const res = await app.request(`/api/kanban/tasks/${task.id}/complete`, json({
      sessionKey: task.run!.sessionKey,
      result: resultText,
    }));
    expect(res.status).toBe(200);
    const completed = await res.json() as KanbanTask;
    expect(completed.result).toBe(resultText);

    const proposalsRes = await app.request('/api/kanban/proposals');
    const proposals = await proposalsRes.json() as { proposals: unknown[] };
    expect(proposals.proposals).toHaveLength(0);
  });

  it('handles invalid markers gracefully (result still stored)', async () => {
    const app = await buildApp();
    const task = await setupRunningTask(app);

    const resultText = 'Done.\n[kanban:create]{bad json}[/kanban:create]\nFinished.';
    const res = await app.request(`/api/kanban/tasks/${task.id}/complete`, json({
      sessionKey: task.run!.sessionKey,
      result: resultText,
    }));
    expect(res.status).toBe(200);
    const completed = await res.json() as KanbanTask;
    // Invalid markers are not parsed but still stripped by the regex
    expect(completed.result).toBeDefined();

    // No proposals from invalid markers
    const proposalsRes = await app.request('/api/kanban/proposals');
    const proposals = await proposalsRes.json() as { proposals: unknown[] };
    expect(proposals.proposals).toHaveLength(0);
  });

  it('does not parse markers when error is provided', async () => {
    const app = await buildApp();
    const task = await setupRunningTask(app);

    const resultText = '[kanban:create]{"title":"Should not be created"}[/kanban:create]';
    const res = await app.request(`/api/kanban/tasks/${task.id}/complete`, json({
      sessionKey: task.run!.sessionKey,
      result: resultText,
      error: 'Task failed',
    }));
    expect(res.status).toBe(200);

    const proposalsRes = await app.request('/api/kanban/proposals');
    const proposals = await proposalsRes.json() as { proposals: unknown[] };
    expect(proposals.proposals).toHaveLength(0);
  });

  it('handles multiple markers (create + update)', async () => {
    const app = await buildApp();
    // Create an existing task for the update marker to reference
    const existingTask = await createTask(app, { title: 'Existing task' });
    const task = await setupRunningTask(app);

    const resultText = [
      'Work done.',
      `[kanban:create]{"title":"New task from agent"}[/kanban:create]`,
      `[kanban:update]{"id":"${existingTask.id}","status":"done"}[/kanban:update]`,
      'Finished.',
    ].join('\n');

    const res = await app.request(`/api/kanban/tasks/${task.id}/complete`, json({
      sessionKey: task.run!.sessionKey,
      result: resultText,
    }));
    expect(res.status).toBe(200);

    const proposalsRes = await app.request('/api/kanban/proposals');
    const proposals = await proposalsRes.json() as { proposals: Array<{ type: string }> };
    expect(proposals.proposals).toHaveLength(2);
    expect(proposals.proposals.some(p => p.type === 'create')).toBe(true);
    expect(proposals.proposals.some(p => p.type === 'update')).toBe(true);
  });
});

// ── POST /api/kanban/tasks/:id/complete (run key integrity) ─────────

describe('POST /api/kanban/tasks/:id/complete — run key integrity', () => {
  /**
   * Run the poller's first check under simulated time, then wait in real time for what the test
   * asserts. The poller first looks 3 seconds after it is scheduled, and the fallback launch can
   * schedule it in the background after execute answers, so this waits for the timer first.
   * Simulated time stops at that first check and never reaches the next one 5 seconds later:
   * a first check that fails, with only a retry succeeding, still fails the test, as with the
   * old 3.2-second real sleep, which left little of the 5-second budget on a slow CI machine.
   */
  async function runFirstPoll(settled: () => void | Promise<void>): Promise<void> {
    await waitInRealTime(() => expect(vi.getTimerCount()).toBeGreaterThan(0));
    await vi.advanceTimersByTimeAsync(3_000);
    await waitInRealTime(settled);
  }

  async function setupRunningTask(app: Hono): Promise<KanbanTask> {
    const task = await createTask(app, { status: 'todo' });
    const execRes = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    return execRes.json() as Promise<KanbanTask>;
  }

  it('returns 400 when sessionKey is missing', async () => {
    const app = await buildApp();
    const task = await setupRunningTask(app);

    const res = await app.request(`/api/kanban/tasks/${task.id}/complete`, json({
      result: 'done',
    }));
    expect(res.status).toBe(400);

    const proposalsRes = await app.request('/api/kanban/proposals');
    const proposals = await proposalsRes.json() as { proposals: unknown[] };
    expect(proposals.proposals).toHaveLength(0);

    const tasksRes = await app.request('/api/kanban/tasks');
    const tasks = await tasksRes.json() as { items: KanbanTask[] };
    const latest = tasks.items.find((item) => item.id === task.id);
    expect(latest?.status).toBe('in-progress');
    expect(latest?.run?.sessionKey).toBe(task.run?.sessionKey);
  });

  it('rejects mismatched sessionKey and does not persist proposals', async () => {
    const app = await buildApp();
    const task = await setupRunningTask(app);

    const res = await app.request(`/api/kanban/tasks/${task.id}/complete`, json({
      sessionKey: `${task.run!.sessionKey}-stale`,
      result: '[kanban:create]{"title":"stale follow-up"}[/kanban:create]',
    }));
    expect(res.status).toBe(409);

    const proposalsRes = await app.request('/api/kanban/proposals');
    const proposals = await proposalsRes.json() as { proposals: unknown[] };
    expect(proposals.proposals).toHaveLength(0);

    const tasksRes = await app.request('/api/kanban/tasks');
    const tasks = await tasksRes.json() as { items: KanbanTask[] };
    const latest = tasks.items.find((item) => item.id === task.id);
    expect(latest?.status).toBe('in-progress');
    expect(latest?.run?.status).toBe('running');
    expect(latest?.run?.sessionKey).toBe(task.run?.sessionKey);
    expect(latest?.result).toBeUndefined();
  });

  it('polls the exact child session returned by fallback launch without relying on label discovery', async () => {
    vi.useFakeTimers();
    const childSessionKey = 'agent:reviewer:subagent:exact-child';

    vi.doMock('../lib/kanban-subagent-fallback.js', () => ({
      buildKanbanFallbackRunKey: buildMockRootSessionKey,
      resolveKanbanFallbackParentSessionKey: vi.fn(() => 'agent:reviewer:main'),
      launchKanbanFallbackSubagentViaRpc: vi.fn(async ({ label, parentSessionKey }: { label: string; parentSessionKey: string }) => ({
        sessionKey: buildMockRootSessionKey(label),
        parentSessionKey,
        childSessionKey,
        knownSessionKeysBefore: [parentSessionKey],
        runId: 'run-exact-child',
      })),
    }));

    const gatewayRpcMock = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'sessions.list') {
        return {
          sessions: [
            { sessionKey: 'agent:reviewer:main' },
            {
              sessionKey: childSessionKey,
              status: 'done',
            },
          ],
        };
      }
      if (method === 'sessions.get') {
        expect(params?.key).toBe(childSessionKey);
        return {
          messages: [
            {
              role: 'assistant',
              content: 'Exact child done',
            },
          ],
        };
      }
      return {};
    });

    const app = await buildApp({ gatewayRpcMock, executionMode: 'fallback' });
    const task = await createTask(app, { status: 'todo', title: 'Exact child task', assignee: 'agent:reviewer' });

    const execRes = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    expect(execRes.status).toBe(200);

    await runFirstPoll(() => {
      expect(gatewayRpcMock).toHaveBeenCalledWith('sessions.send', expect.objectContaining({ key: 'agent:reviewer:main' }));
    });

    const tasksRes = await app.request('/api/kanban/tasks');
    const tasks = await tasksRes.json() as { items: KanbanTask[] };
    const completed = tasks.items.find((item) => item.id === task.id);
    expect(completed?.status).toBe('review');
    expect(completed?.run?.childSessionKey).toBe(childSessionKey);
    expect(completed?.result).toContain('Exact child done');

    const parentReportCall = (gatewayRpcMock as ReturnType<typeof vi.fn>).mock.calls.find(
      ([method, params]) => method === 'sessions.send' && params?.key === 'agent:reviewer:main'
    );
    expect(parentReportCall).toBeDefined();
    expect(parentReportCall?.[1]).toMatchObject({
      key: 'agent:reviewer:main',
    });
    expect(String((parentReportCall?.[1] as Record<string, unknown>).message ?? '')).toContain('Exact child task');
    expect(String((parentReportCall?.[1] as Record<string, unknown>).message ?? '')).toContain(childSessionKey);
    expect(String((parentReportCall?.[1] as Record<string, unknown>).message ?? '')).toContain('Exact child done');
  });

  function mockExactChildLaunch(childSessionKey: string, runId: string) {
    vi.doMock('../lib/kanban-subagent-fallback.js', () => ({
      buildKanbanFallbackRunKey: buildMockRootSessionKey,
      resolveKanbanFallbackParentSessionKey: vi.fn(() => 'agent:reviewer:main'),
      launchKanbanFallbackSubagentViaRpc: vi.fn(async ({ label, parentSessionKey }: { label: string; parentSessionKey: string }) => ({
        sessionKey: buildMockRootSessionKey(label),
        parentSessionKey,
        childSessionKey,
        knownSessionKeysBefore: [parentSessionKey],
        runId,
      })),
    }));
  }

  async function storedTaskById(app: Hono, id: string): Promise<KanbanTask> {
    return (await (await app.request(`/api/kanban/tasks/${id}`)).json()) as KanbanTask;
  }

  it('retries an unconfirmed create after persisted backoff, without sending the task twice', async () => {
    vi.useFakeTimers();
    vi.doUnmock('../lib/kanban-subagent-fallback.js');
    let creates = 0;
    const rpc = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === 'sessions.list') return { sessions: [{ key: 'agent:reviewer:main' }] };
      if (method === 'sessions.create') {
        if (++creates > 1) return { key: params.key };
        const { GatewayRpcTransportError } = await import('../lib/gateway-rpc.js');
        throw new GatewayRpcTransportError('create timed out');
      }
      if (method === 'sessions.send') return { runId: params.idempotencyKey };
      return {};
    });
    const since = Date.now();
    const app = await buildApp({ gatewayRpcMock: rpc });
    const task = await createTask(app, { status: 'todo', assignee: 'agent:reviewer' });
    expect((await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}))).status).toBe(200);
    await waitInRealTime(async () => {
      expect(await storedTaskById(app, task.id)).toMatchObject({ status: 'todo', run: { status: 'error' } });
    });
    expect(rpc.mock.calls.filter(([method]) => method === 'sessions.send')).toHaveLength(0);

    await (await import('./kanban.js')).cleanupKanbanPollers();
    vi.resetModules();
    const restarted = await buildApp({ gatewayRpcMock: rpc });
    const { makeKanbanLaunchRetryTick } = await import('./kanban.js');
    const ready = vi.fn(async () => false);
    const tick = makeKanbanLaunchRetryTick(since, ready);
    await tick();
    expect(creates).toBe(1);
    expect(ready).not.toHaveBeenCalled();
    vi.setSystemTime(Date.now() + 60_000);
    await tick();
    expect(creates).toBe(1);
    expect(ready).toHaveBeenCalledTimes(1);

    // Occupy the slot after the tick read its queue, but before the locked claim.
    const { getKanbanStore } = await import('../lib/kanban-store.js');
    const store = getKanbanStore();
    const blocker = await createTask(restarted, { title: 'Other task' });
    await makeKanbanLaunchRetryTick(since, async () => {
      await store.executeTask(blocker.id);
      return true;
    })();
    expect(creates).toBe(1);
    expect((await storedTaskById(restarted, task.id)).run?.launchRetry?.attempt).toBe(0);
    await store.abortTask(blocker.id);

    ready.mockResolvedValue(true);
    await Promise.all([tick(), tick(), makeKanbanLaunchRetryTick(since, async () => true)()]);
    await waitInRealTime(async () => {
      expect((await storedTaskById(restarted, task.id)).run?.runId).toMatch(/^kanban-subagent:/);
    });
    await makeKanbanLaunchRetryTick(since, async () => true)();
    expect(creates).toBe(2);
    expect(rpc.mock.calls.filter(([method]) => method === 'sessions.send')).toHaveLength(1);
  });

  it('stops after two retries with a persisted 60s then 120s backoff', async () => {
    vi.useFakeTimers();
    vi.doUnmock('../lib/kanban-subagent-fallback.js');
    const rpc = vi.fn(async (method: string) => {
      if (method === 'sessions.list') return { sessions: [{ key: 'agent:reviewer:main' }] };
      if (method === 'sessions.create') {
        const { GatewayRpcTransportError } = await import('../lib/gateway-rpc.js');
        throw new GatewayRpcTransportError('create timed out');
      }
      return {};
    });
    const since = Date.now();
    const app = await buildApp({ gatewayRpcMock: rpc });
    const task = await createTask(app, { status: 'todo', assignee: 'agent:reviewer' });
    expect((await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}))).status).toBe(200);
    const expectFailure = (attempt: number) => waitInRealTime(async () => {
      expect(await storedTaskById(app, task.id)).toMatchObject({
        status: 'todo', run: { status: 'error', launchRetry: { attempt } },
      });
    });
    const { makeKanbanLaunchRetryTick } = await import('./kanban.js');
    const tick = makeKanbanLaunchRetryTick(since, async () => true);
    const creates = () => rpc.mock.calls.filter(([method]) => method === 'sessions.create').length;
    await expectFailure(0);
    for (const [attempt, delay] of [[1, 60_000], [2, 120_000]]) {
      vi.setSystemTime(Date.now() + delay - 1);
      await tick();
      expect(creates()).toBe(attempt);
      vi.setSystemTime(Date.now() + 1);
      await tick();
      await expectFailure(attempt);
    }
    vi.setSystemTime(Date.now() + 600_000);
    await makeKanbanLaunchRetryTick(since, async () => true)();
    expect(creates()).toBe(3);
    expect(rpc.mock.calls.filter(([method]) => method === 'sessions.send')).toHaveLength(0);
  });

  it('will not submit an automatic retry stopped during session creation', async () => {
    vi.useFakeTimers();
    vi.doUnmock('../lib/kanban-subagent-fallback.js');
    let creates = 0;
    let permitCreate!: () => void;
    const createBarrier = new Promise<void>(resolve => { permitCreate = resolve; });
    const rpc = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === 'sessions.list') return { sessions: [{ key: 'agent:reviewer:main' }] };
      if (method === 'sessions.create') {
        if (++creates === 2) {
          await createBarrier;
          return { key: params.key };
        }
        const { GatewayRpcTransportError } = await import('../lib/gateway-rpc.js');
        throw new GatewayRpcTransportError('create timed out');
      }
      return {};
    });
    const since = Date.now();
    const app = await buildApp({ gatewayRpcMock: rpc });
    const task = await createTask(app, { status: 'todo', assignee: 'agent:reviewer' });
    expect((await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}))).status).toBe(200);
    await waitInRealTime(async () => {
      expect(await storedTaskById(app, task.id)).toMatchObject({ status: 'todo', run: { status: 'error' } });
    });
    const { cleanupKanbanPollers, makeKanbanLaunchRetryTick } = await import('./kanban.js');
    const tick = makeKanbanLaunchRetryTick(since, async () => true);
    vi.setSystemTime(Date.now() + 60_000);
    try {
      await tick();
      await waitInRealTime(() => expect(creates).toBe(2));
      const running = await storedTaskById(app, task.id);
      const stopped = await app.request(`/api/kanban/tasks/${task.id}/abort`, json({ sessionKey: running.run?.sessionKey }));
      expect(stopped.status).toBe(200);
    } finally {
      permitCreate();
    }
    await cleanupKanbanPollers();
    expect(await storedTaskById(app, task.id)).toMatchObject({ status: 'todo', run: { status: 'aborted' } });
    vi.setSystemTime(Date.now() + 600_000);
    await tick();
    expect(creates).toBe(2);
    expect(rpc.mock.calls.filter(([method]) => method === 'sessions.send')).toHaveLength(0);
  });

  it('never dispatches a child whose Stop identifiers cannot be saved', async () => {
    vi.doUnmock('../lib/kanban-subagent-fallback.js');
    const rpc = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === 'sessions.list') return { sessions: [{ key: 'agent:reviewer:main' }] };
      if (method === 'sessions.create') return { key: params.key, sessionId: 'physical-child' };
      return {};
    });
    const app = await buildApp({ gatewayRpcMock: rpc });
    const task = await createTask(app, { status: 'todo', assignee: 'agent:reviewer' });
    const { getKanbanStore } = await import('../lib/kanban-store.js');
    vi.spyOn(getKanbanStore(), 'attachRunIdentifiers').mockRejectedValueOnce(new Error('disk full'));
    expect((await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}))).status).toBe(200);
    await (await import('./kanban.js')).cleanupKanbanPollers();
    expect(await storedTaskById(app, task.id)).toMatchObject({ status: 'todo', run: { status: 'error' } });
    expect(rpc.mock.calls.map(([method]) => method)).toEqual(['sessions.list', 'sessions.create', 'sessions.delete']);
  });

  it.each(['late reply', 'polling limit'] as const)('reconciles an ambiguous send after restart through %s without relaunching', async (scenario) => {
    vi.useFakeTimers();
    vi.doUnmock('../lib/kanban-subagent-fallback.js');
    let childKey: string | undefined;
    let runId: string | undefined;
    let completed = false;
    const rpc = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === 'sessions.list') return { sessions: [
        { key: 'agent:reviewer:main' },
        ...(childKey ? [{ key: childKey, agentState: 'idle' }] : []),
      ] };
      if (method === 'sessions.create') {
        childKey = String(params.key);
        return { key: childKey };
      }
      if (method === 'sessions.send' && params.key === childKey) {
        runId = String(params.idempotencyKey);
        const { GatewayRpcTransportError } = await import('../lib/gateway-rpc.js');
        throw new GatewayRpcTransportError('Gateway RPC timeout after 10000ms calling sessions.send');
      }
      if (method === 'sessions.get' && params.key === childKey) {
        const reply = (id: string | undefined) => ({ role: 'assistant', content: 'Late accepted result', __openclaw: { runId: id, runTerminal: true } });
        return { messages: completed ? [reply(runId)] : scenario === 'polling limit' ? [reply('unrelated-run')] : [] };
      }
      return {};
    });
    const app = await buildApp({ gatewayRpcMock: rpc });
    const task = await createTask(app, { status: 'todo', assignee: 'agent:reviewer' });
    const execute = () => app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    expect((await execute()).status).toBe(200);
    await waitInRealTime(async () => {
      expect(await storedTaskById(app, task.id)).toMatchObject({ status: 'in-progress', run: {
        childSessionKey: childKey, runId, launchUnconfirmed: true,
      } });
    });

    const { cleanupKanbanPollers, resumeKanbanRuns, makeKanbanLaunchRetryTick } = await import('./kanban.js');
    await cleanupKanbanPollers();
    if (scenario === 'polling limit') vi.setSystemTime(Date.now() + 61 * 60_000);
    expect(await resumeKanbanRuns()).toBe(1);
    await runFirstPoll(() => {
      expect(rpc).toHaveBeenCalledWith('sessions.get', expect.objectContaining({ key: childKey }));
    });
    expect(await storedTaskById(app, task.id)).toMatchObject({ status: 'in-progress', run: { launchUnconfirmed: true } });
    expect((await execute()).status).toBe(409);

    const store = (await import('../lib/kanban-store.js')).getKanbanStore();
    const complete = vi.spyOn(store, 'completeRun');
    if (scenario === 'late reply') complete.mockRejectedValueOnce(new Error('disk full'));
    completed = true;
    await vi.advanceTimersByTimeAsync(5_000);
    if (scenario === 'late reply') {
      await waitInRealTime(() => expect(complete).toHaveBeenCalledTimes(1));
      completed = false;
      await vi.advanceTimersByTimeAsync(5_000);
      await waitInRealTime(async () => {
        expect(await storedTaskById(app, task.id)).toMatchObject({ status: 'review', result: 'Late accepted result' });
      });
    } else {
      expect(complete).not.toHaveBeenCalled();
      expect(await storedTaskById(app, task.id)).toMatchObject({ status: 'in-progress', run: { launchUnconfirmed: true } });
      expect(rpc.mock.calls.filter(([method]) => method === 'sessions.get')).toHaveLength(1);
      expect((await execute()).status).toBe(409);
    }
    await makeKanbanLaunchRetryTick(task.createdAt, async () => true)();
    expect(rpc.mock.calls.filter(([method, params]) => method === 'sessions.send' && params.key === childKey)).toHaveLength(1);
    expect(rpc.mock.calls.filter(([method]) => method === 'sessions.create')).toHaveLength(1);
    expect(rpc.mock.calls.map(([method]) => method)).not.toContain('sessions.delete');
    expect(rpc.mock.calls.map(([method]) => method)).not.toContain('chat.abort');
  });

  it('does not complete a freshly created child that looks idle before its run starts', async () => {
    vi.useFakeTimers();
    const childSessionKey = 'agent:reviewer:subagent:fresh-child';
    mockExactChildLaunch(childSessionKey, 'run-fresh');
    let phase: 'fresh' | 'busy' | 'done' = 'fresh';

    const gatewayRpcMock = vi.fn(async (method: string) => {
      if (method === 'sessions.list') {
        const child = phase === 'fresh'
          ? { sessionKey: childSessionKey, agentState: 'idle', busy: false, processing: false }
          : phase === 'busy'
            ? { sessionKey: childSessionKey, agentState: 'busy', busy: true, processing: true }
            : { sessionKey: childSessionKey, agentState: 'idle', busy: false, processing: false };
        return { sessions: [{ sessionKey: 'agent:reviewer:main' }, child] };
      }
      if (method === 'sessions.get') {
        return phase === 'done'
          ? { messages: [{ role: 'user', content: 'go' }, { role: 'assistant', content: 'Real result', stopReason: 'stop' }] }
          : { messages: [{ role: 'user', content: 'go' }] };
      }
      return {};
    });

    const app = await buildApp({ gatewayRpcMock, executionMode: 'fallback' });
    const task = await createTask(app, { status: 'todo', title: 'Fresh child task', assignee: 'agent:reviewer' });
    expect((await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}))).status).toBe(200);

    await runFirstPoll(() => {
      expect(gatewayRpcMock).toHaveBeenCalledWith('sessions.get', expect.objectContaining({ key: childSessionKey }));
    });
    let current = await storedTaskById(app, task.id);
    expect(current.status).toBe('in-progress');
    expect(current.result).toBeUndefined();

    phase = 'busy';
    await vi.advanceTimersByTimeAsync(5_000);
    current = await storedTaskById(app, task.id);
    expect(current.status).toBe('in-progress');

    phase = 'done';
    await vi.advanceTimersByTimeAsync(5_000);
    await waitInRealTime(async () => {
      const done = await storedTaskById(app, task.id);
      expect(done.status).toBe('review');
      expect(done.result).toBe('Real result');
    });
  });

  it('keeps every text block of the final reply, including markers after the first block', async () => {
    vi.useFakeTimers();
    const childSessionKey = 'agent:reviewer:subagent:multi-block';
    mockExactChildLaunch(childSessionKey, 'run-multi');

    const gatewayRpcMock = vi.fn(async (method: string) => {
      if (method === 'sessions.list') {
        return { sessions: [{ sessionKey: 'agent:reviewer:main' }, { sessionKey: childSessionKey, status: 'done' }] };
      }
      if (method === 'sessions.get') {
        return {
          messages: [{
            role: 'assistant',
            content: [
              { type: 'text', text: 'Part one. ' },
              { type: 'tool_use', name: 'noop' },
              { type: 'text', text: 'Part two.\n[kanban:create]{"title":"From block two"}[/kanban:create]' },
            ],
          }],
        };
      }
      return {};
    });

    const app = await buildApp({ gatewayRpcMock, executionMode: 'fallback' });
    const task = await createTask(app, { status: 'todo', title: 'Multi block task', assignee: 'agent:reviewer' });
    expect((await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}))).status).toBe(200);

    await runFirstPoll(async () => {
      const done = await storedTaskById(app, task.id);
      expect(done.status).toBe('review');
    });
    const done = await storedTaskById(app, task.id);
    expect(done.result).toContain('Part one.');
    expect(done.result).toContain('Part two.');
    const proposals = await (await app.request('/api/kanban/proposals')).json() as { proposals: Array<{ payload: Record<string, unknown> }> };
    expect(proposals.proposals.some((proposal) => proposal.payload.title === 'From block two')).toBe(true);
  });

  it('reports a /complete-finished assigned run to its parent and attributes markers to the assignee', async () => {
    vi.useFakeTimers();
    const childSessionKey = 'agent:reviewer:subagent:webhook-child';
    mockExactChildLaunch(childSessionKey, 'run-webhook');
    const gatewayRpcMock = vi.fn(async (method: string) => {
      if (method === 'sessions.list') {
        return { sessions: [{ sessionKey: 'agent:reviewer:main' }, { sessionKey: childSessionKey, agentState: 'busy', busy: true }] };
      }
      return {};
    });

    const app = await buildApp({ gatewayRpcMock, executionMode: 'fallback' });
    const task = await createTask(app, { status: 'todo', title: 'Webhook task', assignee: 'agent:reviewer' });
    const running = await (await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}))).json() as KanbanTask;
    await waitInRealTime(async () => {
      expect((await storedTaskById(app, task.id)).run?.childSessionKey).toBe(childSessionKey);
    });

    const res = await app.request(`/api/kanban/tasks/${task.id}/complete`, json({
      sessionKey: running.run!.sessionKey,
      result: 'Finished via webhook\n[kanban:create]{"title":"Webhook follow-up"}[/kanban:create]',
    }));
    expect(res.status).toBe(200);

    const report = gatewayRpcMock.mock.calls.find(
      ([method, params]) => method === 'sessions.send' && (params as Record<string, unknown> | undefined)?.key === 'agent:reviewer:main',
    );
    expect(report).toBeDefined();
    expect(String((report?.[1] as Record<string, unknown>).message)).toContain('Finished via webhook');

    const proposals = await (await app.request('/api/kanban/proposals')).json() as { proposals: Array<{ proposedBy: string; payload: Record<string, unknown> }> };
    const followUp = proposals.proposals.find((proposal) => proposal.payload.title === 'Webhook follow-up');
    expect(followUp?.proposedBy).toBe('agent:reviewer');
  });

  it.each([
    ['its child session key', 'agent:reviewer:subagent:named-child'],
    ['its gateway run id', 'run-named'],
  ])('accepts /complete from an agent that names its run by %s', async (_label, identifier) => {
    vi.useFakeTimers();
    const childSessionKey = 'agent:reviewer:subagent:named-child';
    mockExactChildLaunch(childSessionKey, 'run-named');
    const gatewayRpcMock = vi.fn(async (method: string) => (method === 'sessions.list'
      ? { sessions: [{ sessionKey: 'agent:reviewer:main' }, { sessionKey: childSessionKey, agentState: 'busy', busy: true }] }
      : {}));

    const app = await buildApp({ gatewayRpcMock, executionMode: 'fallback' });
    const task = await createTask(app, { status: 'todo', title: 'Named run', assignee: 'agent:reviewer' });
    await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    await waitInRealTime(async () => {
      expect((await storedTaskById(app, task.id)).run?.childSessionKey).toBe(childSessionKey);
    });

    const res = await app.request(`/api/kanban/tasks/${task.id}/complete`, json({ sessionKey: identifier, result: 'Done.' }));
    expect(res.status).toBe(200);
    expect((await storedTaskById(app, task.id)).status).toBe('review');
  });

  it('refuses /complete from a run that is not the current one', async () => {
    vi.useFakeTimers();
    const childSessionKey = 'agent:reviewer:subagent:current-child';
    mockExactChildLaunch(childSessionKey, 'run-current');
    const gatewayRpcMock = vi.fn(async (method: string) => (method === 'sessions.list'
      ? { sessions: [{ sessionKey: 'agent:reviewer:main' }, { sessionKey: childSessionKey, agentState: 'busy', busy: true }] }
      : {}));

    const app = await buildApp({ gatewayRpcMock, executionMode: 'fallback' });
    const task = await createTask(app, { status: 'todo', title: 'Current run', assignee: 'agent:reviewer' });
    await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    await waitInRealTime(async () => {
      expect((await storedTaskById(app, task.id)).run?.childSessionKey).toBe(childSessionKey);
    });

    const res = await app.request(`/api/kanban/tasks/${task.id}/complete`, json({ sessionKey: 'agent:reviewer:subagent:older-child', result: 'Late.' }));
    expect(res.status).toBe(409);
  });

  it.each(['limit=abc', 'offset=abc', 'limit=0', 'offset=-1', 'limit=1.5'])('answers 400 for an invalid %s instead of an empty page', async (query) => {
    const app = await buildApp();
    await createTask(app, { title: 'Listed' });
    const res = await app.request(`/api/kanban/tasks?${query}`);
    expect(res.status).toBe(400);
  });

  it('polls the spawned child session via gateway RPC and completes when session reports done status', async () => {
    vi.useFakeTimers();
    let runKey = '';
    const childSessionKey = 'agent:reviewer:subagent:test-child';

    const gatewayRpcMock = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'sessions.list') {
        return {
          sessions: [
            { sessionKey: 'agent:reviewer:main' },
            {
              sessionKey: 'other-session',
              agentState: 'busy',
              busy: true,
              processing: true,
            },
            {
              sessionKey: childSessionKey,
              label: 'kb-test-task-test-task-v2-123',
              status: 'done',
            },
          ].filter((session) => session.sessionKey),
        };
      }
      if (method === 'sessions.get') {
        expect(params?.key).toBe(childSessionKey);
        return {
          messages: [
            {
              role: 'assistant',
              content: 'Done\n[kanban:create]{"title":"proposal from child session"}[/kanban:create]',
            },
          ],
        };
      }
      return {};
    });

    vi.spyOn(Date, 'now').mockReturnValue(123);

    const app = await buildApp({ gatewayRpcMock, executionMode: 'fallback' });
    const task = await createTask(app, { status: 'todo', title: 'Test task', assignee: 'agent:reviewer' });

    const execRes = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    expect(execRes.status).toBe(200);
    const running = await execRes.json() as KanbanTask;
    runKey = running.run!.sessionKey;

    expect(runKey).toBeTruthy();

    await runFirstPoll(async () => {
      const res = await app.request('/api/kanban/proposals');
      const { proposals } = await res.json() as { proposals: Array<{ payload: Record<string, unknown> }> };
      expect(proposals.some((proposal) => proposal.payload.title === 'proposal from child session')).toBe(true);
    });

    const sessionListCalls = (gatewayRpcMock as ReturnType<typeof vi.fn>).mock.calls.filter(
      (call) => call[0] === 'sessions.list'
    );
    expect(sessionListCalls.length).toBeGreaterThan(0);
    expect(sessionListCalls).toContainEqual(['sessions.list', { activeMinutes: 24 * 60, limit: 200 }]);
    expect(sessionListCalls.every(([, args]) => args && !('sessionKey' in args))).toBe(true);

    expect(gatewayRpcMock).toHaveBeenCalledWith('sessions.get', {
      key: childSessionKey,
      limit: 3,
      includeTools: true,
    });

    const tasksRes = await app.request('/api/kanban/tasks');
    const tasks = await tasksRes.json() as { items: KanbanTask[] };
    const completed = tasks.items.find((item) => item.id === task.id);
    expect(completed?.status).toBe('review');
    expect(completed?.run?.status).toBe('done');
    expect(completed?.run?.sessionKey).toBe(runKey);
    expect(completed?.run?.childSessionKey).toBe(childSessionKey);
    expect(completed?.result).toContain('Done');

    const proposalsRes = await app.request('/api/kanban/proposals');
    const proposals = await proposalsRes.json() as { proposals: Array<{ payload: Record<string, unknown> }> };
    expect(proposals.proposals.find((proposal) => proposal.payload.title === 'proposal from child session')).toBeDefined();
  });

  it('treats terminal failed child sessions as errors even when they are idle', async () => {
    vi.useFakeTimers();
    let runKey = '';
    const childSessionKey = 'agent:reviewer:subagent:failed-child';

    const gatewayRpcMock = vi.fn(async (method: string) => {
      if (method === 'sessions.list') {
        return {
          sessions: [
            { sessionKey: 'agent:reviewer:main' },
            {
              sessionKey: childSessionKey,
              label: 'kb-failed-task-failed-task-v2-456',
              status: 'failed',
              error: 'Worker crashed',
              agentState: 'idle',
              busy: false,
              processing: false,
            },
          ].filter((session) => session.sessionKey),
        };
      }
      if (method === 'sessions.get') {
        return {
          messages: [
            {
              role: 'assistant',
              content: 'should not be read',
            },
          ],
        };
      }
      return {};
    });

    vi.spyOn(Date, 'now').mockReturnValue(456);

    const app = await buildApp({ gatewayRpcMock, executionMode: 'fallback' });
    const task = await createTask(app, { status: 'todo', title: 'Failed task', assignee: 'agent:reviewer' });

    const execRes = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    expect(execRes.status).toBe(200);
    const running = await execRes.json() as KanbanTask;
    runKey = running.run!.sessionKey;

    await runFirstPoll(() => {
      expect(gatewayRpcMock).toHaveBeenCalledWith('sessions.send', expect.objectContaining({ key: 'agent:reviewer:main' }));
    });

    expect(gatewayRpcMock).not.toHaveBeenCalledWith('sessions.get', {
      key: childSessionKey,
      limit: 3,
      includeTools: true,
    });

    const tasksRes = await app.request('/api/kanban/tasks');
    const tasks = await tasksRes.json() as { items: KanbanTask[] };
    const failed = tasks.items.find((item) => item.id === task.id);
    expect(failed?.status).toBe('todo');
    expect(failed?.run?.status).toBe('error');
    expect(failed?.run?.sessionKey).toBe(runKey);
    expect(failed?.run?.childSessionKey).toBe(childSessionKey);
    expect(failed?.run?.error).toBe('Worker crashed');

    const parentReportCall = (gatewayRpcMock as ReturnType<typeof vi.fn>).mock.calls.find(
      ([method, params]) => method === 'sessions.send' && params?.key === 'agent:reviewer:main'
    );
    expect(parentReportCall).toBeDefined();
    expect(String((parentReportCall?.[1] as Record<string, unknown>).message ?? '')).toContain('Failed task');
    expect(String((parentReportCall?.[1] as Record<string, unknown>).message ?? '')).toContain(childSessionKey);
    expect(String((parentReportCall?.[1] as Record<string, unknown>).message ?? '')).toContain('Worker crashed');
  });

  it.each([
    { status: 'timeout', error: 'Agent run timed out', reported: true },
    { status: 'interrupted', error: 'Agent run was interrupted', reported: true },
    { status: 'killed', error: 'Agent run was stopped', reported: false },
  ])('ends a run whose child is $status at once with its real reason', async ({ status, error, reported }) => {
    vi.useFakeTimers();
    const childSessionKey = 'agent:reviewer:subagent:ended-child';
    // Shaped like a production row: no error, agentState, busy or processing, only the status and when it ended
    const gatewayRpcMock = vi.fn(async (method: string) => {
      if (method === 'sessions.list') {
        return {
          sessions: [
            { sessionKey: 'agent:reviewer:main' },
            { key: childSessionKey, status, endedAt: 1_796_475_048_511, hasActiveRun: false },
          ],
        };
      }
      return {};
    });
    vi.doMock('../lib/kanban-subagent-fallback.js', () => ({
      buildKanbanFallbackRunKey: buildMockRootSessionKey,
      launchKanbanFallbackSubagentViaRpc: vi.fn(async ({ label, parentSessionKey }: { label: string; parentSessionKey: string }) => ({
        sessionKey: buildMockRootSessionKey(label),
        parentSessionKey,
        childSessionKey,
        knownSessionKeysBefore: [parentSessionKey],
      })),
    }));

    const app = await buildApp({ gatewayRpcMock, executionMode: 'fallback' });
    const task = await createTask(app, { status: 'todo', title: 'Ended task', assignee: 'agent:reviewer' });
    expect((await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}))).status).toBe(200);

    await runFirstPoll(async () => {
      const res = await app.request(`/api/kanban/tasks/${task.id}`);
      expect((await res.json() as KanbanTask).status).toBe('todo');
    });

    const ended = await (await app.request(`/api/kanban/tasks/${task.id}`)).json() as KanbanTask;
    expect(ended.run?.status).toBe('error');
    expect(ended.run?.error).toBe(error);
    const parentReports = (gatewayRpcMock as ReturnType<typeof vi.fn>).mock.calls.filter(
      ([method, params]) => method === 'sessions.send' && params?.key === 'agent:reviewer:main',
    );
    expect(parentReports).toHaveLength(reported ? 1 : 0);
    if (reported) expect(String((parentReports[0][1] as Record<string, unknown>).message)).toContain(error);
  });

  it('polls again when the store cannot save the run end, instead of leaving the card in Running', async () => {
    vi.useFakeTimers();
    const childSessionKey = 'agent:reviewer:subagent:ended-child';
    const gatewayRpcMock = vi.fn(async (method: string) => {
      if (method === 'sessions.list') {
        return {
          sessions: [
            { sessionKey: 'agent:reviewer:main' },
            { key: childSessionKey, status: 'timeout', endedAt: 1_796_475_048_511, hasActiveRun: false },
          ],
        };
      }
      return {};
    });
    vi.doMock('../lib/kanban-subagent-fallback.js', () => ({
      buildKanbanFallbackRunKey: buildMockRootSessionKey,
      launchKanbanFallbackSubagentViaRpc: vi.fn(async ({ label, parentSessionKey }: { label: string; parentSessionKey: string }) => ({
        sessionKey: buildMockRootSessionKey(label),
        parentSessionKey,
        childSessionKey,
        knownSessionKeysBefore: [parentSessionKey],
      })),
    }));

    const app = await buildApp({ gatewayRpcMock, executionMode: 'fallback' });
    const task = await createTask(app, { status: 'todo', title: 'Ended task', assignee: 'agent:reviewer' });
    expect((await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}))).status).toBe(200);

    // The first attempt to save the end fails, as a full disk would fail it
    const { KanbanStore } = await import('../lib/kanban-store.js');
    const completeRun = vi.spyOn(KanbanStore.prototype, 'completeRun').mockRejectedValueOnce(new Error('disk full'));

    await runFirstPoll(async () => {
      expect(completeRun).toHaveBeenCalledTimes(1);
      const res = await app.request(`/api/kanban/tasks/${task.id}`);
      expect((await res.json() as KanbanTask).status).toBe('in-progress');
    });

    // The next poll reads the same terminal child and saves the end
    await waitInRealTime(() => expect(vi.getTimerCount()).toBeGreaterThan(0));
    await vi.advanceTimersByTimeAsync(5_000);
    await waitInRealTime(async () => {
      const res = await app.request(`/api/kanban/tasks/${task.id}`);
      expect((await res.json() as KanbanTask).status).toBe('todo');
    });
    expect(completeRun).toHaveBeenCalledTimes(2);
    const ended = await (await app.request(`/api/kanban/tasks/${task.id}`)).json() as KanbanTask;
    expect(ended.run?.status).toBe('error');
    expect(ended.run?.error).toBe('Agent run timed out');
  });

  it('ignores late stale poller completion from run 1 after run 2 is active', async () => {
    vi.useFakeTimers();

    const runState: { run1SessionKey?: string; run2SessionKey?: string; run1Label?: string; run2Label?: string } = {};

    const gatewayRpcMock: GatewayRpcMock = vi.fn(async (method) => {
      if (method === 'sessions.list') {
        return {
          sessions: [
            { sessionKey: 'agent:reviewer:main' },
            runState.run1SessionKey && {
              sessionKey: runState.run1SessionKey,
              label: runState.run1Label,
              status: 'done',
            },
            runState.run2SessionKey && {
              sessionKey: runState.run2SessionKey,
              label: runState.run2Label,
              agentState: 'busy',
              busy: true,
              processing: true,
            },
          ].filter(Boolean),
        };
      }
      if (method === 'sessions.get') {
        return {
          messages: [
            {
              role: 'assistant',
              content: 'Run 1 done\n[kanban:create]{"title":"stale rerun proposal"}[/kanban:create]',
            },
          ],
        };
      }
      return {};
    });

    const app = await buildApp({ gatewayRpcMock, executionMode: 'fallback' });
    const created = await createTask(app, { status: 'todo', assignee: 'agent:reviewer' });

    const run1Res = await app.request(`/api/kanban/tasks/${created.id}/execute`, json({}));
    expect(run1Res.status).toBe(200);
    const run1 = await run1Res.json() as KanbanTask;
    runState.run1SessionKey = 'agent:reviewer:subagent:run-1';
    runState.run1Label = String(run1.run!.sessionKey).replace(/^kanban-root:/, '');

    const abortRes = await app.request(`/api/kanban/tasks/${created.id}/abort`, json({ note: 'rerun' }));
    expect(abortRes.status).toBe(200);

    await vi.advanceTimersByTimeAsync(1);

    const run2Res = await app.request(`/api/kanban/tasks/${created.id}/execute`, json({}));
    expect(run2Res.status).toBe(200);
    const run2 = await run2Res.json() as KanbanTask;
    runState.run2SessionKey = 'agent:reviewer:subagent:run-2';
    runState.run2Label = String(run2.run!.sessionKey).replace(/^kanban-root:/, '');

    await vi.advanceTimersByTimeAsync(3_000);

    // Stale poller from run 1 should not create proposals
    const proposalsRes = await app.request('/api/kanban/proposals');
    const proposals = await proposalsRes.json() as { proposals: Array<{ payload: Record<string, unknown> }> };
    expect(proposals.proposals.find((proposal) => proposal.payload.title === 'stale rerun proposal')).toBeUndefined();

    // Task should still be on run 2
    const tasksRes = await app.request('/api/kanban/tasks');
    const tasks = await tasksRes.json() as { items: KanbanTask[] };
    const latest = tasks.items.find((item) => item.id === created.id);
    expect(latest?.status).toBe('in-progress');
    expect(latest?.run?.status).toBe('running');
    expect(latest?.run?.sessionKey).toBe(run2.run?.sessionKey);
    expect(latest?.result).toBeUndefined();
  });

});

// ── Full workflow through HTTP ───────────────────────────────────────

describe('full workflow via HTTP', () => {
  it('execute → approve', async () => {
    const app = await buildApp();
    const task = await createTask(app, { status: 'todo' });

    // Execute
    const execRes = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    expect(execRes.status).toBe(200);
    const executed = await execRes.json() as KanbanTask;
    expect(executed.status).toBe('in-progress');

    // Wait for fire-and-forget RPC helper to attach identifiers
    await new Promise(resolve => setTimeout(resolve, 100));

    // Refetch to get latest version
    const refetchRes = await app.request(`/api/kanban/tasks/${task.id}`);
    const latest = await refetchRes.json() as KanbanTask;

    // Manually move to review (simulating completeRun via PATCH)
    const reviewRes = await app.request(`/api/kanban/tasks/${task.id}`, jsonPatch({
      version: latest.version,
      status: 'review',
    }));
    expect(reviewRes.status).toBe(200);
    await reviewRes.json();

    // Approve
    const approveRes = await app.request(`/api/kanban/tasks/${task.id}/approve`, json({
      note: 'LGTM',
    }));
    expect(approveRes.status).toBe(200);
    const approved = await approveRes.json() as KanbanTask;
    expect(approved.status).toBe('done');
  });

  it('execute → abort → re-execute', async () => {
    const app = await buildApp();
    const task = await createTask(app, { status: 'todo' });

    // Execute
    await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));

    // Abort
    const abortRes = await app.request(`/api/kanban/tasks/${task.id}/abort`, json({
      note: 'Wrong model',
    }));
    expect(abortRes.status).toBe(200);
    const aborted = await abortRes.json() as KanbanTask;
    expect(aborted.status).toBe('todo');

    // Re-execute
    const reExecRes = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    expect(reExecRes.status).toBe(200);
    const reExecuted = await reExecRes.json() as KanbanTask;
    expect(reExecuted.status).toBe('in-progress');
    expect(reExecuted.run!.status).toBe('running');
  });
});

describe('the completion report to the parent agent', () => {
  it('names the operator notes a sent-back run followed, and says nothing extra on a first run', async () => {
    const { buildKanbanParentCompletionMessage } = await import('./kanban.js');
    const base = {
      id: 'haiku', title: 'Write a haiku about rain', description: 'Three lines.', status: 'in-progress',
      run: { sessionKey: 'kanban-root:kb-haiku', startedAt: 1_000, status: 'done' },
    } as unknown as KanbanTask;
    const params = {
      parentSessionKey: 'agent:linus:main',
      childSessionKey: 'agent:linus:subagent:1',
      outcome: 'completed' as const,
      result: 'Snow on the rooftops',
    };

    const first = buildKanbanParentCompletionMessage({ ...params, task: { ...base, feedback: [] } });
    expect(first).not.toContain("instructions carried the operator's notes");

    const rerun = buildKanbanParentCompletionMessage({
      ...params,
      task: { ...base, feedback: [{ at: 1, by: 'operator', note: 'Make it about snow', result: 'Rain on the tin roof' }] },
    });
    expect(rerun).toContain(
      "This run's instructions carried the operator's notes on the task, oldest first:\n- Make it about snow",
    );
    expect(rerun.indexOf('Make it about snow')).toBeLessThan(rerun.indexOf('Result:'));
  });

  it('leaves out a note written after the run started, which its instructions never carried', async () => {
    const { buildKanbanParentCompletionMessage } = await import('./kanban.js');
    const task = {
      id: 'haiku', title: 'Write a haiku about rain', description: 'Three lines.', status: 'review',
      run: { sessionKey: 'kanban-root:kb-haiku', startedAt: 2_000, status: 'done' },
      feedback: [
        { at: 1_000, by: 'operator', note: 'Make it about snow' },
        { at: 3_000, by: 'operator', note: 'Also mention the moon' },
      ],
    } as unknown as KanbanTask;

    const message = buildKanbanParentCompletionMessage({
      task,
      parentSessionKey: 'agent:linus:main',
      childSessionKey: 'agent:linus:subagent:1',
      outcome: 'completed',
      result: 'Snow, and the moon',
    });
    expect(message).toContain('- Make it about snow');
    expect(message).not.toContain('Also mention the moon');
  });
});

// ── Triage: create hook + sweep ──────────────────────────────────────

describe('kanban triage', () => {
  const financeRule = { pattern: '\\b(invoice|receipt|payment)\\b', assignee: 'agent:ledger', why: 'finance' };
  const triageConfig = { triage: { rules: [financeRule] } };

  it('auto-assigns a matching unassigned card at creation when triage is configured', async () => {
    const app = await buildApp();
    await app.request('/api/kanban/config', jsonPut(triageConfig));
    const res = await app.request('/api/kanban/tasks', json({ title: 'Pay the invoice', status: 'todo' }));
    expect(res.status).toBe(201);
    const task = await res.json() as KanbanTask;
    expect(task.assignee).toBe('agent:ledger');
    expect(task.labels).toContain('triage:auto');
    expect(task.feedback.some((f) => f.note.includes('auto-assigned'))).toBe(true);
  });

  it('leaves creation untouched when no triage config exists', async () => {
    const app = await buildApp();
    const task = await createTask(app, { title: 'Pay the invoice', status: 'todo' });
    expect(task.assignee).toBeUndefined();
    expect(task.labels).not.toContain('triage:auto');
  });

  it('keeps an explicit assignee from creation', async () => {
    const app = await buildApp();
    await app.request('/api/kanban/config', jsonPut(triageConfig));
    const task = await createTask(app, { title: 'Pay the invoice', status: 'todo', assignee: 'agent:ledger' });
    expect(task.assignee).toBe('agent:ledger');
    expect(task.labels).not.toContain('triage:auto');
  });

  it('applies creation-time triage when an approve-policy proposal creates a card', async () => {
    const app = await buildApp();
    await app.request('/api/kanban/config', jsonPut(triageConfig));
    const res = await app.request('/api/kanban/proposals', json({
      type: 'create',
      payload: { title: 'Pay the invoice', status: 'todo' },
      proposedBy: 'agent:codex',
    }));
    expect(res.status).toBe(201);
    const proposal = await res.json() as { id: string; status: string };
    expect(proposal.status).toBe('pending');
    const approved = await app.request(`/api/kanban/proposals/${proposal.id}/approve`, { method: 'POST' });
    expect(approved.status).toBe(200);
    const { task } = await approved.json() as { task: KanbanTask };
    expect(task.assignee).toBe('agent:ledger');
    expect(task.labels).toContain('triage:auto');
    expect(task.feedback.some((f) => f.note.includes('auto-assigned'))).toBe(true);
  });

  it('applies creation-time triage when an auto-policy proposal creates a card', async () => {
    const app = await buildApp();
    await app.request('/api/kanban/config', jsonPut({ ...triageConfig, proposalPolicy: 'auto' }));
    const res = await app.request('/api/kanban/proposals', json({
      type: 'create',
      payload: { title: 'Pay the invoice', status: 'todo' },
      proposedBy: 'agent:codex',
    }));
    expect(res.status).toBe(201);
    const proposal = await res.json() as { status: string; resultTaskId?: string };
    expect(proposal.status).toBe('approved');
    const list = await (await app.request('/api/kanban/tasks')).json() as { items: KanbanTask[] };
    const task = list.items.find((t) => t.id === proposal.resultTaskId);
    expect(task?.assignee).toBe('agent:ledger');
    expect(task?.labels).toContain('triage:auto');
  });

  it('respects an explicit assignee on proposal-created cards', async () => {
    const app = await buildApp();
    await app.request('/api/kanban/config', jsonPut({ ...triageConfig, proposalPolicy: 'auto' }));
    const res = await app.request('/api/kanban/proposals', json({
      type: 'create',
      payload: { title: 'Pay the invoice', status: 'todo', assignee: 'agent:ledger' },
      proposedBy: 'agent:codex',
    }));
    expect(res.status).toBe(201);
    const proposal = await res.json() as { resultTaskId?: string };
    const list = await (await app.request('/api/kanban/tasks')).json() as { items: KanbanTask[] };
    const task = list.items.find((t) => t.id === proposal.resultTaskId);
    expect(task?.assignee).toBe('agent:ledger');
    expect(task?.labels).not.toContain('triage:auto');
  });

  it('rejects an invalid triage rule block with 400', async () => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/config', jsonPut({
      triage: { rules: [{ pattern: 'x', assignee: 'not-an-actor' }] },
    }));
    expect(res.status).toBe(400);
  });

  it('sweep is disabled without a triage config', async () => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/triage/sweep', json({}));
    expect(res.status).toBe(409);
    const body = await res.json() as { error: string };
    expect(body.error).toBe('triage_disabled');
  });

  it('sweep dry-run plans without writing', async () => {
    const app = await buildApp();
    await app.request('/api/kanban/config', jsonPut({ triage: { rules: [financeRule], autoAssignOnCreate: false } }));
    await createTask(app, { title: 'Pay the invoice', status: 'todo' });
    const res = await app.request('/api/kanban/triage/sweep', json({}));
    expect(res.status).toBe(200);
    const body = await res.json() as { plan: { assignments: Array<{ to: string }> }; applied: null };
    expect(body.plan.assignments).toHaveLength(1);
    expect(body.plan.assignments[0].to).toBe('agent:ledger');
    expect(body.applied).toBeNull();
    const list = await (await app.request('/api/kanban/tasks')).json() as { items: KanbanTask[] };
    expect(list.items.find((t) => t.title === 'Pay the invoice')?.assignee).toBeUndefined();
  });

  it('sweep apply assigns cards and labels duplicates', async () => {
    const app = await buildApp();
    await app.request('/api/kanban/config', jsonPut({ triage: { rules: [financeRule], autoAssignOnCreate: false } }));
    const dupA = await createTask(app, { title: 'Fix Login Bug', status: 'todo' });
    const dupB = await createTask(app, { title: 'fix login bug!', status: 'todo' });
    const invoice = await createTask(app, { title: 'Pay the invoice', status: 'todo' });
    const res = await app.request('/api/kanban/triage/sweep', json({ apply: true }));
    expect(res.status).toBe(200);
    const body = await res.json() as {
      applied: {
        assignments: Array<{ id: string; to: string }>;
        duplicates: Array<{ id: string; of: string }>;
      };
    };
    expect(body.applied.assignments).toEqual([{ id: invoice.id, to: 'agent:ledger' }]);
    expect(body.applied.duplicates).toEqual([{ id: dupB.id, of: dupA.id }]);
    const after = await (await app.request('/api/kanban/tasks')).json() as { items: KanbanTask[] };
    const assigned = after.items.find((t) => t.id === invoice.id);
    expect(assigned?.assignee).toBe('agent:ledger');
    expect(assigned?.labels).toContain('triage:auto');
    const duplicate = after.items.find((t) => t.id === dupB.id);
    expect(duplicate?.labels).toContain(`triage:duplicate-of:${dupA.id}`);
    expect(duplicate?.feedback.some((f) => f.note.includes('possible duplicate'))).toBe(true);
  });

  it('sweep honours a per-call max override', async () => {
    const app = await buildApp();
    await app.request('/api/kanban/config', jsonPut({ triage: { rules: [financeRule], autoAssignOnCreate: false } }));
    await createTask(app, { title: 'Pay invoice one', status: 'todo' });
    await createTask(app, { title: 'Pay invoice two', status: 'todo' });
    const res = await app.request('/api/kanban/triage/sweep', json({ apply: true, max: 1 }));
    const body = await res.json() as { applied: { assignments: unknown[] } };
    expect(body.applied.assignments).toHaveLength(1);
  });

  describe('when a card is deleted and created again during a sweep', () => {
    type Swept = {
      plan: { assignments: unknown[]; duplicates: unknown[]; cleanups: unknown[] };
      applied: { assignments: unknown[]; duplicates: unknown[]; cleanups: unknown[]; skipped: string[] };
    };

    /** Runs the sweep and replaces card `id` right before the sweep's first `call` for it. */
    async function sweepReplacing(app: Hono, call: 'getTask' | 'updateTask', id: string) {
      const { getKanbanStore } = await import('../lib/kanban-store.js');
      const store = getKanbanStore();
      const original = await store.getTask(id);
      let replacement: KanbanTask | undefined;
      const replaceOnce = async (called: string) => {
        if (called !== id || replacement) return;
        await store.deleteTask(id);
        replacement = await store.createTask({
          title: original.title, status: original.status, labels: original.labels, createdBy: 'operator',
        });
      };
      if (call === 'getTask') {
        const read = store.getTask.bind(store);
        vi.spyOn(store, 'getTask').mockImplementation(async (...args) => {
          await replaceOnce(args[0]);
          return read(...args);
        });
      } else {
        const write = store.updateTask.bind(store);
        vi.spyOn(store, 'updateTask').mockImplementation(async (...args) => {
          await replaceOnce(args[0]);
          return write(...args);
        });
      }
      const res = await app.request('/api/kanban/triage/sweep', json({ apply: true }));
      expect(res.status).toBe(200);
      const { plan, applied } = await res.json() as Swept;
      expect(replacement).toMatchObject({ id, version: 1 });
      expect(replacement!.creationId).not.toBe(original.creationId);
      const list = await (await app.request('/api/kanban/tasks')).json() as { items: KanbanTask[] };
      expect(list.items.find((t) => t.id === id)).toEqual(JSON.parse(JSON.stringify(replacement)));
      return { plan, applied };
    }

    async function buildSweepApp(): Promise<Hono> {
      const app = await buildApp();
      await app.request('/api/kanban/config', jsonPut({ triage: { rules: [financeRule], autoAssignOnCreate: false } }));
      return app;
    }

    // Before the read, the whole write is based on the new card; before the write, only its version is
    describe.each(['getTask', 'updateTask'] as const)('before %s', (call) => {
      it('does not assign the new card', async () => {
        const app = await buildSweepApp();
        const card = await createTask(app, { title: 'Pay the invoice', status: 'todo' });
        const { plan, applied } = await sweepReplacing(app, call, card.id);
        expect(plan.assignments).toHaveLength(1);
        expect(applied).toMatchObject({ assignments: [], skipped: [card.id] });
      });

      it('does not label the new card as a duplicate', async () => {
        const app = await buildSweepApp();
        await createTask(app, { title: 'Same Thing', status: 'todo' });
        const card = await createTask(app, { title: 'same thing', status: 'todo' });
        const { plan, applied } = await sweepReplacing(app, call, card.id);
        expect(plan.duplicates).toHaveLength(1);
        expect(applied).toMatchObject({ duplicates: [], skipped: [card.id] });
      });

      it('does not clean up the labels of the new card', async () => {
        const app = await buildSweepApp();
        const card = await createTask(app, { title: 'Same Thing', status: 'todo', labels: ['triage:duplicate-of:gone'] });
        const { plan, applied } = await sweepReplacing(app, call, card.id);
        expect(plan.cleanups).toHaveLength(1);
        expect(applied).toMatchObject({ cleanups: [], skipped: [card.id] });
      });
    });

    it('does not name a new card as the original of a duplicate', async () => {
      const app = await buildSweepApp();
      // One moment for every card, so the new original still sorts before its duplicate
      vi.spyOn(Date, 'now').mockReturnValue(1_716_710_400_000);
      const original = await createTask(app, { title: 'Same Thing', status: 'todo' });
      const card = await createTask(app, { title: 'same thing', status: 'todo' });
      const { plan, applied } = await sweepReplacing(app, 'getTask', original.id);
      expect(plan.duplicates).toHaveLength(1);
      expect(applied).toMatchObject({ duplicates: [], skipped: [card.id] });
    });

    it('skips a card from before creation ids that was replaced', async () => {
      const app = await buildSweepApp();
      const card = await createTask(app, { title: 'Pay the invoice', status: 'todo' });
      const storePath = path.join(tmpDir, 'tasks.json');
      const raw = JSON.parse(await fs.promises.readFile(storePath, 'utf8')) as { tasks: KanbanTask[] };
      delete raw.tasks[0].creationId;
      await fs.promises.writeFile(storePath, JSON.stringify(raw));
      const { applied } = await sweepReplacing(app, 'updateTask', card.id);
      expect(applied).toMatchObject({ assignments: [], skipped: [card.id] });
    });
  });

  it('rejects invalid or unsafe regex patterns when saving config', async () => {
    const app = await buildApp();
    for (const triage of [
      { rules: [{ pattern: '[', assignee: 'agent:ledger' }] },
      { rules: [{ pattern: 'invoice', not: ['['], assignee: 'agent:ledger' }] },
      { rules: [{ pattern: '^(a+)+$', assignee: 'agent:ledger' }] },
      { rules: [{ pattern: 'a+)', assignee: 'agent:ledger' }] },
      { rules: [{ pattern: 'invoice', not: ['.*.*.*!'], assignee: 'agent:ledger' }] },
    ]) {
      const res = await app.request('/api/kanban/config', jsonPut({ triage }));
      expect(res.status).toBe(400);
    }
  });

  it('does not triage cards created in protected statuses', async () => {
    const app = await buildApp();
    await app.request('/api/kanban/config', jsonPut(triageConfig));
    const task = await createTask(app, { title: 'Pay the invoice', status: 'review' });
    expect(task.assignee).toBeUndefined();
    expect(task.labels).not.toContain('triage:auto');
  });

  it('skips create triage when the card already has 50 labels', async () => {
    const app = await buildApp();
    await app.request('/api/kanban/config', jsonPut(triageConfig));
    const labels = Array.from({ length: 50 }, (_, i) => `label-${i}`);
    const created = await app.request('/api/kanban/tasks', json({ title: 'Pay the invoice', status: 'todo', labels }));
    expect(created.status).toBe(201);
    const task = await created.json() as KanbanTask;
    expect(task.assignee).toBeUndefined();
    expect(task.labels).toEqual(labels);
  });

  it('does not let a card blocked by the 50-label limit consume a sweep slot', async () => {
    const app = await buildApp();
    await app.request('/api/kanban/config', jsonPut({ triage: { rules: [financeRule], autoAssignOnCreate: false } }));
    const fullLabels = Array.from({ length: 50 }, (_, i) => `label-${i}`);
    await createTask(app, { title: 'Pay the invoice one', status: 'todo', labels: fullLabels });
    const open = await createTask(app, { title: 'Pay the invoice two', status: 'todo' });
    const res = await app.request('/api/kanban/triage/sweep', json({ apply: true, max: 1 }));
    const body = await res.json() as {
      plan: { assignments: Array<{ id: string }> };
      applied: { assignments: Array<{ id: string; to: string }>; skipped: string[] };
    };
    expect(body.plan.assignments.map((a) => a.id)).toEqual([open.id]);
    expect(body.applied.assignments).toEqual([{ id: open.id, to: 'agent:ledger' }]);
    expect(body.applied.skipped).toEqual([]);
  });

  it('reconciles stale duplicate labels when the canonical moves to done', async () => {
    const app = await buildApp();
    await app.request('/api/kanban/config', jsonPut({ triage: { rules: [financeRule], autoAssignOnCreate: false } }));
    const a = await createTask(app, { title: 'Same Thing', status: 'todo' });
    const b = await createTask(app, { title: 'same thing', status: 'todo' });
    const c = await createTask(app, { title: 'same thing!', status: 'todo' });
    await app.request('/api/kanban/triage/sweep', json({ apply: true }));
    const done = await app.request(`/api/kanban/tasks/${a.id}`, jsonPatch({ version: a.version, status: 'done' }));
    expect(done.status).toBe(200);
    const res = await app.request('/api/kanban/triage/sweep', json({ apply: true }));
    expect(res.status).toBe(200);
    const body = await res.json() as {
      plan: { cleanups: Array<{ id: string; remove: string[] }> };
      applied: { cleanups: Array<{ id: string; removed: string[] }> };
    };
    expect(body.plan.cleanups).toEqual([{ id: b.id, title: 'same thing', remove: [`triage:duplicate-of:${a.id}`] }]);
    expect(body.applied.cleanups).toEqual([{ id: b.id, removed: [`triage:duplicate-of:${a.id}`] }]);
    const after = await (await app.request('/api/kanban/tasks')).json() as { items: KanbanTask[] };
    expect(after.items.find((t) => t.id === b.id)?.labels).not.toContain(`triage:duplicate-of:${a.id}`);
    expect(after.items.find((t) => t.id === c.id)?.labels).toEqual([`triage:duplicate-of:${b.id}`]);
  });

  const sweepConfig = { triage: { rules: [financeRule], autoAssignOnCreate: false } };

  async function sweep(app: Hono) {
    const res = await app.request('/api/kanban/triage/sweep', json({ apply: true }));
    expect(res.status).toBe(200);
    return await res.json() as {
      plan: { assignments: unknown[]; duplicates: unknown[]; cleanups: unknown[] };
      applied: { assignments: unknown[]; duplicates: unknown[]; cleanups: unknown[]; skipped: string[] };
    };
  }

  const readTask = async (app: Hono, id: string) =>
    await (await app.request(`/api/kanban/tasks/${id}`)).json() as KanbanTask;

  async function patchTask(app: Hono, id: string, change: Record<string, unknown>) {
    const { version } = await readTask(app, id);
    const res = await app.request(`/api/kanban/tasks/${id}`, jsonPatch({ version, ...change }));
    expect(res.status).toBe(200);
    return await res.json() as KanbanTask;
  }

  const NOTHING_APPLIED = { assignments: [], duplicates: [], cleanups: [], skipped: [] };

  it('sends a triaged card to its agent without the triage notes', async () => {
    const launchMock = vi.fn(async ({ label }: { label: string }) => ({
      sessionKey: buildMockRootSessionKey(label),
      runId: 'run-triaged',
      knownSessionKeysBefore: [],
    }));
    vi.doMock('../lib/kanban-subagent-fallback.js', () => ({
      buildKanbanFallbackRunKey: buildMockRootSessionKey,
      launchKanbanFallbackSubagentViaRpc: launchMock,
    }));
    const app = await buildApp({
      gatewayRpcMock: vi.fn(async (method: string) => (
        method === 'sessions.list' ? { sessions: [{ sessionKey: 'agent:ledger:main' }] } : {}
      )),
    });
    await app.request('/api/kanban/config', jsonPut(triageConfig));
    const task = await createTask(app, { title: 'Pay the invoice', description: 'By Friday.', status: 'todo' });
    expect(task.assignee).toBe('agent:ledger');
    expect(task.feedback).toHaveLength(1);

    const res = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    expect(res.status).toBe(200);
    await waitInRealTime(() => expect(launchMock).toHaveBeenCalledTimes(1));
    const sent = (launchMock.mock.calls[0][0] as unknown as { task: string }).task;
    expect(sent).toBe(
      'You are working on a Kanban task.\n\nTitle: Pay the invoice\n\nDescription: By Friday.\n\n'
      + 'Deliver your result as a clear summary of what was done.',
    );
  });

  it('keeps all five rejection notes in the instructions and the report when triage notes came later', async () => {
    const launchMock = vi.fn(async ({ label }: { label: string }) => ({
      sessionKey: buildMockRootSessionKey(label),
      runId: 'run-triaged',
      knownSessionKeysBefore: [],
    }));
    vi.doMock('../lib/kanban-subagent-fallback.js', () => ({
      buildKanbanFallbackRunKey: buildMockRootSessionKey,
      launchKanbanFallbackSubagentViaRpc: launchMock,
    }));
    const app = await buildApp({
      gatewayRpcMock: vi.fn(async (method: string) => (
        method === 'sessions.list' ? { sessions: [{ sessionKey: 'agent:ledger:main' }] } : {}
      )),
    });
    await app.request('/api/kanban/config', jsonPut(sweepConfig));
    await createTask(app, { title: 'Pay the invoice', status: 'todo', assignee: 'operator' });
    const task = await createTask(app, { title: 'pay the invoice!', status: 'todo' });
    const reasons = [1, 2, 3, 4, 5].map((round) => `Fix number ${round}`);
    await patchTask(app, task.id, { feedback: reasons.map((note, i) => ({ at: i + 1, by: 'operator', note })) });

    // One sweep leaves two notes: the assignment and the duplicate
    await sweep(app);
    const swept = await readTask(app, task.id);
    expect(swept.feedback).toHaveLength(7);

    const res = await app.request(`/api/kanban/tasks/${task.id}/execute`, json({}));
    expect(res.status).toBe(200);
    await waitInRealTime(() => expect(launchMock).toHaveBeenCalledTimes(1));
    const list = reasons.map((note) => `- ${note}`).join('\n');
    const sent = (launchMock.mock.calls[0][0] as unknown as { task: string }).task;
    expect(sent).toContain(`Notes from the operator on earlier runs, oldest first:\n${list}\n\n`);
    expect(sent).not.toContain('Nerve triage');

    const { buildKanbanParentCompletionMessage } = await import('./kanban.js');
    const report = buildKanbanParentCompletionMessage({
      task: { ...swept, run: { sessionKey: 'kanban-root:kb-invoice', startedAt: Date.now() + 1_000, status: 'done' } },
      parentSessionKey: 'agent:ledger:main',
      childSessionKey: 'agent:ledger:subagent:1',
      outcome: 'completed',
      result: 'Paid',
    });
    expect(report).toContain(`oldest first:\n${list}\n\nResult:`);
    expect(report).not.toContain('Nerve triage');
  });

  it('leaves a card unassigned once the operator cleared the assignee triage gave it', async () => {
    const app = await buildApp();
    await app.request('/api/kanban/config', jsonPut(triageConfig));
    const created = await createTask(app, { title: 'Pay the invoice', status: 'todo' });
    const older = await createTask(app, { title: 'Send the receipt', status: 'todo', assignee: 'agent:ledger' });
    await patchTask(app, older.id, { assignee: null });
    await sweep(app);
    expect((await readTask(app, older.id)).assignee).toBe('agent:ledger');

    for (const id of [created.id, older.id]) await patchTask(app, id, { assignee: null });
    for (let round = 0; round < 2; round++) {
      const { applied } = await sweep(app);
      expect(applied).toEqual(NOTHING_APPLIED);
    }
    for (const id of [created.id, older.id]) {
      const after = await readTask(app, id);
      expect(after.assignee).toBeUndefined();
      expect(after.feedback).toHaveLength(1);
    }

    // Without the marker the card is an ordinary unassigned one again
    await patchTask(app, created.id, { labels: [] });
    await sweep(app);
    expect((await readTask(app, created.id)).assignee).toBe('agent:ledger');
  });

  it('does not put back a duplicate label the operator removed', async () => {
    const app = await buildApp();
    await app.request('/api/kanban/config', jsonPut(sweepConfig));
    const a = await createTask(app, { title: 'Same Thing', status: 'todo' });
    const b = await createTask(app, { title: 'same thing', status: 'todo', labels: ['keep'] });
    const label = `triage:duplicate-of:${a.id}`;
    await sweep(app);
    expect((await readTask(app, b.id)).labels).toEqual(['keep', label]);

    // A client that also replaces the notes must not undo the dismissal
    await patchTask(app, b.id, { labels: ['keep'], feedback: [] });
    for (let round = 0; round < 2; round++) {
      const { plan, applied } = await sweep(app);
      expect(plan.duplicates).toEqual([]);
      expect(applied).toEqual(NOTHING_APPLIED);
    }
    const after = await readTask(app, b.id);
    expect(after.labels).toEqual(['keep']);
    expect(after.feedback).toEqual([]);
  });

  it('keeps an obsolete duplicate label the operator put back', async () => {
    const app = await buildApp();
    await app.request('/api/kanban/config', jsonPut(sweepConfig));
    const a = await createTask(app, { title: 'Same Thing', status: 'todo' });
    const b = await createTask(app, { title: 'same thing', status: 'todo' });
    const c = await createTask(app, { title: 'same thing!', status: 'todo' });
    const ofA = `triage:duplicate-of:${a.id}`;
    const ofB = `triage:duplicate-of:${b.id}`;
    await sweep(app);
    await patchTask(app, a.id, { status: 'done' });
    await sweep(app);
    expect((await readTask(app, b.id)).labels).toEqual([]);
    expect((await readTask(app, c.id)).labels).toEqual([ofB]);

    // b: the cleanup is undone. c: the relabel is undone as its note says, both halves.
    await patchTask(app, b.id, { labels: [ofA] });
    await patchTask(app, c.id, { labels: [ofA] });
    for (let round = 0; round < 2; round++) {
      const { applied } = await sweep(app);
      expect(applied).toEqual(NOTHING_APPLIED);
    }
    expect((await readTask(app, b.id)).labels).toEqual([ofA]);
    expect((await readTask(app, c.id)).labels).toEqual([ofA]);
  });

  it('labels a duplicate again when triage itself had removed the label', async () => {
    const app = await buildApp();
    await app.request('/api/kanban/config', jsonPut(sweepConfig));
    const a = await createTask(app, { title: 'Same Thing', status: 'todo' });
    const b = await createTask(app, { title: 'same thing', status: 'todo' });
    await sweep(app);
    await patchTask(app, a.id, { status: 'done' });
    await sweep(app);
    expect((await readTask(app, b.id)).labels).toEqual([]);
    await patchTask(app, a.id, { status: 'todo' });
    await sweep(app);
    expect((await readTask(app, b.id)).labels).toEqual([`triage:duplicate-of:${a.id}`]);
  });

  it('stops at a rule that gives the card to the operator', async () => {
    const app = await buildApp();
    const rules = [
      { pattern: 'legal', assignee: 'operator' },
      { pattern: '.', assignee: 'agent:ledger' },
    ];
    expect((await app.request('/api/kanban/config', jsonPut({ triage: { rules, autoAssignOnCreate: false } }))).status).toBe(200);
    const swept = await createTask(app, { title: 'Read the legal terms', status: 'todo' });
    const other = await createTask(app, { title: 'Water the plants', status: 'todo' });
    await sweep(app);
    expect((await readTask(app, swept.id)).assignee).toBe('operator');
    expect((await readTask(app, other.id)).assignee).toBe('agent:ledger');

    await app.request('/api/kanban/config', jsonPut({ triage: { rules } }));
    const created = await createTask(app, { title: 'Answer the legal letter', status: 'todo' });
    expect(created.assignee).toBe('operator');
  });

  it.each(['agent:main', 'agent:main:main', 'agent::x'])('rejects a rule for %s, which no card can be assigned to', async (assignee) => {
    const app = await buildApp();
    const res = await app.request('/api/kanban/config', jsonPut({
      triage: { rules: [{ pattern: 'legal', assignee }, { pattern: '.', assignee: 'agent:ledger' }] },
    }));
    expect(res.status).toBe(400);
    expect((await res.json() as { details: string }).details).toContain('triage.rules.0.assignee');
    const config = await (await app.request('/api/kanban/config')).json() as { triage?: unknown };
    expect(config.triage).toBeUndefined();
  });
});
