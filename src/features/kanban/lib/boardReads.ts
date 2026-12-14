import type { KanbanTask } from '../types';
import type { BoardConfig } from '../hooks/useKanban';
import type { KanbanProposal } from '../hooks/useProposals';

export const DESK_TASKS = '/api/kanban/tasks?limit=200';
export const BOARD_TASKS = DESK_TASKS + '&view=board';
export const PENDING_PROPOSALS = '/api/kanban/proposals?status=pending';
export const BOARD_TIMEOUT_MS = 20_000;

interface Snapshot<T> {
  rows: T[];
  tag?: string;
}

interface Flight<T> {
  controller: AbortController;
  consumers: Set<AbortSignal>;
  promise: Promise<Snapshot<T>>;
}

interface Entry<T> {
  listeners: Map<(rows: T[]) => void, boolean>;
  snapshot?: Snapshot<T>;
  checkedAt?: number;
  flight?: Flight<T>;
}

const tags = new WeakMap<object, string>();
const configs = new WeakMap<KanbanTask[], BoardConfig>();

export function boardConfigFor(rows: KanbanTask[]) {
  return configs.get(rows) ?? null;
}

/** Fallback for older servers without validators. Conditional reads return the same array. */
export function boardTag(rows: unknown): string | undefined {
  return Array.isArray(rows) ? tags.get(rows) : undefined;
}

/** A URL includes the representation and every filter. The last reader leaving drops its cache.
 * No data is returned on a new request until the server confirms this exact query is unchanged. */
export class BoardReads<T> {
  private entries = new Map<string, Entry<T>>();
  private load: (url: string, signal: AbortSignal, known?: Snapshot<T>) => Promise<Snapshot<T>>;

  constructor(load: BoardReads<T>['load']) {
    this.load = load;
  }

  private loaded?: readonly T[];
  private watchers = new Set<() => void>();

  watchLoaded = (notify: () => void) => {
    this.watchers.add(notify);
    return () => { this.watchers.delete(notify); };
  };

  private changed() {
    this.loaded = undefined;
    this.watchers.forEach(notify => notify());
  }

  /** Only for navigation among items already visible to this signed-in app.
   * Never starts a read or keeps a reader alive. */
  loadedRows(): readonly T[] {
    if (this.loaded) return this.loaded;
    const rows: T[] = [];
    for (const entry of this.entries.values()) {
      if (entry.snapshot) rows.push(...entry.snapshot.rows);
    }
    this.loaded = rows;
    return rows;
  }

  observe(url: string, listener: (rows: T[]) => void, { notifyOnUnchanged = false } = {}) {
    const entry: Entry<T> = this.entries.get(url) ?? { listeners: new Map() };
    this.entries.set(url, entry);
    entry.listeners.set(listener, notifyOnUnchanged);
    return () => {
      entry.listeners.delete(listener);
      if (!entry.listeners.size) {
        this.entries.delete(url);
        this.changed();
      }
    };
  }

  /** A pre-mutation response cannot publish over the new board, even when fetch ignores abort. */
  invalidate() {
    for (const entry of this.entries.values()) {
      entry.flight?.controller.abort();
      entry.flight = undefined;
      entry.snapshot = undefined;
      entry.checkedAt = undefined;
    }
    this.changed();
  }

  // Only skip automatic ticks with another listener for this exact query.
  // A click or a reconnect always checks again.
  recentlyChecked(url: string, withinMs = 1_500) {
    const entry = this.entries.get(url);
    return !!entry?.snapshot && entry.listeners.size > 1 && entry.checkedAt !== undefined
      && performance.now() - entry.checkedAt < withinMs;
  }

  async read(url: string, signal: AbortSignal): Promise<T[]> {
    signal.throwIfAborted();
    const entry = this.entries.get(url);
    if (!entry) throw new DOMException('No active reader', 'AbortError');
    if (!entry.flight || entry.flight.controller.signal.aborted) {
      const controller = new AbortController();
      entry.checkedAt = undefined;
      const promise = this.load(url, controller.signal, entry.snapshot).then(snapshot => {
        controller.signal.throwIfAborted();
        entry.checkedAt = performance.now();
        const changed = snapshot !== entry.snapshot;
        if (changed) {
          entry.snapshot = snapshot;
          if (snapshot.tag) tags.set(snapshot.rows, snapshot.tag);
          this.changed();
        }
        // A 304 also confirms availability for a subscriber whose own read failed.
        for (const [listener, notifyOnUnchanged] of entry.listeners) {
          if (changed || notifyOnUnchanged) listener(snapshot.rows);
        }
        return snapshot;
      }).finally(() => {
        if (entry.flight?.controller === controller) entry.flight = undefined;
      });
      entry.flight = { controller, promise, consumers: new Set() };
    }
    const flight = entry.flight;
    flight.consumers.add(signal);
    const leave = () => {
      flight.consumers.delete(signal);
      if (!flight.consumers.size) flight.controller.abort();
    };
    signal.addEventListener('abort', leave, { once: true });
    try {
      const snapshot = await flight.promise;
      signal.throwIfAborted();
      return snapshot.rows;
    } finally {
      signal.removeEventListener('abort', leave);
      flight.consumers.delete(signal);
    }
  }
}

function options(signal: AbortSignal, tag?: string): RequestInit {
  return { signal, cache: 'no-store', headers: tag ? { 'If-None-Match': tag } : {} };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isTask(value: unknown): value is KanbanTask {
  return isRecord(value) && typeof value.id === 'string' && value.id.length > 0
    && typeof value.title === 'string' && typeof value.status === 'string';
}

function isProposal(value: unknown): value is KanbanProposal {
  return isRecord(value) && typeof value.id === 'string' && value.id.length > 0
    && typeof value.status === 'string' && isRecord(value.payload);
}

export const taskReads = new BoardReads<KanbanTask>(async (url, signal, known) => {
  // A write between pages can displace a row in either direction. Restart once on revision
  // drift, otherwise keep the last complete snapshot and let the next poll try again.
  for (let attempt = 0; attempt < 2; attempt++) {
    const byId = new Map<string, KanbanTask>();
    let offset = 0;
    let tag: string | undefined;
    let config: BoardConfig | undefined;
    let revision: string | null = null;
    for (;;) {
      signal.throwIfAborted();
      const res = await fetch(offset ? `${url}&offset=${offset}` : url, options(signal, offset ? undefined : known?.tag));
      if (offset === 0 && res.status === 304 && known?.tag) return known;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const current = res.headers?.get('X-Kanban-Revision') ?? null;
      if (offset === 0) {
        revision = current;
        tag = res.headers?.get('ETag') ?? undefined;
      } else if (current !== revision) break;
      const data = await res.json() as { items?: unknown; hasMore?: boolean; total?: number; offset?: number; config?: BoardConfig } | null;
      if (!Array.isArray(data?.items) || !data.items.every(isTask)) throw new Error('Unexpected response');
      if (offset === 0 && Array.isArray(data.config?.columns)) config = data.config;
      if (data.offset !== undefined && data.offset !== offset) break;
      const count = byId.size;
      for (const task of data.items) byId.set(task.id, task);
      if (!data.hasMore) {
        if (revision && data.total !== undefined && data.total !== byId.size) break;
        const rows = [...byId.values()];
        if (config) configs.set(rows, config);
        return { rows, tag };
      }
      if (byId.size === count) throw new Error('Incomplete task list');
      offset += data.items.length;
    }
  }
  throw new Error('The board changed during loading. Try again.');
});

export const proposalReads = new BoardReads<KanbanProposal>(async (url, signal, known) => {
  const res = await fetch(url, options(signal, known?.tag));
  if (res.status === 304 && known?.tag) return known;
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json() as { proposals?: unknown } | null;
  if (!Array.isArray(data?.proposals) || !data.proposals.every(isProposal)) throw new Error('Unexpected response');
  return { rows: data.proposals, tag: res.headers?.get('ETag') ?? undefined };
});
