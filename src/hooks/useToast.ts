import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { UNDO_MS } from '@/lib/motion';

export interface ToastMessage {
  /** What happened, as a sentence: "Moved to Backlog." */
  text: ReactNode;
  /** The way back. Without it there is no Undo. Focus stays where the page puts it. */
  undo?: () => void;
  undoLabel?: string;
  /** Runs once when the toast goes without Undo: the time to send what was held back. */
  onGone?: () => void;
  /** How long it stands. 6 seconds unless there is a reason. */
  duration?: number;
}

export interface ShownToast extends ToastMessage {
  id: number;
}

export interface ToastControl {
  toast: ShownToast | null;
  /** Shows a message. One at a time: the one that stands goes first, and its onGone runs. */
  show: (message: ToastMessage) => void;
  /** Takes the toast away as if its time were over. */
  dismiss: () => void;
  undo: () => void;
  /** The toast waits while the pointer or the focus is on it. */
  hold: (reason: 'pointer' | 'focus', on: boolean) => void;
}

/**
 * One toast for one place, such as a panel. Give the result to <Toast control={...} /> inside the
 * positioned element it belongs to. What waits in onGone also runs when that place goes away.
 */
export function useToast(): ToastControl {
  const [toast, setToast] = useState<ShownToast | null>(null);
  const current = useRef<ShownToast | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const left = useRef(0);
  const startedAt = useRef(0);
  const holds = useRef(new Set<string>());
  const nextId = useRef(1);

  const end = useCallback((how: 'gone' | 'undone') => {
    clearTimeout(timer.current);
    const ended = current.current;
    if (!ended) return;
    current.current = null;
    holds.current.clear();
    setToast(null);
    if (how === 'undone') ended.undo?.();
    else ended.onGone?.();
  }, []);

  const run = useCallback(() => {
    clearTimeout(timer.current);
    startedAt.current = Date.now();
    timer.current = setTimeout(() => end('gone'), left.current);
  }, [end]);

  const show = useCallback((message: ToastMessage) => {
    end('gone');
    const shown = { ...message, id: nextId.current };
    nextId.current += 1;
    current.current = shown;
    left.current = message.duration ?? UNDO_MS;
    setToast(shown);
    run();
  }, [end, run]);

  const hold = useCallback((reason: 'pointer' | 'focus', on: boolean) => {
    if (!current.current) return;
    const held = holds.current.size > 0;
    if (on) holds.current.add(reason);
    else holds.current.delete(reason);
    const holding = holds.current.size > 0;
    if (holding === held) return;
    if (holding) {
      clearTimeout(timer.current);
      left.current = Math.max(0, left.current - (Date.now() - startedAt.current));
    } else {
      run();
    }
  }, [run]);

  const dismiss = useCallback(() => end('gone'), [end]);
  const undo = useCallback(() => end('undone'), [end]);

  useEffect(() => () => end('gone'), [end]);

  return useMemo(() => ({ toast, show, dismiss, undo, hold }), [toast, show, dismiss, undo, hold]);
}
