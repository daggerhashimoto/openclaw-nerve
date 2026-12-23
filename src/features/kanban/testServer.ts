/** A board in memory behind fetch(), with the versions, orders and refusals of the real routes. For tests. */
import { vi } from 'vitest';
import type { KanbanTask } from './types';
import { makeTask, running } from './testTasks';

interface Answer { status: number; body?: unknown }

const COLUMNS = [
  { key: 'backlog', title: 'Backlog', visible: true },
  { key: 'todo', title: 'To Do', visible: true },
  { key: 'in-progress', title: 'In Progress', visible: true },
  { key: 'review', title: 'Review', visible: true },
  { key: 'done', title: 'Done', visible: true },
];

export class TestServer {
  tasks: KanbanTask[];
  columns = COLUMNS;
  proposals: unknown[] = [];
  /** Every request that writes: "POST one/reorder" and its body. */
  sent: { what: string; body: Record<string, unknown> }[] = [];
  /** Answers instead of the board, once each, by "POST one/execute". */
  answers = new Map<string, Answer | Error>();
  /** While set, reading the board fails with this status. */
  broken: number | null = null;
  private made = 0;

  constructor(tasks: KanbanTask[] = []) {
    this.tasks = tasks;
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => this.take(String(url), init)));
  }

  what() {
    return this.sent.map((request) => request.what);
  }

  private async take(url: string, init: RequestInit = {}): Promise<Response> {
    const { pathname, searchParams } = new URL(url, 'http://nerve.test');
    const method = init.method ?? 'GET';
    const [id, action] = pathname.replace(/^\/api\/kanban\/tasks\/?/, '').split('/').map(decodeURIComponent);
    const asked = searchParams.get('version');
    const body = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : asked ? { version: Number(asked) } : {};
    const what = `${method} ${[id, action].filter(Boolean).join('/')}`.trim();
    const isTask = pathname.startsWith('/api/kanban/tasks');
    if (isTask && method !== 'GET') this.sent.push({ what, body });
    const set = this.answers.get(what);
    if (set) {
      this.answers.delete(what);
      if (set instanceof Error) throw set;
      return respond(set);
    }
    if (pathname.includes('/proposals')) return respond({ status: 200, body: { proposals: this.proposals } });
    if (!isTask) return respond({ status: 404, body: {} });
    if (method === 'GET' && !id) return this.broken ? respond({ status: this.broken, body: {} }) : respond({ status: 200, body: this.list(searchParams) });
    return respond(this.act(method, id, action, body));
  }

  private list(params: URLSearchParams) {
    const q = params.get('q')?.toLowerCase();
    const priorities = params.getAll('priority[]');
    const done = new Set(this.tasks.filter((task) => task.status === 'done').map((task) => task.id));
    const items = this.tasks
      .filter((task) => (!q || task.title.toLowerCase().includes(q)) && (priorities.length === 0 || priorities.includes(task.priority)))
      .map((task) => ({
        ...task, summary: true, descriptionPreview: task.description?.slice(0, 180), description: undefined, result: undefined, feedback: [],
        ...(task.prerequisiteIds?.length ? { unresolvedPrerequisiteCount: task.prerequisiteIds.filter((one) => !done.has(one)).length } : {}),
      }));
    return { items, total: items.length, limit: 200, offset: 0, hasMore: false, config: { columns: this.columns, defaults: { status: 'todo', priority: 'normal' }, proposalPolicy: 'confirm' } };
  }

  private act(method: string, id: string, action: string | undefined, body: Record<string, unknown>): Answer {
    if (method === 'POST' && !id) {
      this.made += 1;
      const task = makeTask({ ...body, id: `made-${this.made}`, creationId: `c-made-${this.made}`, columnOrder: 99 });
      this.tasks = [...this.tasks, task];
      return { status: 201, body: task };
    }
    const task = this.tasks.find((one) => one.id === id);
    if (!task) return { status: 404, body: { error: 'not_found' } };
    if (method === 'GET') return { status: 200, body: task };
    if (method === 'DELETE') {
      if (body.version !== undefined && body.version !== task.version) return { status: 409, body: { error: 'version_conflict', latest: task } };
      this.tasks = this.tasks.filter((one) => one !== task);
      return { status: 200, body: { ok: true } };
    }
    if (body.version !== undefined && body.version !== task.version) return { status: 409, body: { error: 'version_conflict', latest: task } };
    switch (action) {
      case 'reorder': return this.put(task, { status: String(body.targetStatus) }, Number(body.targetIndex));
      case 'execute':
        if (task.status !== 'todo' && task.status !== 'backlog') return { status: 409, body: { error: 'invalid_transition', details: 'Not waiting to run.' } };
        return this.put(task, { status: 'in-progress', run: { ...running, startedAt: Date.now() }, result: undefined, resultAt: undefined });
      case 'approve': return this.put(task, { status: 'done', completedAt: Date.now() });
      case 'reject': return this.put(task, {
        ...(body.start ? { status: 'in-progress', run: { ...running, startedAt: Date.now() } } : { status: 'todo', run: undefined }),
        result: undefined,
        feedback: [...task.feedback, { at: Date.now(), by: 'operator', note: String(body.note) }],
      });
      case 'retry-result': return this.put(task, { status: 'review', result: 'Read again.', run: { ...running, status: 'done' } });
      default: {
        const guards = ['version', 'creationId', 'prerequisiteCreations'];
        const clean = Object.fromEntries(Object.entries(body).filter(([key]) => !guards.includes(key)).map(([key, value]) => [key, value ?? undefined]));
        return this.put(task, clean as Partial<KanbanTask>, task.columnOrder);
      }
    }
  }

  private put(task: KanbanTask, change: Partial<KanbanTask>, index?: number): Answer {
    const next: KanbanTask = { ...task, ...change, version: task.version + 1 };
    if (task.run?.status === 'running' && next.run === task.run && task.status !== next.status) next.run = { ...task.run, status: 'aborted' };
    const lane = this.tasks.filter((one) => one.status === next.status && one !== task).sort((a, b) => a.columnOrder - b.columnOrder);
    lane.splice(index ?? lane.length, 0, next);
    const order = new Map(lane.map((one, at) => [one.id, at]));
    this.tasks = this.tasks.map((one) => (one === task ? next : one)).map((one) => (order.has(one.id) ? { ...one, columnOrder: order.get(one.id)! } : one));
    return { status: 200, body: this.tasks.find((one) => one.id === task.id) };
  }
}

function respond({ status, body }: Answer): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), { status });
}
