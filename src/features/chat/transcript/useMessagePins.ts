import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ChatMsg } from '../types';
import { canPin, messageKey } from './rows';
import type { Turn } from './turns';

function pinStorageKey(room: string) {
  return 'nerve:message-pins:' + room;
}

export function useMessagePins(room: string | undefined, rows: readonly ChatMsg[]) {
  const [changed, setChanged] = useState<{ room: string; keys: Set<string> }>();
  const stored = useMemo(() => {
    if (!room) return new Set<string>();
    if (changed?.room === room) return changed.keys;
    try {
      const list: unknown = JSON.parse(localStorage.getItem(pinStorageKey(room)) || '[]');
      return new Set<string>(Array.isArray(list) ? list.filter(key => typeof key === 'string') : []);
    } catch { return new Set<string>(); }
  }, [changed, room]);
  useEffect(() => {
    if (!changed) return;
    const key = pinStorageKey(changed.room);
    try {
      if (changed.keys.size) localStorage.setItem(key, JSON.stringify([...changed.keys]));
      else localStorage.removeItem(key);
    } catch {
      /* Storage can be disabled. Keep pins for the open chat. */
    }
  }, [changed]);
  const keys = useMemo(() => {
    if (!stored.size) return stored;
    let next = stored;
    for (const row of rows) {
      if (!row.terminalRunId || row.terminalPart !== undefined) continue;
      const previous = row.reconciledRunId ? 'assistant/' + row.reconciledRunId : row.reconciledFinal?.pinKey;
      if (!previous || !next.has(previous)) continue;
      const recorded = messageKey(row);
      if (previous === recorded) continue;
      if (next === stored) next = new Set(stored);
      next.delete(previous);
      next.add(recorded);
    }
    if (next !== stored && next.size === stored.size && [...next].every(key => stored.has(key))) return stored;
    return next;
  }, [rows, stored]);
  // Retain the recorded keys after the page containing the alias leaves the window.
  if (room && keys !== stored) setChanged({ room, keys });
  /** A turn is pinned by its prompt, or by its answer when nobody asked; unpinning lets go of every row of it. */
  const toggle = useCallback((turn: Turn) => {
    if (!room) return;
    const own = turn.rows.filter(canPin).map(messageKey);
    const next = new Set(keys);
    if (own.some((key) => next.has(key))) own.forEach((key) => next.delete(key));
    else if (own.length > 0) next.add(own[0]);
    setChanged({ room, keys: next });
  }, [room, keys]);
  return { keys, toggle };
}

/** Whether a row of the turn is pinned: pins from before turns existed can be on a reply. */
export function isPinned(turn: Turn, pins: ReadonlySet<string>): boolean {
  return pins.size > 0 && turn.rows.some((row) => canPin(row) && pins.has(messageKey(row)));
}
