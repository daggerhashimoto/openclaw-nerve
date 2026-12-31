/**
 * The requests behind a task, one function each, without a word about the board around them. What
 * they are combined to is in moves.ts.
 */
import type { KanbanTask, TaskFeedback, TaskPriority, TaskStatus } from '../types';

/** The neighbour a card is put beside, so cards that a filter hides keep their place. */
export interface Anchor {
  id: string;
  side: 'before' | 'after';
}

export interface CreateTaskPayload {
  title: string;
  description?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  labels?: string[];
  assignee?: string;
}

export interface UpdateTaskPayload {
  creationId?: string | null;
  prerequisiteCreations?: { id: string; creationId: string | null }[];
  prerequisiteIds?: string[];
  title?: string;
  description?: string | null;
  status?: TaskStatus;
  priority?: TaskPriority;
  labels?: string[];
  assignee?: string | null;
  feedback?: TaskFeedback[];
  dueAt?: number | null;
  model?: string | null;
  result?: string | null;
  resultAt?: number | null;
  version: number;
}

/** A task that was sent back, and why its agent did not start on the note. */
export type SentBackTask = KanbanTask & { startError?: { error: string; details?: string } };

/** What the server said when it refused, with the task as it stands there when it told. */
export class TaskRequestError extends Error {
  /** The HTTP status, or 0 when no answer came. */
  readonly status: number;
  /** The server's own word for it: version_conflict, anchor_changed, invalid_execution_target. */
  readonly code: string;
  /** Its reason in a sentence. */
  readonly details?: string;
  readonly latest?: KanbanTask;

  constructor(status: number, body: { error?: string; details?: string; latest?: KanbanTask } = {}) {
    super(body.details || body.error || `HTTP ${status}`);
    this.name = 'TaskRequestError';
    this.status = status;
    this.code = body.error ?? '';
    this.details = body.details;
    this.latest = body.latest;
  }
}

function pathOf(id: string, action = ''): string {
  return `/api/kanban/tasks/${encodeURIComponent(id)}${action}`;
}

async function answerOf<T>(res: Response): Promise<T> {
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    throw new TaskRequestError(res.status, body && typeof body === 'object' ? body : {});
  }
  if (!body) throw new Error('Unexpected response');
  return body as T;
}

function send<T>(url: string, method: string, body: unknown): Promise<T> {
  return fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).then((res) => answerOf<T>(res));
}

export const taskRequests = {
  read(id: string, signal?: AbortSignal): Promise<KanbanTask> {
    return fetch(pathOf(id), { signal, cache: 'no-store' }).then((res) => answerOf<KanbanTask>(res));
  },

  create(payload: CreateTaskPayload): Promise<KanbanTask> {
    return send('/api/kanban/tasks', 'POST', payload);
  },

  update(id: string, payload: UpdateTaskPayload): Promise<KanbanTask> {
    return send(pathOf(id), 'PATCH', payload);
  },

  reorder(id: string, to: { version: number; targetStatus: TaskStatus; targetIndex: number; anchor?: Anchor }): Promise<KanbanTask> {
    return send(pathOf(id, '/reorder'), 'POST', to);
  },

  execute(id: string, seen: { version: number; creationId: string | null }): Promise<KanbanTask> {
    return send(pathOf(id, '/execute'), 'POST', seen);
  },

  /** Reads what the old run answered. It never starts a new one. */
  retryResult(id: string, seen: { version: number; sessionKey: string }): Promise<KanbanTask> {
    return send(pathOf(id, '/retry-result'), 'POST', seen);
  },

  approve(id: string, seen: { version: number }): Promise<KanbanTask> {
    return send(pathOf(id, '/approve'), 'POST', seen);
  },

  /** Back to To do with a note. With `start` the server starts its agent in the same request. */
  reject(id: string, seen: { version: number; note: string; start?: boolean }): Promise<SentBackTask> {
    return send(pathOf(id, '/reject'), 'POST', seen);
  },

  /**
   * Sent when the time for Undo is over, which can be the moment the page closes. A task that somebody
   * changed after `version` stays.
   */
  async remove(id: string, version: number): Promise<void> {
    const res = await fetch(`${pathOf(id)}?version=${version}`, { method: 'DELETE', keepalive: true });
    if (!res.ok) await answerOf(res);
  },
};

export type TaskRequests = typeof taskRequests;
