import { createContext, useContext, useMemo, useSyncExternalStore } from 'react';
import { lastUsed } from '@/features/sessions/oldSubagents';
import { getSessionAgentId } from '@/features/sessions/sessionKeys';
import { getSessionKey, type Session } from '@/types';
import type { BarAgent } from './AgentKeys';
import { usePanel } from './panelContext';
import { useKept } from './useKept';

export const PanelSessions = createContext<readonly Session[]>([]);

// Like the panel width and pins, one preference for this browser, independent of the open chat.
const KEY = 'nerve-panel-agent-order';
const listeners = new Set<() => void>();
let manual: readonly string[] | undefined;

function readOrder(): readonly string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    if (Array.isArray(value) && value.every(id => typeof id === 'string' && id)) return [...new Set<string>(value)];
  } catch { /* Storage may be unavailable or malformed. */ }
  return [];
}

function snapshot() {
  return manual ??= readOrder();
}

function changed(event: StorageEvent) {
  if (event.key !== KEY && event.key !== null) return;
  manual = readOrder();
  listeners.forEach(notify => notify());
}

function subscribe(notify: () => void) {
  listeners.add(notify);
  window.addEventListener('storage', changed);
  return () => {
    listeners.delete(notify);
    if (!listeners.size) window.removeEventListener('storage', changed);
  };
}

function save(ids: readonly string[]) {
  manual = ids;
  try {
    if (ids.length) localStorage.setItem(KEY, JSON.stringify(ids));
    else localStorage.removeItem(KEY);
  } catch { /* Keep this window's preference even when storage is unavailable. */ }
  listeners.forEach(notify => notify());
}

export function recentAgents(agents: readonly BarAgent[], sessions: readonly Session[]) {
  const times = new Map<string, number>();
  for (const session of sessions) {
    const id = getSessionAgentId(getSessionKey(session));
    const time = lastUsed(session);
    if (id && time && time > (times.get(id) ?? 0)) times.set(id, time);
  }
  // Stable sort keeps the existing roster order for ties and undated agents.
  return [...agents].sort((a, b) => (times.get(b.id) ?? 0) - (times.get(a.id) ?? 0));
}

/** Reorder just this tab's agents. Keep missing agents in their slots for when they return. */
export function moveAgent(saved: readonly string[], shown: readonly BarAgent[], from: number, to: number) {
  const ids = shown.map(agent => agent.id);
  const visible = new Set(ids);
  const [moved] = ids.splice(from, 1);
  ids.splice(to, 0, moved);
  let next = 0;
  const order = saved.map(id => visible.has(id) ? ids[next++] : id);
  return order.concat(ids.slice(next));
}

export function useAgentOrder(agents: readonly BarAgent[], dragging: boolean) {
  const sessions = useContext(PanelSessions);
  const { lost } = usePanel();
  const recent = useKept(useMemo(() => recentAgents(agents, sessions), [agents, sessions]), lost.since !== null || dragging);
  const saved = useSyncExternalStore(subscribe, snapshot);
  const ordered = useMemo(() => {
    if (!saved.length) return recent;
    const rank = new Map(saved.map((id, index) => [id, index]));
    return [...recent].sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity));
  }, [recent, saved]);
  function move(id: string, target: string) {
    const from = ordered.findIndex(agent => agent.id === id);
    const to = ordered.findIndex(agent => agent.id === target);
    if (from !== -1 && to !== -1 && from !== to) save(moveAgent(saved, ordered, from, to));
  }
  return { ordered, move, manual: saved.length > 0, reset: () => save([]) };
}
