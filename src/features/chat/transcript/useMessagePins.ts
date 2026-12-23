import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ChatMsg } from '../types';
import { canPin, messageKey } from './rows';
import type { Turn } from './turns';

const PREFIX = 'nerve:message-pins:';
const NONE: ReadonlySet<string> = new Set();

function readPins(room: string): ReadonlySet<string> {
  try {
    const list: unknown = JSON.parse(localStorage.getItem(PREFIX + room) || '[]');
    const keys = Array.isArray(list) ? list.filter((key) => typeof key === 'string') : [];
    return keys.length > 0 ? new Set<string>(keys) : NONE;
  } catch {
    return NONE;
  }
}

/** Changes what is stored now, not what this window last knew of it: another window may have pinned something. */
function changePins(room: string, known: ReadonlySet<string>, change: (keys: Set<string>) => void): ReadonlySet<string> {
  let keys: Set<string>;
  try {
    keys = new Set(readPins(room));
    change(keys);
    if (keys.size > 0) localStorage.setItem(PREFIX + room, JSON.stringify([...keys]));
    else localStorage.removeItem(PREFIX + room);
  } catch {
    // Storage can be disabled. The pins then last as long as the chat is open
    keys = new Set(known);
    change(keys);
  }
  return keys;
}

const sameKeys = (a: ReadonlySet<string>, b: ReadonlySet<string>) => a.size === b.size && [...a].every((key) => b.has(key));

/** The rows whose pin was set before history gave them a key of their own: old key and new one. */
function recordedSince(rows: readonly ChatMsg[], pins: ReadonlySet<string>): [string, string][] {
  if (pins.size === 0) return [];
  return rows.flatMap((row): [string, string][] => {
    if (!row.terminalRunId || row.terminalPart !== undefined) return [];
    const previous = row.reconciledRunId ? 'assistant/' + row.reconciledRunId : row.reconciledFinal?.pinKey;
    const recorded = messageKey(row);
    return previous && previous !== recorded && pins.has(previous) ? [[previous, recorded]] : [];
  });
}

/** The pinned messages of a chat, kept in this browser and shared by every window of it. */
export function useMessagePins(room: string | undefined, rows: readonly ChatMsg[]) {
  const [held, setHeld] = useState<{ room: string; keys: ReadonlySet<string> }>();
  const stored = useMemo(() => (!room ? NONE : held?.room === room ? held.keys : readPins(room)), [held, room]);
  useEffect(() => {
    if (!room) return;
    const hear = ({ key }: StorageEvent) => {
      // Null when all of it was cleared
      if (key === null || key === PREFIX + room) setHeld({ room, keys: readPins(room) });
    };
    window.addEventListener('storage', hear);
    return () => window.removeEventListener('storage', hear);
  }, [room]);

  // A reply that was pinned as it came in keeps its pin under the key history has for it
  const moved = useMemo(() => recordedSince(rows, stored), [rows, stored]);
  const keys = useMemo(() => {
    if (moved.length === 0) return stored;
    const next = new Set(stored);
    for (const [previous, recorded] of moved) if (next.delete(previous)) next.add(recorded);
    return sameKeys(next, stored) ? stored : next;
  }, [moved, stored]);
  // Kept, so that it lasts when the page that says both keys leaves the window
  useEffect(() => {
    if (!room || moved.length === 0) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the storage is written once, and the state says what stands there
    setHeld({ room, keys: changePins(room, stored, (all) => { for (const [previous, recorded] of moved) if (all.delete(previous)) all.add(recorded); }) });
  }, [room, moved, stored]);

  /** A turn is pinned by its prompt, or by its answer when nobody asked; unpinning lets go of every row of it. */
  const toggle = useCallback((turn: Turn) => {
    if (!room) return;
    const own = turn.rows.filter(canPin).map(messageKey);
    if (own.length === 0) return;
    // What this window shows decides what the press does
    const pinned = own.some((key) => keys.has(key));
    setHeld({ room, keys: changePins(room, keys, (all) => {
      if (pinned) own.forEach((key) => all.delete(key));
      else all.add(own[0]);
    }) });
  }, [room, keys]);
  return { keys, toggle };
}

/** Whether a row of the turn is pinned: pins from before turns existed can be on a reply. */
export function isPinned(turn: Turn, pins: ReadonlySet<string>): boolean {
  return pins.size > 0 && turn.rows.some((row) => canPin(row) && pins.has(messageKey(row)));
}
