/**
 * useMemories: the notes of one agent for the Memory page, read while the page is in view and written one
 * change at a time.
 *
 * It reads when the page opens, when the agent's notes change on disk, when the event stream or the gateway
 * is back, and once a minute, since a workspace on another machine sends no events. While the page is out of
 * view it asks for nothing. What was read, and which of two answers counts, is `agentNotes.ts`.
 */

import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import { usePageInUse } from '@/hooks/usePageInUse';
import { useGatewayRouteEpoch } from '@/lib/gatewayMethods';
import { addMemory, loadNotes, notesOf, saveNotes, watchNotes, type HeldNotes } from './agentNotes';
import { watchMemoryEvents } from './memoryEvents';
import type { MemoryPlace } from './newMemory';
import type { NotesFileName, NotesWrite } from './notesApi';
import type { NotesPlan } from './notesEdit';

/** Only a safety net: events say what changed on this host. */
const POLL_MS = 60_000;
/** An agent that writes all the time is followed at this pace, so its notes stay within the server's limit of requests. */
const FOLLOW_MS = 2000;

export interface Memories extends HeldNotes {
  read: (from?: string) => Promise<void>;
  save: (file: NotesFileName, planOn: (text: string) => NotesPlan, onWritten?: (write: NotesWrite) => void) => Promise<NotesWrite>;
  add: (place: MemoryPlace, text: string) => Promise<NotesWrite>;
}

/** `from` is the oldest day the page shows at first. */
export function useMemories(agentId: string, { active, from }: { active: boolean; from: string }): Memories {
  const held = useSyncExternalStore(watchNotes, () => notesOf(agentId));
  const connection = useGatewayRouteEpoch();
  const reads = usePageInUse() && active && agentId !== '';

  useEffect(() => {
    if (!reads) return;
    const read = (at?: number | null) => { void loadNotes(agentId, from, at); };
    read();
    const timer = setInterval(read, POLL_MS, null);
    let next = 0;
    let waiting: ReturnType<typeof setTimeout>;
    const unwatch = watchMemoryEvents((changed, at) => {
      if (changed !== null && changed !== agentId) return;
      clearTimeout(waiting);
      waiting = setTimeout(() => {
        next = Date.now() + FOLLOW_MS;
        read(at);
      }, Math.max(0, next - Date.now()));
    });
    return () => {
      clearInterval(timer);
      clearTimeout(waiting);
      unwatch();
    };
  }, [agentId, connection, from, reads]);

  const read = useCallback((earlier?: string) => loadNotes(agentId, earlier ?? null), [agentId]);
  const save = useCallback<Memories['save']>((file, planOn, onWritten) => saveNotes(agentId, file, planOn, onWritten), [agentId]);
  const add = useCallback<Memories['add']>((place, text) => addMemory(agentId, place, text), [agentId]);
  return useMemo(() => ({ ...held, read, save, add }), [held, read, save, add]);
}
