import { useCallback, useEffect, useRef, useState } from 'react';
import { useGateway } from '@/contexts/GatewayContext';
import { readOnlineStatus, subscribeToOnlineStatus } from '@/pwa/online';
import type { GatewayEvent } from '@/types';
import { parseNativeApproval, type ApprovalSource, type NativeApproval } from './nativeApproval';

const EMPTY: NativeApproval[] = [];
const POLL_MS = 30_000;

type Gateway = ReturnType<typeof useGateway>;

interface Shown {
  rows: NativeApproval[];
  /** Only a read that succeeds clears this: an event tells about one request, not about the list. */
  failed: boolean;
  /** A read has ended since the page was last able to read. Until then, no rows does not mean none. */
  settled: boolean;
}

/** One queue of one connection. However many views show it, one of them reads and listens for all. */
interface Queue extends Omit<Shown, 'rows'> {
  rows: Map<string, NativeApproval>;
  views: Set<(shown: Shown) => void>;
  read: () => void;
  stop?: () => void;
}

/**
 * Kept per connection, by the grants its hello answered with: a reload keeps what is known, and the
 * Desk, the chat and the background reader share it. Another connection starts over.
 */
const connections = new WeakMap<object, Partial<Record<ApprovalSource, Queue>>>();

function queueFor(connection: object, source: ApprovalSource): Queue {
  let queues = connections.get(connection);
  if (!queues) connections.set(connection, queues = {});
  return queues[source] ??= { rows: new Map(), failed: false, settled: false, views: new Set(), read: () => {} };
}

function refused(error: unknown): boolean {
  return ['FORBIDDEN', 'UNAUTHORIZED', 'MISSING_SCOPE'].includes((error as { code?: string } | null)?.code ?? '');
}

/** Reads the queue now, every 30 seconds and whenever the page comes back, and follows its events. */
function follow(queue: Queue, source: ApprovalSource, { rpc, subscribe }: Pick<Gateway, 'rpc' | 'subscribe'>): () => void {
  let closed = false;
  // Events win over a list taken before they arrived, even a resolve for an
  // ID we haven't seen yet. A superseding read discards its predecessor.
  let changes = new Set<string>();
  const { rows } = queue;
  let timer: ReturnType<typeof setTimeout>;
  const available = () => document.visibilityState !== 'hidden' && readOnlineStatus();
  function publish() {
    clearTimeout(timer);
    let next = Infinity;
    for (const row of rows.values()) {
      if (row.expires <= Date.now()) rows.delete(row.id);
      else next = Math.min(next, row.expires);
    }
    if (next < Infinity) timer = setTimeout(publish, Math.min(next - Date.now(), 2_147_000_000));
    const shown = { rows: [...rows.values()], failed: queue.failed, settled: queue.settled };
    for (const view of [...queue.views]) view(shown);
  }
  async function read() {
    const changed = new Set<string>();
    changes = changed;
    if (!available()) {
      queue.settled = false;
      publish();
      return;
    }
    try {
      const list = source === 'plugin'
        ? await rpc('plugin.approval.list', {})
        : await rpc('openclaw.approval.list', {});
      if (closed || changes !== changed) return;
      if (!Array.isArray(list)) throw new Error('Invalid approval list');
      for (const id of rows.keys()) if (!changed.has(id)) rows.delete(id);
      for (const raw of list) {
        const row = parseNativeApproval(source, raw, Date.now());
        if (row && !changed.has(row.id)) rows.set(row.id, row);
      }
      queue.failed = false;
      queue.settled = true;
      publish();
    } catch (error) {
      if (closed || changes !== changed) return;
      // A read that failed says nothing about the requests already known, and every decision reads its
      // evidence again. A refusal does: they are not this viewer's to see any more.
      if (refused(error)) rows.clear();
      queue.failed = true;
      queue.settled = true;
      publish();
    }
  }
  const off = subscribe((msg: GatewayEvent) => {
    if (!available()) return;
    if (msg.event === (source === 'plugin' ? 'plugin.approval.requested' : 'openclaw.approval.requested')) {
      const row = parseNativeApproval(source, msg.payload, Date.now());
      if (!row) return;
      changes.add(row.id);
      rows.set(row.id, row);
    } else if (msg.event === (source === 'plugin' ? 'plugin.approval.resolved' : 'openclaw.approval.resolved')) {
      const id = (msg.payload as { id?: unknown })?.id;
      if (typeof id !== 'string') return;
      changes.add(id);
      rows.delete(id);
    } else return;
    publish();
  });
  const online = subscribeToOnlineStatus(read);
  document.addEventListener('visibilitychange', read);
  const poll = setInterval(() => { if (available()) void read(); }, POLL_MS);
  queue.read = () => { void read(); };
  if (queue.settled || rows.size) publish();
  void read();
  return () => {
    closed = true;
    clearTimeout(timer);
    clearInterval(poll);
    document.removeEventListener('visibilitychange', read);
    online();
    off();
    queue.read = () => {};
  };
}

function useQueue(source: ApprovalSource, active: boolean, signal: number) {
  const { rpc, subscribe, connectionState, connectionEpoch, methods, nativeAttention } = useGateway();
  const method = source === 'plugin' ? 'plugin.approval.list' : 'openclaw.approval.list';
  const connection = active && connectionState === 'connected' && nativeAttention?.approvals && methods?.has(method) ? nativeAttention : null;
  const [state, setState] = useState<Shown & { connection: object }>();
  useEffect(() => {
    if (!connection) return;
    const queue = queueFor(connection, source);
    const view = (shown: Shown) => setState({ ...shown, connection });
    queue.views.add(view);
    if (queue.stop) view({ rows: [...queue.rows.values()], failed: queue.failed, settled: queue.settled });
    else queue.stop = follow(queue, source, { rpc, subscribe });
    return () => {
      queue.views.delete(view);
      if (queue.views.size > 0) return;
      queue.stop?.();
      queue.stop = undefined;
    };
  }, [connection, connectionEpoch, rpc, source, subscribe]);

  const reload = useCallback(() => { if (connection) queueFor(connection, source).read(); }, [connection, source]);
  const lastSignal = useRef(signal);
  useEffect(() => {
    if (signal === lastSignal.current) return;
    lastSignal.current = signal;
    reload();
  }, [signal, reload]);

  const current = connection && state?.connection === connection ? state : undefined;
  return { rows: current?.rows ?? EMPTY, failed: current?.failed ?? false, ready: !connection || current?.settled === true, reload };
}

export function useNativeApprovals(active: boolean, signal = 0) {
  const plugins = useQueue('plugin', active, signal);
  const system = useQueue('openclaw', active, signal);
  return {
    plugins, system, count: plugins.rows.length + system.rows.length,
    failed: plugins.failed || system.failed,
    /** Both queues were read, or this connection has none. */
    ready: plugins.ready && system.ready,
  };
}
