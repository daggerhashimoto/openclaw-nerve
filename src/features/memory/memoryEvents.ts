/**
 * Tells the Memory page that an agent's notes changed. The page may show another agent than the one whose
 * chat is open, so it hears of all of them. The connection that brings the events is `useDashboardData`'s.
 */

import type { ServerEvent } from '@/hooks/useServerEvents';

/** The agent whose notes changed, or null when it may be any of them, and when the server noticed it. */
type Listener = (agentId: string | null, at: number | null) => void;

const listeners = new Set<Listener>();

/** Events may have been missed, or somebody asked to read again. */
export function readMemoryAgain(): void {
  for (const listener of listeners) listener(null, null);
}

export function handleMemoryEvent(event: ServerEvent): void {
  if (event.event !== 'memory.changed') return;
  const agentId = (event.data as { agentId?: unknown } | undefined)?.agentId;
  for (const listener of listeners) listener(typeof agentId === 'string' ? agentId : null, event.ts);
}

export function watchMemoryEvents(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
