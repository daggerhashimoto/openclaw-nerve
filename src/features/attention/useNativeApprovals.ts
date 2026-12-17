import { useEffect, useRef, useState } from 'react';
import { useGateway } from '@/contexts/GatewayContext';
import { readOnlineStatus, subscribeToOnlineStatus } from '@/pwa/online';
import { parseNativeApproval, type ApprovalSource, type NativeApproval } from './nativeApproval';

const EMPTY: NativeApproval[] = [];

/** What one connection has told about a queue. A reload keeps it; another connection starts over. */
interface Known {
  epoch: number;
  rows: Map<string, NativeApproval>;
  /** Only a read that succeeds clears this: an event tells about one request, not about the list. */
  failed: boolean;
  /** A read has ended since the page was last able to read. Until then, no rows does not mean none. */
  settled: boolean;
}

function useQueue(source: ApprovalSource, active: boolean, signal: number) {
  const { rpc, subscribe, connectionState, connectionEpoch, methods, nativeAttention } = useGateway();
  const method = source === 'plugin' ? 'plugin.approval.list' : 'openclaw.approval.list';
  const enabled = active && connectionState === 'connected' && nativeAttention?.approvals && methods?.has(method);
  const [state, setState] = useState<Omit<Known, 'rows'> & { rows: NativeApproval[] }>();
  const known = useRef<Known | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!enabled) {
      known.current = null;
      setState(undefined);
      return;
    }
    let closed = false;
    // Events win over a list taken before they arrived, even a resolve for an
    // ID we haven't seen yet. A superseding read discards its predecessor.
    let changes = new Set<string>();
    const queue = known.current?.epoch === connectionEpoch ? known.current
      : { epoch: connectionEpoch, rows: new Map<string, NativeApproval>(), failed: false, settled: false };
    known.current = queue;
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
      setState({ ...queue, rows: [...rows.values()] });
    }
    async function read() {
      const changed = new Set<string>();
      changes = changed;
      if (!available()) {
        rows.clear();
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
      } catch {
        if (closed || changes !== changed) return;
        // A request that came in during the read is newer than its failure.
        for (const id of rows.keys()) if (!changed.has(id)) rows.delete(id);
        queue.failed = true;
        queue.settled = true;
        publish();
      }
    }
    const off = subscribe(msg => {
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
    const poll = setInterval(() => { if (available()) void read(); }, 30_000);
    if (rows.size) publish();
    void read();
    return () => {
      closed = true;
      clearTimeout(timer);
      clearInterval(poll);
      document.removeEventListener('visibilitychange', read);
      online();
      off();
    };
  }, [enabled, connectionEpoch, rpc, source, subscribe, signal, retry]);
  const current = enabled && state?.epoch === connectionEpoch ? state : undefined;
  return {
    rows: current?.rows ?? EMPTY, failed: current?.failed ?? false, ready: !enabled || current?.settled === true,
    reload: () => setRetry(n => n + 1),
  };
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
