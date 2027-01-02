/** Tests for kanban-store: CRUD, CAS conflicts, reorder, config, filters, workflow, proposals. */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  KanbanStore,
  VersionConflictError,
  TaskNotFoundError,
  InvalidTransitionError,
  ProposalNotFoundError,
  ProposalAlreadyResolvedError,
  InvalidBoardConfigError,
} from './kanban-store.js';
import type { KanbanTask } from './kanban-store.js';
import { InvalidKanbanAssigneeError } from './kanban-assignee.js';

let store: KanbanStore;
let tmpDir: string;
let filePath: string;
let originalNerveDataDir: string | undefined;
let originalNerveProjectRoot: string | undefined;
let originalCwd: string;

beforeEach(async () => {
  originalNerveDataDir = process.env.NERVE_DATA_DIR;
  originalNerveProjectRoot = process.env.NERVE_PROJECT_ROOT;
  originalCwd = process.cwd();
  tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'kanban-test-'));
  filePath = path.join(tmpDir, 'tasks.json');
  store = new KanbanStore(filePath);
  await store.init();
});

afterEach(async () => {
  if (originalNerveDataDir === undefined) delete process.env.NERVE_DATA_DIR;
  else process.env.NERVE_DATA_DIR = originalNerveDataDir;
  if (originalNerveProjectRoot === undefined) delete process.env.NERVE_PROJECT_ROOT;
  else process.env.NERVE_PROJECT_ROOT = originalNerveProjectRoot;
  process.chdir(originalCwd);
  await fs.promises.rm(tmpDir, { recursive: true, force: true });
});

// ── Helpers ──────────────────────────────────────────────────────────

async function createSampleTask(overrides: Partial<Parameters<KanbanStore['createTask']>[0]> = {}): Promise<KanbanTask> {
  return store.createTask({
    title: 'Test task',
    createdBy: 'operator',
    ...overrides,
  });
}

// ── Init ─────────────────────────────────────────────────────────────

describe('init', () => {
  it('creates store file on first init', async () => {
    const exists = fs.existsSync(filePath);
    expect(exists).toBe(true);

    const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    expect(raw.meta.schemaVersion).toBe(1);
    expect(raw.tasks).toEqual([]);
  });

  it('does not overwrite existing store on re-init', async () => {
    await createSampleTask();
    await store.init();
    const result = await store.listTasks();
    expect(result.total).toBe(1);
  });
});

// ── Create ───────────────────────────────────────────────────────────

describe('prerequisites', () => {
  const create = (title: string, prerequisiteIds?: string[]) =>
    store.createTask({ title, prerequisiteIds, createdBy: 'operator' });

  it('serializes opposite edges, including indirect cycles across different task versions', async () => {
    const a = await create('A');
    const b = await create('B', [a.id]);
    const c = await create('C');
    const attempts = await Promise.allSettled([
      store.updateTask(a.id, 1, { prerequisiteIds: [c.id] }),
      store.updateTask(c.id, 1, { prerequisiteIds: [b.id] }),
    ]);
    expect(attempts.filter(attempt => attempt.status === 'fulfilled')).toHaveLength(1);
    expect(attempts.find(attempt => attempt.status === 'rejected')?.reason.message).toMatch(/cycle/);
  });

  it('resolves only done links and never starts work or retargets a deleted link', async () => {
    const a = await create('Source');
    const b = await create('Finish', [a.id]);
    const linked = async () => (await store.listTasks()).items.find(task => task.id === b.id);
    await store.updateTask(a.id, 1, { status: 'done' });
    expect(await linked()).toMatchObject({ unresolvedPrerequisiteCount: 0, status: b.status, version: 1 });
    await store.updateTask(a.id, 2, { status: 'todo' });
    expect(await linked()).toMatchObject({ unresolvedPrerequisiteCount: 1 });
    await store.updateTask(a.id, 3, { status: 'cancelled' });
    expect(await linked()).toMatchObject({ unresolvedPrerequisiteCount: 1 });
    await store.deleteTask(a.id);
    const replacement = await create('Source');
    expect(replacement.id).not.toBe(a.id);
    expect(await linked()).toMatchObject({ unresolvedPrerequisiteCount: 1, prerequisiteIds: [a.id] });
    expect((await store.getTask(b.id)).run).toBeUndefined();
    const reopened = new KanbanStore(filePath);
    await reopened.init();
    expect((await reopened.getTask(b.id)).prerequisiteIds).toEqual([a.id]);
    await reopened.updateTask(b.id, 1, { prerequisiteIds: [] });
    expect((await store.getTask(b.id)).prerequisiteIds).toEqual([]);
    expect((await create('Source')).id).toBe(a.id);
  });
});

describe('createTask', () => {
  it('creates a task with defaults', async () => {
    const task = await createSampleTask();
    expect(task.id).toBeTruthy();
    expect(task.title).toBe('Test task');
    expect(task.status).toBe('todo');
    expect(task.priority).toBe('normal');
    expect(task.version).toBe(1);
    expect(task.labels).toEqual([]);
    expect(task.feedback).toEqual([]);
    expect(task.createdBy).toBe('operator');
    expect(task.columnOrder).toBe(0);
    expect(task.createdAt).toBeGreaterThan(0);
    expect(task.updatedAt).toBe(task.createdAt);
  });

  it('respects explicit status and priority', async () => {
    const task = await createSampleTask({ status: 'backlog', priority: 'critical' });
    expect(task.status).toBe('backlog');
    expect(task.priority).toBe('critical');
  });

  it('assigns sequential columnOrder within same status', async () => {
    const t1 = await createSampleTask({ title: 'A' });
    const t2 = await createSampleTask({ title: 'B' });
    const t3 = await createSampleTask({ title: 'C' });
    expect(t1.columnOrder).toBe(0);
    expect(t2.columnOrder).toBe(1);
    expect(t3.columnOrder).toBe(2);
  });

  it('starts columnOrder at 0 for different status columns', async () => {
    const t1 = await createSampleTask({ status: 'todo' });
    const t2 = await createSampleTask({ status: 'backlog' });
    expect(t1.columnOrder).toBe(0);
    expect(t2.columnOrder).toBe(0);
  });

  it('stores optional fields', async () => {
    const task = await createSampleTask({
      description: 'My description',
      assignee: 'agent:codex',
      labels: ['bug', 'urgent'],
      model: 'gpt-4',
      thinking: 'high',
      dueAt: 9999999,
      estimateMin: 30,
      sourceSessionKey: 'sess-123',
    });
    expect(task.description).toBe('My description');
    expect(task.assignee).toBe('agent:codex');
    expect(task.labels).toEqual(['bug', 'urgent']);
    expect(task.model).toBe('gpt-4');
    expect(task.thinking).toBe('high');
    expect(task.dueAt).toBe(9999999);
    expect(task.estimateMin).toBe(30);
    expect(task.sourceSessionKey).toBe('sess-123');
  });

  it('canonicalizes assignee on create', async () => {
    const task = await createSampleTask({ assignee: 'agent:reviewer:main' });
    expect(task.assignee).toBe('agent:reviewer');

    const persisted = await store.getTask(task.id);
    expect(persisted.assignee).toBe('agent:reviewer');
  });

  it('rejects invalid root assignee on create', async () => {
    await expect(createSampleTask({ assignee: 'agent:main' })).rejects.toThrow(InvalidKanbanAssigneeError);
  });

  it('persists to disk', async () => {
    await createSampleTask({ title: 'Persisted' });
    // Read directly from file
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    expect(raw.tasks.length).toBe(1);
    expect(raw.tasks[0].title).toBe('Persisted');
  });
});

// ── List + filters ───────────────────────────────────────────────────

describe('listTasks', () => {
  it('returns empty list when no tasks', async () => {
    const result = await store.listTasks();
    expect(result.items).toEqual([]);
    expect(result.total).toBe(0);
    expect(result.hasMore).toBe(false);
    expect(result.limit).toBe(50);
    expect(result.offset).toBe(0);
  });

  it('filters by status', async () => {
    await createSampleTask({ title: 'A', status: 'todo' });
    await createSampleTask({ title: 'B', status: 'backlog' });
    await createSampleTask({ title: 'C', status: 'todo' });

    const result = await store.listTasks({ status: ['todo'] });
    expect(result.total).toBe(2);
    expect(result.items.every((t) => t.status === 'todo')).toBe(true);
  });

  it('filters by multiple statuses', async () => {
    await createSampleTask({ status: 'todo' });
    await createSampleTask({ status: 'backlog' });
    await createSampleTask({ status: 'done' });

    const result = await store.listTasks({ status: ['todo', 'backlog'] });
    expect(result.total).toBe(2);
  });

  it('filters by priority', async () => {
    await createSampleTask({ title: 'A', priority: 'high' });
    await createSampleTask({ title: 'B', priority: 'low' });

    const result = await store.listTasks({ priority: ['high'] });
    expect(result.total).toBe(1);
    expect(result.items[0].title).toBe('A');
  });

  it('filters by assignee', async () => {
    await createSampleTask({ assignee: 'agent:codex' });
    await createSampleTask({ assignee: 'operator' });
    await createSampleTask();

    const result = await store.listTasks({ assignee: 'agent:codex' });
    expect(result.total).toBe(1);
    expect(result.items[0].assignee).toBe('agent:codex');
  });

  it('filters by label', async () => {
    await createSampleTask({ labels: ['bug', 'ui'] });
    await createSampleTask({ labels: ['feature'] });

    const result = await store.listTasks({ label: 'bug' });
    expect(result.total).toBe(1);
    expect(result.items[0].labels).toContain('bug');
  });

  it('filters by search query (title, description, labels)', async () => {
    await createSampleTask({ title: 'Fix login button', labels: ['auth'] });
    await createSampleTask({ title: 'Add search', description: 'Full-text search for login page' });
    await createSampleTask({ title: 'Update README' });

    const result = await store.listTasks({ q: 'login' });
    expect(result.total).toBe(2);
  });

  it('search is case-insensitive', async () => {
    await createSampleTask({ title: 'Fix LOGIN Issue' });
    const result = await store.listTasks({ q: 'login' });
    expect(result.total).toBe(1);
  });

  it('paginates with limit and offset', async () => {
    for (let i = 0; i < 5; i++) {
      await createSampleTask({ title: `Task ${i}` });
    }
    const page1 = await store.listTasks({ limit: 2, offset: 0 });
    expect(page1.items.length).toBe(2);
    expect(page1.total).toBe(5);
    expect(page1.hasMore).toBe(true);
    expect(page1.limit).toBe(2);
    expect(page1.offset).toBe(0);

    const page2 = await store.listTasks({ limit: 2, offset: 2 });
    expect(page2.items.length).toBe(2);
    expect(page2.hasMore).toBe(true);

    const page3 = await store.listTasks({ limit: 2, offset: 4 });
    expect(page3.items.length).toBe(1);
    expect(page3.hasMore).toBe(false);
  });

  it('clamps limit to MAX_LIMIT (200)', async () => {
    const result = await store.listTasks({ limit: 999 });
    expect(result.limit).toBe(200);
  });

  it('clamps limit minimum to 1', async () => {
    const result = await store.listTasks({ limit: 0 });
    expect(result.limit).toBe(1);
  });

  it('sorts by status order, then columnOrder, then updatedAt desc', async () => {
    await createSampleTask({ title: 'Backlog', status: 'backlog' });
    await createSampleTask({ title: 'Todo 1', status: 'todo' });
    await createSampleTask({ title: 'Todo 2', status: 'todo' });
    await createSampleTask({ title: 'Done', status: 'done' });

    const result = await store.listTasks();
    expect(result.items.map((t) => t.title)).toEqual(['Backlog', 'Todo 1', 'Todo 2', 'Done']);
  });

  it('sorts by configured board column order for custom statuses', async () => {
    await store.updateConfig({
      columns: [
        { key: 'backlog', title: 'Backlog', visible: true },
        { key: 'blocked', title: 'Blocked', visible: true },
        { key: 'todo', title: 'To Do', visible: true },
        { key: 'in-progress', title: 'In Progress', visible: true },
        { key: 'review', title: 'Review', visible: true },
        { key: 'done', title: 'Done', visible: true },
        { key: 'cancelled', title: 'Cancelled', visible: false },
      ],
    });

    await createSampleTask({ title: 'Todo task', status: 'todo' });
    await createSampleTask({ title: 'Blocked task', status: 'blocked' });

    const result = await store.listTasks();
    expect(result.items.map((t) => t.title)).toEqual(['Blocked task', 'Todo task']);
  });
});

// ── Get ──────────────────────────────────────────────────────────────

describe('getTask', () => {
  it('returns task by id', async () => {
    const created = await createSampleTask({ title: 'Find me' });
    const found = await store.getTask(created.id);
    expect(found.title).toBe('Find me');
    expect(found.id).toBe(created.id);
  });

  it('throws TaskNotFoundError for missing id', async () => {
    await expect(store.getTask('nonexistent')).rejects.toThrow(TaskNotFoundError);
  });
});

// ── Update (CAS) ────────────────────────────────────────────────────

describe('updateTask', () => {
  it('updates fields and bumps version', async () => {
    const task = await createSampleTask();
    const updated = await store.updateTask(task.id, 1, {
      title: 'Updated',
      priority: 'high',
      labels: ['updated'],
    });
    expect(updated.title).toBe('Updated');
    expect(updated.priority).toBe('high');
    expect(updated.labels).toEqual(['updated']);
    expect(updated.version).toBe(2);
    expect(updated.updatedAt).toBeGreaterThanOrEqual(task.updatedAt);
  });

  it('throws VersionConflictError on stale version', async () => {
    const task = await createSampleTask();
    // Update once to bump version to 2
    await store.updateTask(task.id, 1, { title: 'V2' });

    // Try to update with stale version 1
    try {
      await store.updateTask(task.id, 1, { title: 'Stale' });
      expect.fail('Expected VersionConflictError');
    } catch (err) {
      expect(err).toBeInstanceOf(VersionConflictError);
      const conflict = err as VersionConflictError;
      expect(conflict.serverVersion).toBe(2);
      expect(conflict.latest.title).toBe('V2');
    }
  });

  it('re-computes columnOrder on status change', async () => {
    await createSampleTask({ title: 'A', status: 'review' });
    const t2 = await createSampleTask({ title: 'B', status: 'todo' });

    // Move B to review column
    const updated = await store.updateTask(t2.id, t2.version, { status: 'review' });
    // Should be appended after t1 in review column
    expect(updated.status).toBe('review');
    expect(updated.columnOrder).toBe(1);
  });

  it('throws TaskNotFoundError for missing task', async () => {
    await expect(store.updateTask('missing', 1, { title: 'X' })).rejects.toThrow(TaskNotFoundError);
  });

  it('persists updates across reads', async () => {
    const task = await createSampleTask();
    await store.updateTask(task.id, 1, { title: 'Persisted update' });

    const found = await store.getTask(task.id);
    expect(found.title).toBe('Persisted update');
    expect(found.version).toBe(2);
  });

  it('canonicalizes assignee on update when present in patch', async () => {
    const task = await createSampleTask({ assignee: 'agent:codex' });

    const updated = await store.updateTask(task.id, task.version, {
      assignee: 'agent:reviewer:subagent:child',
    });

    expect(updated.assignee).toBe('agent:reviewer');

    const persisted = await store.getTask(task.id);
    expect(persisted.assignee).toBe('agent:reviewer');
  });

  it('does not rewrite a legacy assignee during unrelated updates', async () => {
    const task = await createSampleTask({ assignee: 'agent:codex' });
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    raw.tasks[0].assignee = 'agent:reviewer:main';
    fs.writeFileSync(filePath, JSON.stringify(raw, null, 2));

    const updated = await store.updateTask(task.id, task.version, { title: 'Retitled' });

    expect(updated.assignee).toBe('agent:reviewer:main');

    const persisted = await store.getTask(task.id);
    expect(persisted.assignee).toBe('agent:reviewer:main');
    expect(persisted.title).toBe('Retitled');
  });

  describe('a running card that leaves In Progress', () => {
    async function runningTask() {
      const task = await createSampleTask({ status: 'todo' });
      return store.executeTask(task.id);
    }

    for (const target of ['todo', 'review', 'done'] as const) {
      it(`ends its run as aborted when moved to ${target}`, async () => {
        const running = await runningTask();
        expect(running.run!.status).toBe('running');

        const moved = await store.updateTask(running.id, running.version, { status: target });
        expect(moved.status).toBe(target);
        expect(moved.run!.status).toBe('aborted');
        expect(moved.run!.endedAt).toBe(moved.updatedAt);

        const persisted = await store.getTask(running.id);
        expect(persisted.run!.status).toBe('aborted');
      });
    }

    it('drops the agent\'s late result, as after an Abort', async () => {
      const running = await runningTask();
      await store.updateTask(running.id, running.version, { status: 'review' });

      await expect(store.completeRun(running.id, running.run!.sessionKey, 'late result'))
        .rejects.toThrow(InvalidTransitionError);
      expect((await store.getTask(running.id)).status).toBe('review');
    });

    it('keeps the run running on an edit that does not change the status', async () => {
      const running = await runningTask();
      const edited = await store.updateTask(running.id, running.version, { title: 'Retitled' });
      expect(edited.status).toBe('in-progress');
      expect(edited.run!.status).toBe('running');
      expect(edited.run!.endedAt).toBeUndefined();
    });

    it('keeps the run running when the patch sets in-progress again', async () => {
      const running = await runningTask();
      const same = await store.updateTask(running.id, running.version, { status: 'in-progress', title: 'Same column' });
      expect(same.status).toBe('in-progress');
      expect(same.run!.status).toBe('running');
      expect(same.run!.endedAt).toBeUndefined();
    });

    it('leaves a finished run alone when its card moves', async () => {
      const running = await runningTask();
      const completed = await store.completeRun(running.id, running.run!.sessionKey, 'done');
      expect(completed.run!.status).toBe('done');

      const moved = await store.updateTask(completed.id, completed.version, { status: 'done' });
      expect(moved.run!.status).toBe('done');
    });
  });
});

// ── Delete ───────────────────────────────────────────────────────────

describe('deleteTask', () => {
  it('removes a task', async () => {
    const task = await createSampleTask();
    await store.deleteTask(task.id);
    const result = await store.listTasks();
    expect(result.total).toBe(0);
  });

  it('throws TaskNotFoundError for missing task', async () => {
    await expect(store.deleteTask('missing')).rejects.toThrow(TaskNotFoundError);
  });

  it('does not affect other tasks', async () => {
    await createSampleTask({ title: 'Keep' });
    const t2 = await createSampleTask({ title: 'Delete' });
    await store.deleteTask(t2.id);
    const result = await store.listTasks();
    expect(result.total).toBe(1);
    expect(result.items[0].title).toBe('Keep');
  });
});

// ── Reorder ──────────────────────────────────────────────────────────

describe('reorderTask', () => {
  it('moves task within same column', async () => {
    await createSampleTask({ title: 'A', status: 'todo' });
    await createSampleTask({ title: 'B', status: 'todo' });
    const t3 = await createSampleTask({ title: 'C', status: 'todo' });

    // Move C to index 0 (top)
    const reordered = await store.reorderTask(t3.id, t3.version, 'todo', 0);
    expect(reordered.columnOrder).toBe(0);

    // Verify full order
    const result = await store.listTasks({ status: ['todo'] });
    expect(result.items.map((t) => t.title)).toEqual(['C', 'A', 'B']);
  });

  it('moves task to a different column', async () => {
    const t1 = await createSampleTask({ title: 'A', status: 'todo' });
    await createSampleTask({ title: 'B', status: 'in-progress' });

    // Move A to in-progress at index 0
    const reordered = await store.reorderTask(t1.id, t1.version, 'in-progress', 0);
    expect(reordered.status).toBe('in-progress');
    expect(reordered.columnOrder).toBe(0);

    // B should now be at index 1
    const result = await store.listTasks({ status: ['in-progress'] });
    expect(result.items.map((t) => t.title)).toEqual(['A', 'B']);
  });

  it('clamps index to column bounds', async () => {
    const t1 = await createSampleTask({ title: 'A', status: 'todo' });
    // Move to index 999 (should clamp to end)
    const reordered = await store.reorderTask(t1.id, t1.version, 'review', 999);
    expect(reordered.status).toBe('review');
    expect(reordered.columnOrder).toBe(0);
  });

  it('throws VersionConflictError on stale version', async () => {
    const task = await createSampleTask();
    await store.updateTask(task.id, 1, { title: 'V2' });

    try {
      await store.reorderTask(task.id, 1, 'backlog', 0);
      expect.fail('Expected VersionConflictError');
    } catch (err) {
      expect(err).toBeInstanceOf(VersionConflictError);
    }
  });

  it('throws TaskNotFoundError for missing task', async () => {
    await expect(store.reorderTask('missing', 1, 'todo', 0)).rejects.toThrow(TaskNotFoundError);
  });

  it('bumps version on reorder', async () => {
    const task = await createSampleTask();
    const reordered = await store.reorderTask(task.id, task.version, 'todo', 0);
    expect(reordered.version).toBe(2);
  });

  describe('a running card', () => {
    async function runningTask() {
      const task = await createSampleTask({ status: 'todo' });
      return store.executeTask(task.id);
    }

    for (const target of ['todo', 'review', 'done'] as const) {
      it(`ends its run as aborted when dragged to ${target}`, async () => {
        const running = await runningTask();

        const moved = await store.reorderTask(running.id, running.version, target, 0);
        expect(moved.status).toBe(target);
        expect(moved.run!.status).toBe('aborted');
        expect(moved.run!.endedAt).toBe(moved.updatedAt);

        const persisted = await store.getTask(running.id);
        expect(persisted.run!.status).toBe('aborted');
      });
    }

    it('keeps its run running when it is reordered within In Progress', async () => {
      await createSampleTask({ title: 'Other', status: 'in-progress' });
      const running = await runningTask();

      const moved = await store.reorderTask(running.id, running.version, 'in-progress', 0);
      expect(moved.status).toBe('in-progress');
      expect(moved.run!.status).toBe('running');
      expect(moved.run!.endedAt).toBeUndefined();
    });
  });
});

// ── Config ───────────────────────────────────────────────────────────

describe('config', () => {
  it('returns default config', async () => {
    const cfg = await store.getConfig();
    expect(cfg.proposalPolicy).toBe('confirm');
    expect(cfg.defaults.status).toBe('todo');
    expect(cfg.defaults.priority).toBe('normal');
    expect(cfg.columns.length).toBe(6);
  });

  it('updates config partially', async () => {
    const updated = await store.updateConfig({ proposalPolicy: 'auto', defaultModel: 'claude-sonnet-4-6' });
    expect(updated.proposalPolicy).toBe('auto');
    expect(updated.defaultModel).toBe('claude-sonnet-4-6');
    // Other fields untouched
    expect(updated.defaults.status).toBe('todo');
  });

  it('updates defaults nested', async () => {
    const updated = await store.updateConfig({ defaults: { status: 'backlog', priority: 'high' } });
    expect(updated.defaults.status).toBe('backlog');
    expect(updated.defaults.priority).toBe('high');
  });

  it('persists config changes', async () => {
    await store.updateConfig({ proposalPolicy: 'auto' });
    const cfg = await store.getConfig();
    expect(cfg.proposalPolicy).toBe('auto');
  });

  it('preserves custom default status across reads', async () => {
    await store.updateConfig({
      columns: [
        { key: 'backlog', title: 'Backlog', visible: true },
        { key: 'todo', title: 'To Do', visible: true },
        { key: 'in-progress', title: 'In Progress', visible: true },
        { key: 'review', title: 'Review', visible: true },
        { key: 'blocked', title: 'Blocked', visible: true },
        { key: 'done', title: 'Done', visible: true },
        { key: 'cancelled', title: 'Cancelled', visible: false },
      ],
      defaults: { status: 'blocked', priority: 'normal' },
    });

    const cfg = await store.getConfig();
    expect(cfg.defaults.status).toBe('blocked');

    const task = await createSampleTask({ title: 'Uses custom default' });
    expect(task.status).toBe('blocked');
  });

  it('rejects config updates that remove a status used by existing tasks', async () => {
    await store.updateConfig({
      columns: [
        { key: 'backlog', title: 'Backlog', visible: true },
        { key: 'todo', title: 'To Do', visible: true },
        { key: 'in-progress', title: 'In Progress', visible: true },
        { key: 'review', title: 'Review', visible: true },
        { key: 'blocked', title: 'Blocked', visible: true },
        { key: 'done', title: 'Done', visible: true },
        { key: 'cancelled', title: 'Cancelled', visible: false },
      ],
    });
    await createSampleTask({ title: 'Blocked task', status: 'blocked' });

    await expect(store.updateConfig({
      columns: [
        { key: 'backlog', title: 'Backlog', visible: true },
        { key: 'todo', title: 'To Do', visible: true },
        { key: 'in-progress', title: 'In Progress', visible: true },
        { key: 'review', title: 'Review', visible: true },
        { key: 'done', title: 'Done', visible: true },
        { key: 'cancelled', title: 'Cancelled', visible: false },
      ],
    })).rejects.toBeInstanceOf(InvalidBoardConfigError);
  });

  it('rejects config updates that remove required built-in columns', async () => {
    await expect(store.updateConfig({
      columns: [
        { key: 'backlog', title: 'Backlog', visible: true },
        { key: 'todo', title: 'To Do', visible: true },
        { key: 'in-progress', title: 'In Progress', visible: true },
        { key: 'review', title: 'Review', visible: true },
        { key: 'cancelled', title: 'Cancelled', visible: false },
      ],
    })).rejects.toBeInstanceOf(InvalidBoardConfigError);
  });

  it('lets a column go once only resolved proposals name it, but not while one is pending', async () => {
    const withBlocked = [
      { key: 'backlog', title: 'Backlog', visible: true },
      { key: 'todo', title: 'To Do', visible: true },
      { key: 'in-progress', title: 'In Progress', visible: true },
      { key: 'review', title: 'Review', visible: true },
      { key: 'blocked', title: 'Blocked', visible: true },
      { key: 'done', title: 'Done', visible: true },
      { key: 'cancelled', title: 'Cancelled', visible: false },
    ];
    const withoutBlocked = withBlocked.filter((column) => column.key !== 'blocked');
    await store.updateConfig({ columns: withBlocked });

    const rejected = await store.createProposal({
      type: 'create', payload: { title: 'Old idea', status: 'blocked' }, proposedBy: 'operator',
    });
    await store.rejectProposal(rejected.id, 'no');
    await expect(store.updateConfig({ columns: withoutBlocked })).resolves.toBeDefined();

    await store.updateConfig({ columns: withBlocked });
    await store.createProposal({
      type: 'create', payload: { title: 'Pending idea', status: 'blocked' }, proposedBy: 'operator',
    });
    await expect(store.updateConfig({ columns: withoutBlocked })).rejects.toBeInstanceOf(InvalidBoardConfigError);
  });

  it('clamps non-finite list limit and offset to the defaults', async () => {
    await createSampleTask({ title: 'One' });
    await createSampleTask({ title: 'Two' });
    const result = await store.listTasks({ limit: Number.NaN, offset: Number.NaN });
    expect(result.items).toHaveLength(2);
    expect(result.limit).toBeGreaterThan(0);
    expect(result.offset).toBe(0);
  });
});

// ── Concurrency ──────────────────────────────────────────────────────

describe('concurrency', () => {
  it('serializes concurrent creates correctly', async () => {
    const promises = Array.from({ length: 10 }, (_, i) =>
      store.createTask({ title: `Task ${i}`, createdBy: 'operator' }),
    );
    const tasks = await Promise.all(promises);
    expect(tasks.length).toBe(10);

    const result = await store.listTasks({ limit: 200 });
    expect(result.total).toBe(10);
    // All IDs should be unique
    const ids = new Set(result.items.map((t) => t.id));
    expect(ids.size).toBe(10);
  });
});

// ── Reset ────────────────────────────────────────────────────────────

describe('reset', () => {
  it('clears all tasks', async () => {
    await createSampleTask();
    await createSampleTask();
    await store.reset();

    const result = await store.listTasks();
    expect(result.total).toBe(0);
  });
});

// ── Execute ──────────────────────────────────────────────────────────

describe('executeTask', () => {
  it('moves task from todo to in-progress with run link', async () => {
    const task = await createSampleTask({ status: 'todo' });
    const executed = await store.executeTask(task.id);

    expect(executed.status).toBe('in-progress');
    expect(executed.run).toBeDefined();
    expect(executed.run!.status).toBe('running');
    expect(executed.run!.sessionKey).toMatch(new RegExp(`^kb-${task.id}-\\d+$`));
    expect(executed.run!.startedAt).toBeGreaterThan(0);
    expect(executed.run!.endedAt).toBeUndefined();
    expect(executed.version).toBe(task.version + 1);
  });

  it('moves task from backlog to in-progress', async () => {
    const task = await createSampleTask({ status: 'backlog' });
    const executed = await store.executeTask(task.id);
    expect(executed.status).toBe('in-progress');
    expect(executed.run!.status).toBe('running');
  });

  it('applies model and thinking overrides', async () => {
    const task = await createSampleTask({ status: 'todo' });
    const executed = await store.executeTask(task.id, { model: 'gpt-5', thinking: 'high' });
    expect(executed.model).toBe('gpt-5');
    expect(executed.thinking).toBe('high');
  });

  it('is idempotent when task already has active run', async () => {
    const task = await createSampleTask({ status: 'todo' });
    const first = await store.executeTask(task.id);
    const second = await store.executeTask(first.id);

    // Should return same data without version bump
    expect(second.version).toBe(first.version);
    expect(second.run!.sessionKey).toBe(first.run!.sessionKey);
  });

  it('uses a unique run key for same-millisecond reruns', async () => {
    const task = await createSampleTask({ status: 'todo' });
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_777_777_777_777);

    try {
      const run1 = await store.executeTask(task.id);
      const aborted = await store.abortTask(run1.id, 'rerun');
      const run2 = await store.executeTask(aborted.id);

      expect(run2.run!.sessionKey).not.toBe(run1.run!.sessionKey);

      await expect(store.completeRun(run2.id, run1.run!.sessionKey, 'stale result')).rejects.toThrow(InvalidTransitionError);

      const fresh = await store.getTask(task.id);
      expect(fresh.status).toBe('in-progress');
      expect(fresh.run?.status).toBe('running');
      expect(fresh.run?.sessionKey).toBe(run2.run!.sessionKey);
      expect(fresh.result).toBeUndefined();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('throws InvalidTransitionError for done task', async () => {
    const task = await createSampleTask({ status: 'todo' });
    // Manually set to done via updateTask
    await store.updateTask(task.id, task.version, { status: 'done' });

    try {
      await store.executeTask(task.id);
      expect.fail('Expected InvalidTransitionError');
    } catch (err) {
      expect(err).toBeInstanceOf(InvalidTransitionError);
      const ite = err as InvalidTransitionError;
      expect(ite.from).toBe('done');
      expect(ite.to).toBe('in-progress');
    }
  });

  it('throws InvalidTransitionError for review task', async () => {
    const task = await createSampleTask({ status: 'todo' });
    await store.updateTask(task.id, task.version, { status: 'review' });
    await expect(store.executeTask(task.id)).rejects.toThrow(InvalidTransitionError);
  });

  it('throws TaskNotFoundError for missing task', async () => {
    await expect(store.executeTask('nonexistent')).rejects.toThrow(TaskNotFoundError);
  });

  it('re-computes columnOrder for in-progress column', async () => {
    const existing = await createSampleTask({ status: 'todo' });
    // Put an existing task in in-progress
    await store.updateTask(existing.id, existing.version, { status: 'in-progress' });

    const task = await createSampleTask({ status: 'todo' });
    const executed = await store.executeTask(task.id);
    expect(executed.columnOrder).toBe(1);
  });
});

describe('canonical run session key', () => {
  it('accepts a precomputed run correlation key in executeTask', async () => {
    const task = await createSampleTask({ status: 'todo' });
    const rootSessionKey = 'kanban-root:test-task';
    
    const executed = await store.executeTask(task.id, { sessionKey: rootSessionKey });

    expect(executed.status).toBe('in-progress');
    expect(executed.run).toBeDefined();
    expect(executed.run!.status).toBe('running');
    expect(executed.run!.sessionKey).toBe(rootSessionKey);
    expect(executed.version).toBe(task.version + 1);
  });

  it('preserves stale-run protection: old run cannot rewrite active canonical session key', async () => {
    const task = await createSampleTask({ status: 'todo' });
    const rootSessionKey1 = 'kanban-root:run-1';
    const rootSessionKey2 = 'kanban-root:run-2';

    // First run
    const run1 = await store.executeTask(task.id, { sessionKey: rootSessionKey1 });
    expect(run1.run!.sessionKey).toBe(rootSessionKey1);

    // Abort and re-execute with new root session key
    const aborted = await store.abortTask(run1.id);
    expect(aborted.run!.status).toBe('aborted');

    const run2 = await store.executeTask(aborted.id, { sessionKey: rootSessionKey2 });
    expect(run2.run!.sessionKey).toBe(rootSessionKey2);
    expect(run2.run!.status).toBe('running');

    // Stale run completion with old session key should fail
    await expect(
      store.completeRun(run2.id, rootSessionKey1, 'stale result')
    ).rejects.toThrow(InvalidTransitionError);

    // Verify active run is still intact
    const current = await store.getTask(task.id);
    expect(current.run?.status).toBe('running');
    expect(current.run?.sessionKey).toBe(rootSessionKey2);
    expect(current.result).toBeUndefined();
  });

  it('still generates auto keys when no custom session key is provided', async () => {
    const task = await createSampleTask({ status: 'todo' });
    
    const executed = await store.executeTask(task.id);

    expect(executed.run!.sessionKey).toMatch(new RegExp(`^kb-${task.id}-\\d+`));
  });
});

describe('attachRunIdentifiers', () => {
  it('persists stable spawned identifiers without bumping the task version', async () => {
    const task = await createSampleTask({ status: 'todo' });
    const executed = await store.executeTask(task.id);

    const linked = await store.attachRunIdentifiers(executed.id, executed.run!.sessionKey, {
      childSessionKey: 'agent:main:subagent:stable-child',
      runId: 'stable-run-123',
    });

    expect(linked).not.toBeNull();
    expect(linked!.run?.sessionKey).toBe(executed.run!.sessionKey);
    expect(linked!.run?.childSessionKey).toBe('agent:main:subagent:stable-child');
    expect(linked!.run?.sessionId).toBe('agent:main:subagent:stable-child');
    expect(linked!.run?.runId).toBe('stable-run-123');
    expect(linked!.version).toBe(executed.version);

    const fresh = await store.getTask(task.id);
    expect(fresh.run?.childSessionKey).toBe('agent:main:subagent:stable-child');
    expect(fresh.run?.sessionId).toBe('agent:main:subagent:stable-child');
    expect(fresh.run?.runId).toBe('stable-run-123');
    expect(fresh.version).toBe(executed.version);
  });

  it('ignores stale spawned identifiers after a rerun replaces the active run', async () => {
    const task = await createSampleTask({ status: 'todo' });
    const run1 = await store.executeTask(task.id);
    await store.abortTask(run1.id, 'rerun');
    const rerunnable = await store.getTask(task.id);
    const run2 = await store.executeTask(rerunnable.id);

    const linked = await store.attachRunIdentifiers(run2.id, run1.run!.sessionKey, {
      childSessionKey: 'agent:main:subagent:stale-child',
      runId: 'stale-run-123',
    });

    expect(linked).toBeNull();

    const fresh = await store.getTask(task.id);
    expect(fresh.run?.sessionKey).toBe(run2.run!.sessionKey);
    expect(fresh.run?.childSessionKey).toBeUndefined();
    expect(fresh.run?.runId).toBeUndefined();
  });
});

// ── Approve ──────────────────────────────────────────────────────────

describe('approveTask', () => {
  it('moves task from review to done', async () => {
    const task = await createSampleTask({ status: 'todo' });
    await store.updateTask(task.id, task.version, { status: 'review' });
    const reviewed = await store.getTask(task.id);

    const approved = await store.approveTask(reviewed.id);
    expect(approved.status).toBe('done');
    expect(approved.version).toBe(reviewed.version + 1);
  });

  it('adds feedback note when provided', async () => {
    const task = await createSampleTask({ status: 'todo' });
    await store.updateTask(task.id, task.version, { status: 'review' });
    const reviewed = await store.getTask(task.id);

    const approved = await store.approveTask(reviewed.id, 'Looks great!', 'operator');
    expect(approved.feedback.length).toBe(1);
    expect(approved.feedback[0].note).toBe('Looks great!');
    expect(approved.feedback[0].by).toBe('operator');
  });

  it('does not add feedback when no note', async () => {
    const task = await createSampleTask({ status: 'todo' });
    await store.updateTask(task.id, task.version, { status: 'review' });
    const reviewed = await store.getTask(task.id);

    const approved = await store.approveTask(reviewed.id);
    expect(approved.feedback.length).toBe(0);
  });

  it('throws InvalidTransitionError for non-review task', async () => {
    const task = await createSampleTask({ status: 'todo' });

    try {
      await store.approveTask(task.id);
      expect.fail('Expected InvalidTransitionError');
    } catch (err) {
      expect(err).toBeInstanceOf(InvalidTransitionError);
      const ite = err as InvalidTransitionError;
      expect(ite.from).toBe('todo');
      expect(ite.to).toBe('done');
    }
  });

  it('throws TaskNotFoundError for missing task', async () => {
    await expect(store.approveTask('nonexistent')).rejects.toThrow(TaskNotFoundError);
  });

  it('approves the version the operator reviewed', async () => {
    const task = await createSampleTask({ status: 'todo' });
    await store.updateTask(task.id, task.version, { status: 'review' });
    const reviewed = await store.getTask(task.id);

    const approved = await store.approveTask(reviewed.id, undefined, 'operator', reviewed.version);
    expect(approved.status).toBe('done');
  });

  it('leaves a task that changed since the review in review', async () => {
    const task = await createSampleTask({ status: 'todo' });
    await store.updateTask(task.id, task.version, { status: 'review' });
    const seen = await store.getTask(task.id);
    // A worker sends a newer result back to review
    await store.updateTask(seen.id, seen.version, { result: 'A newer result' });

    try {
      await store.approveTask(seen.id, undefined, 'operator', seen.version);
      expect.fail('Expected VersionConflictError');
    } catch (err) {
      expect(err).toBeInstanceOf(VersionConflictError);
      expect((err as VersionConflictError).serverVersion).toBe(seen.version + 1);
    }
    const after = await store.getTask(seen.id);
    expect(after.status).toBe('review');
    expect(after.result).toBe('A newer result');
  });
});

// ── Reject ───────────────────────────────────────────────────────────

describe('rejectTask', () => {
  it('moves task from review to todo with feedback', async () => {
    const task = await createSampleTask({ status: 'todo' });
    await store.updateTask(task.id, task.version, { status: 'review' });
    const reviewed = await store.getTask(task.id);

    const rejected = await store.rejectTask(reviewed.id, 'Needs more work');
    expect(rejected.status).toBe('todo');
    expect(rejected.feedback.length).toBe(1);
    expect(rejected.feedback[0].note).toBe('Needs more work');
    expect(rejected.version).toBe(reviewed.version + 1);
  });

  it('clears run and result on reject', async () => {
    const task = await createSampleTask({ status: 'todo' });
    // Simulate an executed + completed task in review
    await store.updateTask(task.id, task.version, {
      status: 'review',
      run: { sessionKey: 'test', startedAt: Date.now(), endedAt: Date.now(), status: 'done' },
      result: 'Some result',
      resultAt: Date.now(),
    });
    const reviewed = await store.getTask(task.id);

    const rejected = await store.rejectTask(reviewed.id, 'Redo this');
    expect(rejected.run).toBeUndefined();
    expect(rejected.result).toBeUndefined();
    expect(rejected.resultAt).toBeUndefined();
  });

  it('keeps the result it sent back on the note, for the next run, and caps a long one', async () => {
    const task = await createSampleTask({ status: 'todo' });
    await store.updateTask(task.id, task.version, { status: 'review', result: 'Some result' });
    const rejected = await store.rejectTask(task.id, 'Redo this');
    expect(rejected.feedback).toEqual([expect.objectContaining({ note: 'Redo this', result: 'Some result' })]);

    const long = await createSampleTask({ status: 'todo' });
    await store.updateTask(long.id, long.version, { status: 'review', result: 'x'.repeat(10_000) });
    const [entry] = (await store.rejectTask(long.id, 'Shorter')).feedback;
    expect(entry.result).toBe(`${'x'.repeat(4_000)}\n\n[truncated]`);

    const empty = await createSampleTask({ status: 'todo' });
    await store.updateTask(empty.id, empty.version, { status: 'review' });
    const [bare] = (await store.rejectTask(empty.id, 'No result to keep')).feedback;
    expect(bare).not.toHaveProperty('result');
  });

  it('throws InvalidTransitionError for non-review task', async () => {
    const task = await createSampleTask({ status: 'todo' });
    await expect(store.rejectTask(task.id, 'nope')).rejects.toThrow(InvalidTransitionError);
  });

  it('leaves a task that changed since the review in review, with its unseen result', async () => {
    const task = await createSampleTask({ status: 'todo' });
    await store.updateTask(task.id, task.version, { status: 'review' });
    const seen = await store.getTask(task.id);
    await store.updateTask(seen.id, seen.version, { result: 'A newer result' });

    await expect(store.rejectTask(seen.id, 'Redo', 'operator', seen.version)).rejects.toBeInstanceOf(VersionConflictError);
    const after = await store.getTask(seen.id);
    expect(after.status).toBe('review');
    expect(after.result).toBe('A newer result');

    const rejected = await store.rejectTask(after.id, 'Redo', 'operator', after.version);
    expect(rejected.status).toBe('todo');
  });

  it('throws TaskNotFoundError for missing task', async () => {
    await expect(store.rejectTask('nonexistent', 'nope')).rejects.toThrow(TaskNotFoundError);
  });
});

// ── Abort ────────────────────────────────────────────────────────────

describe('abortTask', () => {
  it('aborts running task and moves back to todo', async () => {
    const task = await createSampleTask({ status: 'todo' });
    const executed = await store.executeTask(task.id);

    const aborted = await store.abortTask(executed.id, 'Taking too long');
    expect(aborted.status).toBe('todo');
    expect(aborted.run!.status).toBe('aborted');
    expect(aborted.run!.endedAt).toBeGreaterThan(0);
    expect(aborted.feedback.length).toBe(1);
    expect(aborted.feedback[0].note).toBe('Taking too long');
    expect(aborted.version).toBe(executed.version + 1);
  });

  it('aborts without note', async () => {
    const task = await createSampleTask({ status: 'todo' });
    const executed = await store.executeTask(task.id);

    const aborted = await store.abortTask(executed.id);
    expect(aborted.status).toBe('todo');
    expect(aborted.run!.status).toBe('aborted');
    expect(aborted.feedback.length).toBe(0);
  });

  it('throws InvalidTransitionError for non-in-progress task', async () => {
    const task = await createSampleTask({ status: 'todo' });
    await expect(store.abortTask(task.id)).rejects.toThrow(InvalidTransitionError);
  });

  it('throws InvalidTransitionError for in-progress task without active run', async () => {
    const task = await createSampleTask({ status: 'todo' });
    // Set to in-progress without run
    await store.updateTask(task.id, task.version, { status: 'in-progress' });
    const updated = await store.getTask(task.id);
    await expect(store.abortTask(updated.id)).rejects.toThrow(InvalidTransitionError);
  });

  it('throws TaskNotFoundError for missing task', async () => {
    await expect(store.abortTask('nonexistent')).rejects.toThrow(TaskNotFoundError);
  });
});

// ── Complete run ─────────────────────────────────────────────────────

describe('completeRun', () => {
  it('audits the executing agent separately from the proposal author', async () => {
    const task = await createSampleTask({ status: 'todo' });
    const executed = await store.executeTask(task.id);
    const parentSessionKey = 'agent:reviewer:main';
    const childSessionKey = 'agent:reviewer:subagent:stable-child';
    await store.completeRun(task.id, executed.run!.sessionKey, 'Done', undefined, {
      parentSessionKey,
      childSessionKey,
      proposals: [{
        type: 'create', payload: { title: 'Follow up' }, proposedBy: 'operator',
        sourceSessionKey: childSessionKey,
      }],
    });

    const auditPath = path.join(path.dirname(filePath), 'audit.log');
    const lines = (await fs.promises.readFile(auditPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    expect(lines.find((l) => l.action === 'proposal_create')).toMatchObject({
      proposedBy: 'operator', runAgentId: 'reviewer',
    });
  });

  it('completes successfully: moves to review with result', async () => {
    const task = await createSampleTask({ status: 'todo' });
    const executed = await store.executeTask(task.id);

    const completed = await store.completeRun(executed.id, executed.run!.sessionKey, 'Task output here');
    expect(completed.status).toBe('review');
    expect(completed.run!.status).toBe('done');
    expect(completed.run!.endedAt).toBeGreaterThan(0);
    expect(completed.result).toBe('Task output here');
    expect(completed.resultAt).toBeGreaterThan(0);
    expect(completed.version).toBe(executed.version + 1);
  });

  it('completes with error: moves back to todo', async () => {
    const task = await createSampleTask({ status: 'todo' });
    const executed = await store.executeTask(task.id);

    const completed = await store.completeRun(executed.id, executed.run!.sessionKey, undefined, 'Runtime error');
    expect(completed.status).toBe('todo');
    expect(completed.run!.status).toBe('error');
    expect(completed.run!.error).toBe('Runtime error');
    expect(completed.run!.endedAt).toBeGreaterThan(0);
  });

  it('throws InvalidTransitionError when no active run', async () => {
    const task = await createSampleTask({ status: 'todo' });
    await expect(store.completeRun(task.id, 'missing-run-key', 'result')).rejects.toThrow(InvalidTransitionError);
  });

  it('completes when the child session key matches the active run identifiers', async () => {
    const task = await createSampleTask({ status: 'todo' });
    const executed = await store.executeTask(task.id);
    const linked = await store.attachRunIdentifiers(executed.id, executed.run!.sessionKey, {
      childSessionKey: 'agent:main:subagent:stable-child',
      runId: 'stable-run-123',
    });

    const completed = await store.completeRun(linked!.id, 'agent:main:subagent:stable-child', 'Task output here');
    expect(completed.status).toBe('review');
    expect(completed.run!.status).toBe('done');
    expect(completed.run!.childSessionKey).toBe('agent:main:subagent:stable-child');
    expect(completed.run!.runId).toBe('stable-run-123');
  });

  it('completes when the runId matches the active run identifiers', async () => {
    const task = await createSampleTask({ status: 'todo' });
    const executed = await store.executeTask(task.id);
    const linked = await store.attachRunIdentifiers(executed.id, executed.run!.sessionKey, {
      childSessionKey: 'agent:main:subagent:stable-child',
      runId: 'stable-run-123',
    });

    const completed = await store.completeRun(linked!.id, 'stable-run-123', 'Task output here');
    expect(completed.status).toBe('review');
    expect(completed.run!.status).toBe('done');
    expect(completed.run!.childSessionKey).toBe('agent:main:subagent:stable-child');
    expect(completed.run!.runId).toBe('stable-run-123');
  });

  it('throws InvalidTransitionError when session key does not match the active run', async () => {
    const task = await createSampleTask({ status: 'todo' });
    const executed = await store.executeTask(task.id);

    await expect(store.completeRun(executed.id, `${executed.run!.sessionKey}-stale`, 'result')).rejects.toThrow(InvalidTransitionError);

    const fresh = await store.getTask(task.id);
    expect(fresh.status).toBe('in-progress');
    expect(fresh.run?.status).toBe('running');
    expect(fresh.run?.sessionKey).toBe(executed.run!.sessionKey);
    expect(fresh.result).toBeUndefined();
  });

  it('rejects late completion from run 1 after run 2 is active', async () => {
    const task = await createSampleTask({ status: 'todo' });
    const run1 = await store.executeTask(task.id);
    await store.abortTask(run1.id, 'rerun');
    const rerunnable = await store.getTask(task.id);
    const run2 = await store.executeTask(rerunnable.id);

    await expect(store.completeRun(run2.id, run1.run!.sessionKey, 'stale result')).rejects.toThrow(InvalidTransitionError);

    const fresh = await store.getTask(task.id);
    expect(fresh.status).toBe('in-progress');
    expect(fresh.run?.status).toBe('running');
    expect(fresh.run?.sessionKey).toBe(run2.run!.sessionKey);
    expect(fresh.result).toBeUndefined();
  });

  it('throws TaskNotFoundError for missing task', async () => {
    await expect(store.completeRun('nonexistent', 'missing-run-key', 'result')).rejects.toThrow(TaskNotFoundError);
  });

  it('completes without result string on success', async () => {
    const task = await createSampleTask({ status: 'todo' });
    const executed = await store.executeTask(task.id);

    const completed = await store.completeRun(executed.id, executed.run!.sessionKey);
    expect(completed.status).toBe('review');
    expect(completed.run!.status).toBe('done');
    expect(completed.result).toBeUndefined();
  });
});

// ── Reconcile stale runs ─────────────────────────────────────────────

// ── Full workflow (execute → complete → approve) ─────────────────────

describe('full workflow', () => {
  it('execute → completeRun → approve', async () => {
    const task = await createSampleTask({ status: 'todo' });

    // Execute
    const executed = await store.executeTask(task.id);
    expect(executed.status).toBe('in-progress');

    // Complete run
    const completed = await store.completeRun(executed.id, executed.run!.sessionKey, 'Done!');
    expect(completed.status).toBe('review');

    // Approve
    const approved = await store.approveTask(completed.id, 'LGTM');
    expect(approved.status).toBe('done');
    expect(approved.feedback.length).toBe(1);
  });

  it('execute → completeRun → reject → re-execute', async () => {
    const task = await createSampleTask({ status: 'todo' });

    const executed = await store.executeTask(task.id);
    const completed = await store.completeRun(executed.id, executed.run!.sessionKey, 'Half done');
    const rejected = await store.rejectTask(completed.id, 'Not good enough');
    expect(rejected.status).toBe('todo');
    expect(rejected.run).toBeUndefined();

    // Can re-execute after reject
    const reExecuted = await store.executeTask(rejected.id);
    expect(reExecuted.status).toBe('in-progress');
    expect(reExecuted.run!.status).toBe('running');
  });

  it('execute → abort → re-execute', async () => {
    const task = await createSampleTask({ status: 'todo' });

    const executed = await store.executeTask(task.id);
    const aborted = await store.abortTask(executed.id, 'Too slow');
    expect(aborted.status).toBe('todo');

    // Can re-execute after abort (run is still on task but aborted)
    const reExecuted = await store.executeTask(aborted.id);
    expect(reExecuted.status).toBe('in-progress');
    expect(reExecuted.run!.status).toBe('running');
  });
});

// ── Proposals ────────────────────────────────────────────────────────

describe('createProposal', () => {
  it('creates a pending create proposal', async () => {
    const proposal = await store.createProposal({
      type: 'create',
      payload: { title: 'New feature', priority: 'high' },
      proposedBy: 'agent:codex',
    });
    expect(proposal.id).toBeTruthy();
    expect(proposal.type).toBe('create');
    expect(proposal.status).toBe('pending');
    expect(proposal.version).toBe(1);
    expect(proposal.payload.title).toBe('New feature');
    expect(proposal.proposedBy).toBe('agent:codex');
    expect(proposal.proposedAt).toBeGreaterThan(0);
  });

  it('canonicalizes assignee in create proposal payload', async () => {
    const proposal = await store.createProposal({
      type: 'create',
      payload: { title: 'New feature', assignee: 'agent:reviewer:main' },
      proposedBy: 'agent:codex',
    });

    expect(proposal.payload.assignee).toBe('agent:reviewer');
  });

  it('creates a pending update proposal', async () => {
    const task = await createSampleTask();
    const proposal = await store.createProposal({
      type: 'update',
      payload: { id: task.id, status: 'done', result: 'Completed' },
      proposedBy: 'agent:codex',
    });
    expect(proposal.type).toBe('update');
    expect(proposal.status).toBe('pending');
    expect(proposal.payload.id).toBe(task.id);
  });

  it('canonicalizes assignee in update proposal payload', async () => {
    const task = await createSampleTask();
    const proposal = await store.createProposal({
      type: 'update',
      payload: { id: task.id, assignee: 'agent:reviewer:subagent:child' },
      proposedBy: 'agent:codex',
    });

    expect(proposal.payload.assignee).toBe('agent:reviewer');
  });

  it('stores sourceSessionKey', async () => {
    const proposal = await store.createProposal({
      type: 'create',
      payload: { title: 'Tracked' },
      proposedBy: 'agent:codex',
      sourceSessionKey: 'sess-abc',
    });
    expect(proposal.sourceSessionKey).toBe('sess-abc');
  });

  it('records proposedBy and proposal id in the audit event', async () => {
    const proposal = await store.createProposal({
      type: 'create',
      payload: { title: 'Attributable' },
      proposedBy: 'agent:codex',
    });
    const auditPath = path.join(path.dirname(filePath), 'audit.log');
    const lines = (await fs.promises.readFile(auditPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    const entry = lines.filter((l) => l.action === 'proposal_create').at(-1);
    expect(entry.proposedBy).toBe('agent:codex');
    expect(entry.proposalId).toBe(proposal.id);
  });
});

describe('approveProposal', () => {
  it('approve create → task exists', async () => {
    const proposal = await store.createProposal({
      type: 'create',
      payload: { title: 'Agent task', priority: 'high', labels: ['agent'] },
      proposedBy: 'agent:codex',
    });

    const { proposal: approved, task } = await store.approveProposal(proposal.id);
    expect(approved.status).toBe('approved');
    expect(approved.resolvedBy).toBe('operator');
    expect(approved.resolvedAt).toBeGreaterThan(0);
    expect(approved.resultTaskId).toBe(task.id);
    expect(approved.version).toBe(2);

    // Task actually exists in the store
    const found = await store.getTask(task.id);
    expect(found.title).toBe('Agent task');
    expect(found.priority).toBe('high');
    expect(found.labels).toContain('agent');
    expect(found.createdBy).toBe('agent:codex');
  });

  it('approve update → task modified', async () => {
    const task = await createSampleTask({ title: 'Original' });
    const proposal = await store.createProposal({
      type: 'update',
      payload: { id: task.id, title: 'Updated by agent', status: 'done' },
      proposedBy: 'agent:codex',
    });

    const { proposal: approved } = await store.approveProposal(proposal.id);
    expect(approved.status).toBe('approved');
    expect(approved.resultTaskId).toBe(task.id);

    const found = await store.getTask(task.id);
    expect(found.title).toBe('Updated by agent');
    expect(found.status).toBe('done');
  });

  describe('an update proposal on a running card', () => {
    async function runningTask() {
      const task = await createSampleTask({ status: 'todo' });
      return store.executeTask(task.id);
    }

    it('ends the run as aborted when it moves the card out of In Progress', async () => {
      const running = await runningTask();
      const proposal = await store.createProposal({
        type: 'update',
        payload: { id: running.id, status: 'done' },
        proposedBy: 'agent:codex',
      });

      const { task, previous } = await store.approveProposal(proposal.id);
      expect(task.status).toBe('done');
      expect(task.run!.status).toBe('aborted');
      expect(task.run!.endedAt).toBe(task.updatedAt);
      // The route compares this with the result to know the run just ended.
      expect(previous!.run!.status).toBe('running');

      const persisted = await store.getTask(running.id);
      expect(persisted.run!.status).toBe('aborted');
    });

    it('keeps the run running when it only changes the title', async () => {
      const running = await runningTask();
      const proposal = await store.createProposal({
        type: 'update',
        payload: { id: running.id, title: 'Retitled by agent' },
        proposedBy: 'agent:codex',
      });

      const { task } = await store.approveProposal(proposal.id);
      expect(task.title).toBe('Retitled by agent');
      expect(task.status).toBe('in-progress');
      expect(task.run!.status).toBe('running');
      expect(task.run!.endedAt).toBeUndefined();
    });

    it('ends the run too when the board applies the proposal at once (auto mode)', async () => {
      await store.updateConfig({ proposalPolicy: 'auto' });
      const running = await runningTask();

      await store.createProposal({
        type: 'update',
        payload: { id: running.id, status: 'todo' },
        proposedBy: 'agent:codex',
      });

      const persisted = await store.getTask(running.id);
      expect(persisted.status).toBe('todo');
      expect(persisted.run!.status).toBe('aborted');
    });

    it('hands back the card as it was before an auto-applied update, taken inside the same locked section', async () => {
      await store.updateConfig({ proposalPolicy: 'auto' });
      const running = await runningTask();

      const { proposal, task, previous } = await store.createProposalWithTask({
        type: 'update',
        payload: { id: running.id, status: 'todo' },
        proposedBy: 'agent:codex',
      });

      expect(proposal.status).toBe('approved');
      expect(previous!.status).toBe('in-progress');
      expect(previous!.run!.status).toBe('running');
      expect(previous!.version).toBe(running.version);
      expect(task!.status).toBe('todo');
      expect(task!.run!.status).toBe('aborted');
    });

    it('hands back no previous card for a create, or while the proposal waits for approval', async () => {
      const waiting = await store.createProposalWithTask({
        type: 'create',
        payload: { title: 'Waits' },
        proposedBy: 'agent:codex',
      });
      expect(waiting.proposal.status).toBe('pending');
      expect(waiting.previous).toBeUndefined();
      expect(waiting.task).toBeUndefined();

      await store.updateConfig({ proposalPolicy: 'auto' });
      const created = await store.createProposalWithTask({
        type: 'create',
        payload: { title: 'Applied at once' },
        proposedBy: 'agent:codex',
      });
      expect(created.proposal.status).toBe('approved');
      expect(created.task!.title).toBe('Applied at once');
      expect(created.previous).toBeUndefined();
    });
  });

  it('double approve → error', async () => {
    const proposal = await store.createProposal({
      type: 'create',
      payload: { title: 'Double' },
      proposedBy: 'agent:codex',
    });
    await store.approveProposal(proposal.id);

    await expect(store.approveProposal(proposal.id)).rejects.toThrow(ProposalAlreadyResolvedError);
  });

  it('throws ProposalNotFoundError for missing proposal', async () => {
    await expect(store.approveProposal('nonexistent')).rejects.toThrow(ProposalNotFoundError);
  });

  it('throws TaskNotFoundError when update references missing task', async () => {
    const proposal = await store.createProposal({
      type: 'update',
      payload: { id: 'nonexistent-task', status: 'done' },
      proposedBy: 'agent:codex',
    });
    await expect(store.approveProposal(proposal.id)).rejects.toThrow(TaskNotFoundError);
  });

  it('canonicalizes assignee when approving a legacy create proposal payload', async () => {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    raw.proposals.push({
      id: 'legacy-create-proposal',
      type: 'create',
      payload: { title: 'Legacy create', assignee: 'agent:reviewer:main' },
      proposedBy: 'agent:codex',
      proposedAt: Date.now(),
      status: 'pending',
      version: 1,
    });
    fs.writeFileSync(filePath, JSON.stringify(raw, null, 2));

    const { proposal, task } = await store.approveProposal('legacy-create-proposal');

    expect(proposal.status).toBe('approved');
    expect(task.assignee).toBe('agent:reviewer');

    const persisted = await store.getTask(task.id);
    expect(persisted.assignee).toBe('agent:reviewer');
  });

  it('canonicalizes assignee when approving a legacy update proposal payload', async () => {
    const task = await createSampleTask({ assignee: 'agent:codex' });
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    raw.proposals.push({
      id: 'legacy-update-proposal',
      type: 'update',
      payload: { id: task.id, assignee: 'agent:reviewer:subagent:child' },
      proposedBy: 'agent:codex',
      proposedAt: Date.now(),
      status: 'pending',
      version: 1,
    });
    fs.writeFileSync(filePath, JSON.stringify(raw, null, 2));

    const { proposal, task: updated } = await store.approveProposal('legacy-update-proposal');

    expect(proposal.status).toBe('approved');
    expect(updated.assignee).toBe('agent:reviewer');

    const persisted = await store.getTask(task.id);
    expect(persisted.assignee).toBe('agent:reviewer');
  });
});

describe('rejectProposal', () => {
  it('rejects a pending proposal', async () => {
    const proposal = await store.createProposal({
      type: 'create',
      payload: { title: 'Reject me' },
      proposedBy: 'agent:codex',
    });

    const rejected = await store.rejectProposal(proposal.id, 'Not needed');
    expect(rejected.status).toBe('rejected');
    expect(rejected.reason).toBe('Not needed');
    expect(rejected.resolvedBy).toBe('operator');
    expect(rejected.resolvedAt).toBeGreaterThan(0);
    expect(rejected.version).toBe(2);
  });

  it('reject then approve → error', async () => {
    const proposal = await store.createProposal({
      type: 'create',
      payload: { title: 'Reject first' },
      proposedBy: 'agent:codex',
    });
    await store.rejectProposal(proposal.id, 'No');

    await expect(store.approveProposal(proposal.id)).rejects.toThrow(ProposalAlreadyResolvedError);
  });

  it('throws ProposalNotFoundError for missing proposal', async () => {
    await expect(store.rejectProposal('nonexistent')).rejects.toThrow(ProposalNotFoundError);
  });

  it('double reject → error', async () => {
    const proposal = await store.createProposal({
      type: 'create',
      payload: { title: 'Double reject' },
      proposedBy: 'agent:codex',
    });
    await store.rejectProposal(proposal.id);
    await expect(store.rejectProposal(proposal.id)).rejects.toThrow(ProposalAlreadyResolvedError);
  });
});

describe('listProposals', () => {
  it('lists all proposals', async () => {
    await store.createProposal({ type: 'create', payload: { title: 'A' }, proposedBy: 'agent:a' });
    // Small delay to ensure distinct timestamps for stable sort order
    await new Promise((r) => setTimeout(r, 5));
    await store.createProposal({ type: 'create', payload: { title: 'B' }, proposedBy: 'agent:b' });

    const all = await store.listProposals();
    expect(all).toHaveLength(2);
    // Most recent first
    expect(all[0].payload.title).toBe('B');
  });

  it('filters by status', async () => {
    const p1 = await store.createProposal({ type: 'create', payload: { title: 'A' }, proposedBy: 'agent:a' });
    await store.createProposal({ type: 'create', payload: { title: 'B' }, proposedBy: 'agent:b' });
    await store.approveProposal(p1.id);

    const pending = await store.listProposals('pending');
    expect(pending).toHaveLength(1);
    expect(pending[0].payload.title).toBe('B');

    const approved = await store.listProposals('approved');
    expect(approved).toHaveLength(1);
    expect(approved[0].payload.title).toBe('A');
  });

  it('returns empty array when no proposals', async () => {
    const all = await store.listProposals();
    expect(all).toEqual([]);
  });
});

describe('proposal auto mode', () => {
  it('auto mode immediately creates task', async () => {
    await store.updateConfig({ proposalPolicy: 'auto' });

    const proposal = await store.createProposal({
      type: 'create',
      payload: { title: 'Auto-created' },
      proposedBy: 'agent:codex',
    });
    expect(proposal.status).toBe('approved');
    expect(proposal.resultTaskId).toBeTruthy();

    // Task exists
    const task = await store.getTask(proposal.resultTaskId!);
    expect(task.title).toBe('Auto-created');
  });

  it('auto mode immediately applies update', async () => {
    const task = await createSampleTask({ title: 'Before' });
    await store.updateConfig({ proposalPolicy: 'auto' });

    const proposal = await store.createProposal({
      type: 'update',
      payload: { id: task.id, title: 'After auto' },
      proposedBy: 'agent:codex',
    });
    expect(proposal.status).toBe('approved');

    const updated = await store.getTask(task.id);
    expect(updated.title).toBe('After auto');
  });
});

// ── Migration / corrupt data ─────────────────────────────────────────

describe('migration', () => {
  it('handles missing meta gracefully', async () => {
    fs.writeFileSync(filePath, JSON.stringify({ tasks: [], config: null }));
    const result = await store.listTasks();
    expect(result.total).toBe(0);
  });

  it('handles missing tasks array gracefully', async () => {
    fs.writeFileSync(filePath, JSON.stringify({ meta: { schemaVersion: 1 } }));
    const result = await store.listTasks();
    expect(result.total).toBe(0);
  });
});

describe('default path and legacy migration', () => {
  it('stores default data under NERVE_DATA_DIR/kanban', async () => {
    process.env.NERVE_DATA_DIR = path.join(tmpDir, 'nerve-data');
    process.env.NERVE_PROJECT_ROOT = path.join(tmpDir, 'project');

    const defaultStore = new KanbanStore();
    await defaultStore.init();

    const canonicalPath = path.join(process.env.NERVE_DATA_DIR, 'kanban', 'tasks.json');
    expect(fs.existsSync(canonicalPath)).toBe(true);

    const raw = JSON.parse(fs.readFileSync(canonicalPath, 'utf-8'));
    expect(raw.tasks).toEqual([]);
  });

  it('migrates legacy server-dist data into the canonical store', async () => {
    const projectRoot = path.join(tmpDir, 'project');
    const legacyPath = path.join(projectRoot, 'server-dist', 'data', 'kanban', 'tasks.json');
    process.env.NERVE_DATA_DIR = path.join(tmpDir, 'nerve-data');
    process.env.NERVE_PROJECT_ROOT = projectRoot;

    const legacyStore = new KanbanStore(legacyPath);
    await legacyStore.init();
    await legacyStore.createTask({ title: 'Recovered from server-dist', createdBy: 'operator' });

    const defaultStore = new KanbanStore();
    await defaultStore.init();

    const result = await defaultStore.listTasks();
    expect(result.total).toBe(1);
    expect(result.items[0].title).toBe('Recovered from server-dist');
    expect(fs.existsSync(path.join(process.env.NERVE_DATA_DIR, 'kanban', 'audit.log'))).toBe(true);
  });

  it('lazy-initializes and migrates before reads', async () => {
    const projectRoot = path.join(tmpDir, 'project');
    const legacyPath = path.join(projectRoot, 'server-dist', 'data', 'kanban', 'tasks.json');
    process.env.NERVE_DATA_DIR = path.join(tmpDir, 'nerve-data');
    process.env.NERVE_PROJECT_ROOT = projectRoot;

    const legacyStore = new KanbanStore(legacyPath);
    await legacyStore.init();
    await legacyStore.createTask({ title: 'Recovered without explicit init', createdBy: 'operator' });

    const defaultStore = new KanbanStore();
    const result = await defaultStore.listTasks();

    expect(result.total).toBe(1);
    expect(result.items[0].title).toBe('Recovered without explicit init');
  });

  it('migrates legacy server data into the canonical store', async () => {
    const projectRoot = path.join(tmpDir, 'project');
    const legacyPath = path.join(projectRoot, 'server', 'data', 'kanban', 'tasks.json');
    process.env.NERVE_DATA_DIR = path.join(tmpDir, 'nerve-data');
    process.env.NERVE_PROJECT_ROOT = projectRoot;

    const legacyStore = new KanbanStore(legacyPath);
    await legacyStore.init();
    await legacyStore.createTask({ title: 'Recovered from server', createdBy: 'operator' });

    const defaultStore = new KanbanStore();
    await defaultStore.init();

    const result = await defaultStore.listTasks();
    expect(result.total).toBe(1);
    expect(result.items[0].title).toBe('Recovered from server');
  });

  it('prefers the canonical store when canonical and legacy data both exist', async () => {
    const projectRoot = path.join(tmpDir, 'project');
    const canonicalDir = path.join(tmpDir, 'nerve-data', 'kanban');
    const legacyPath = path.join(projectRoot, 'server-dist', 'data', 'kanban', 'tasks.json');
    process.env.NERVE_DATA_DIR = path.join(tmpDir, 'nerve-data');
    process.env.NERVE_PROJECT_ROOT = projectRoot;

    const legacyStore = new KanbanStore(legacyPath);
    await legacyStore.init();
    await legacyStore.createTask({ title: 'Legacy task', createdBy: 'operator' });

    const canonicalStore = new KanbanStore(path.join(canonicalDir, 'tasks.json'));
    await canonicalStore.init();
    await canonicalStore.createTask({ title: 'Canonical task', createdBy: 'operator' });

    const defaultStore = new KanbanStore();
    await defaultStore.init();

    const result = await defaultStore.listTasks();
    expect(result.total).toBe(1);
    expect(result.items[0].title).toBe('Canonical task');
  });

  it('prefers the richer legacy candidate over an empty one', async () => {
    const projectRoot = path.join(tmpDir, 'project');
    const emptyLegacyPath = path.join(projectRoot, 'server-dist', 'data', 'kanban', 'tasks.json');
    const richLegacyPath = path.join(projectRoot, 'server', 'data', 'kanban', 'tasks.json');
    process.env.NERVE_DATA_DIR = path.join(tmpDir, 'nerve-data');
    process.env.NERVE_PROJECT_ROOT = projectRoot;

    const emptyStore = new KanbanStore(emptyLegacyPath);
    await emptyStore.init();

    const richStore = new KanbanStore(richLegacyPath);
    await richStore.init();
    await richStore.createTask({ title: 'Rich legacy task', createdBy: 'operator' });

    const defaultStore = new KanbanStore();
    await defaultStore.init();

    const result = await defaultStore.listTasks();
    expect(result.total).toBe(1);
    expect(result.items[0].title).toBe('Rich legacy task');
  });
});

describe('reviewAt', () => {
  afterEach(() => { vi.useRealTimers(); });

  /** Moves the clock on by a minute, so a new stamp can be told from the old one. */
  const later = () => vi.setSystemTime(Date.now() + 60_000);

  async function inReview() {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 22, 9) });
    const task = await createSampleTask({ title: 'Check the retry', status: 'in-progress' });
    expect(task.reviewAt).toBeUndefined();
    later();
    const review = await store.updateTask(task.id, task.version, { status: 'review' });
    expect(review.reviewAt).toBe(Date.now());
    return review;
  }

  it('is not moved by a note, a label, a drag in the column or an applied proposal', async () => {
    const review = await inReview();
    later();
    const noted = await store.updateTask(review.id, review.version, { feedback: [{ at: Date.now(), by: 'agent:kim', note: 'Tests pass.' }] });
    later();
    const labelled = await store.updateTask(noted.id, noted.version, { labels: ['urgent'] });
    later();
    const dragged = await store.reorderTask(labelled.id, labelled.version, 'review', 0);
    later();
    const proposal = await store.createProposal({ type: 'update', payload: { id: dragged.id, priority: 'high' }, proposedBy: 'agent:kim' });
    const { task: proposed } = await store.approveProposal(proposal.id);
    expect([noted, labelled, dragged, proposed!].map((task) => task.reviewAt)).toEqual(Array(4).fill(review.reviewAt));
  });

  it('is stamped again by a new result, not by the same one sent again', async () => {
    const review = await inReview();
    later();
    const reported = await store.updateTask(review.id, review.version, { result: 'Opened PR 12.' });
    const reportedAt = Date.now();
    expect(reported.reviewAt).toBe(reportedAt);
    later();
    const again = await store.updateTask(reported.id, reported.version, { result: 'Opened PR 12.', labels: ['ci'] });
    expect(again.reviewAt).toBe(reportedAt);
    const cleared = await store.updateTask(again.id, again.version, { result: undefined });
    expect(cleared.reviewAt).toBe(reportedAt);
  });

  it('is dropped on every way out of review, and new when the task comes back', async () => {
    const review = await inReview();
    later();
    const back = await store.rejectTask(review.id, 'Add a test.');
    expect(back.reviewAt).toBeUndefined();
    later();
    const returned = await store.reorderTask(back.id, back.version, 'review', 0);
    expect(returned.reviewAt).toBe(Date.now());
    const moved = await store.updateTask(returned.id, returned.version, { status: 'todo' });
    expect(moved.reviewAt).toBeUndefined();
    const third = await store.updateTask(moved.id, moved.version, { status: 'review' });
    expect((await store.approveTask(third.id)).reviewAt).toBeUndefined();
  });

  it('is stamped when a run ends well and on a task created straight into review', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 22, 9) });
    const task = await createSampleTask({ title: 'Run me', status: 'todo' });
    const running = await store.executeTask(task.id, {});
    later();
    const finished = await store.completeRun(task.id, running.run!.sessionKey, 'Done.');
    expect(finished).toMatchObject({ status: 'review', reviewAt: Date.now() });

    expect((await createSampleTask({ title: 'Look at this', status: 'review' })).reviewAt).toBe(Date.now());
    const proposal = await store.createProposal({ type: 'create', payload: { title: 'And this', status: 'review' }, proposedBy: 'agent:kim' });
    expect((await store.approveProposal(proposal.id)).task!.reviewAt).toBe(Date.now());
  });

  it('gives a card in review from before this time was kept the time it was shown as ready at', async () => {
    const review = await inReview();
    const legacy = async (fields: Record<string, unknown>) => {
      const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const row = data.tasks.find((candidate: { id: string }) => candidate.id === review.id);
      delete row.reviewAt;
      Object.assign(row, fields);
      fs.writeFileSync(filePath, JSON.stringify(data));
      later();
      return store.updateTask(review.id, row.version, { labels: ['x'] });
    };
    const first = await legacy({ updatedAt: 1_000 });
    expect(first.reviewAt).toBe(1_000);
    later();
    expect((await store.updateTask(first.id, first.version, { labels: ['y'] })).reviewAt).toBe(1_000);
    expect((await legacy({ resultAt: 500, updatedAt: 1_000 })).reviewAt).toBe(500);
  });
});

describe('completedAt', () => {
  it('is stamped when a task enters done and cleared when it leaves', async () => {
    const task = await createSampleTask({ title: 'Finish', status: 'todo' });
    const done = await store.updateTask(task.id, task.version, { status: 'done' });
    expect(typeof done.completedAt).toBe('number');

    const reopened = await store.updateTask(done.id, done.version, { status: 'todo' });
    expect(reopened.completedAt).toBeUndefined();
  });

  it('is stamped on a task created straight into done, and only then', async () => {
    const done = await createSampleTask({ title: 'Logged work', status: 'done' });
    expect(typeof done.completedAt).toBe('number');
    const todo = await createSampleTask({ title: 'Still to do', status: 'todo' });
    expect(todo.completedAt).toBeUndefined();
  });

  it('is stamped on approve', async () => {
    const task = await createSampleTask({ title: 'Review me', status: 'review' });
    const approved = await store.approveTask(task.id);
    expect(approved.status).toBe('done');
    expect(typeof approved.completedAt).toBe('number');
  });

  it('is not moved by reordering a done column or by later edits', async () => {
    const a = await createSampleTask({ title: 'A', status: 'todo' });
    const b = await createSampleTask({ title: 'B', status: 'todo' });
    const aDone = await store.updateTask(a.id, a.version, { status: 'done' });
    const stamped = aDone.completedAt;
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 60 * 60 * 1000);
    try {
      const bDone = await store.updateTask(b.id, b.version, { status: 'done' });
      await store.reorderTask(bDone.id, bDone.version, 'done', 0);
      const edited = await store.updateTask(a.id, (await store.getTask(a.id)).version, { title: 'A, renamed' });
      expect(edited.completedAt).toBe(stamped);
      const after = await store.getTask(a.id);
      expect(after.completedAt).toBe(stamped);
      expect(after.updatedAt).toBeGreaterThan(stamped!);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is stamped when a card is dragged into done', async () => {
    const task = await createSampleTask({ title: 'Drag', status: 'todo' });
    const moved = await store.reorderTask(task.id, task.version, 'done', 0);
    expect(typeof moved.completedAt).toBe('number');
  });

  it('defensively sanitizes malformed proposal payloads and returns deleted task from deleteTask', async () => {
    const proposal = await store.createProposal({
      type: 'create',
      payload: {
        title: 'Sanitized task',
        description: 12345,
        priority: 'bogus',
        labels: 'not-an-array',
      },
      proposedBy: 'agent:test',
    });
    const { task } = await store.approveProposal(proposal.id);
    expect(task).toBeDefined();
    expect(task!.labels).toEqual([]);
    expect(task!.priority).toBe('normal');
    expect(task!.description).toBeUndefined();

    const updateProp = await store.createProposal({
      type: 'update',
      payload: {
        id: task!.id,
        labels: ['ok', 42, null, 'valid'],
        priority: 'invalid-prio',
      },
      proposedBy: 'agent:test',
    });
    const { task: updated } = await store.approveProposal(updateProp.id);
    expect(updated!.labels).toEqual(['ok', 'valid']);
    expect(updated!.priority).toBe('normal');

    const deleted = await store.deleteTask(task!.id, 'operator');
    expect(deleted.id).toBe(task!.id);
  });
});
