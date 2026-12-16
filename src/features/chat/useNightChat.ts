import { useCallback, useMemo, useState, useEffect, type RefObject } from 'react';
import type { ReplyMarker } from '@/features/sessions/replyMarkers';
import type { ChatMsg } from './types';
import { messageKey } from './nightTurns';

/** A click can precede both the history read and the lazy markdown renderer. */
export function useVisibleReply(root: RefObject<HTMLDivElement | null>, room: string | undefined,
  marker: ReplyMarker | undefined, row: ChatMsg | undefined, enabled: boolean, onRead?: (key: string, expected: ReplyMarker) => void) {
  useEffect(() => {
    const el = root.current;
    if (!room || !marker || !row || !enabled || !el || !onRead) return;
    const target = el.querySelector<HTMLElement>('[data-new-reply] .msg-content');
    if (!target || typeof IntersectionObserver === 'undefined') return;
    let active = true;
    let modal: MutationObserver | undefined;
    const check = () => {
      if (!active || document.visibilityState !== 'visible' || !target.isConnected || target.querySelector('[data-loading-reply]')) return;
      if (document.querySelector(':is([role="dialog"], [role="alertdialog"])[aria-modal="true"], [role="dialog"][data-slot="dialog-content"], dialog[open]')) {
        // A modal can close without moving focus or changing the reply's bounds.
        if (!modal) {
          modal = new MutationObserver(check);
          modal.observe(document.body, { childList: true, subtree: true, attributeFilter: ['open', 'aria-modal'] });
        }
        return;
      }
      modal?.disconnect();
      modal = undefined;
      const bounds = target.getBoundingClientRect();
      const pane = el.getBoundingClientRect();
      if (bounds.width && bounds.height && Math.min(bounds.bottom, pane.bottom, window.innerHeight) > Math.max(bounds.top, pane.top, 0)) onRead(room, marker);
    };
    const observer = new IntersectionObserver(check, { root: el });
    observer.observe(target);
    const loaded = new MutationObserver(check);
    loaded.observe(target, { childList: true, subtree: true });
    document.addEventListener('visibilitychange', check);
    document.addEventListener('focusin', check);
    return () => {
      active = false;
      modal?.disconnect();
      loaded.disconnect();
      observer.disconnect();
      document.removeEventListener('visibilitychange', check);
      document.removeEventListener('focusin', check);
    };
  }, [root, room, marker, row, enabled, onRead]);
}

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
  const toggle = useCallback((msg: ChatMsg) => {
    if (!room) return;
    const key = messageKey(msg);
    const next = new Set(keys);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setChanged({ room, keys: next });
  }, [room, keys]);
  return { keys, toggle };
}
