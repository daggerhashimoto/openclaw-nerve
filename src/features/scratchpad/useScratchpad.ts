import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { Command } from '@/features/command-palette/types';
import { notesStore } from './notesStore';
import { useMediaQuery } from '@/hooks/useMediaQuery';

export interface Scratchpad {
  /** A phone sized screen, where the top bar takes two rows and the pad the whole screen. */
  phone: boolean;
  captureOpen: boolean;
  callHasPriority: boolean;
  /** The first attempt to leave cancels dictation instead. */
  discardDictationRef: RefObject<(() => void) | null>;
  padOpen: boolean;
  openCapture: () => void;
  closeCapture: () => void;
  toggleCapture: () => void;
  openPad: (returnTo?: HTMLElement | null) => void;
  closePad: () => void;
  togglePad: () => void;
  /** Where focus goes when the pad closes. */
  returnFocusRef: RefObject<HTMLElement | null>;
  commands: Command[];
}

/** What the app shell needs of the scratchpad: what is open, and how to open it. The notes stay in the store. */
export function useScratchpad(callHasPriority = false): Scratchpad {
  const phone = useMediaQuery('(max-width: 639px)');
  const [captureOpen, setCaptureOpen] = useState(false);
  const [padOpen, setPadOpen] = useState(false);
  const returnFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => notesStore.start(), []);

  const discardDictationRef = useRef<(() => void) | null>(null);
  const openCapture = useCallback(() => {
    if (!callHasPriority) setCaptureOpen(true);
  }, [callHasPriority]);
  const closeCapture = useCallback(() => {
    if (discardDictationRef.current) {
      discardDictationRef.current();
      return false;
    }
    setCaptureOpen(false);
    return true;
  }, []);
  const toggleCapture = captureOpen && !callHasPriority ? closeCapture : openCapture;

  const openPad = useCallback((returnTo: HTMLElement | null = null) => {
    if (phone && callHasPriority) return;
    if (!callHasPriority && !closeCapture()) return;
    if (padOpen) return;
    returnFocusRef.current = returnTo;
    setPadOpen(true);
  }, [callHasPriority, closeCapture, padOpen, phone]);
  const closePad = useCallback(() => setPadOpen(false), []);
  const togglePad = useCallback(() => {
    if (padOpen) closePad();
    else openPad();
  }, [closePad, openPad, padOpen]);

  const commands = useMemo<Command[]>(() => [
    {
      id: 'new-note',
      label: 'New note',
      shortcut: '⌘J',
      action: openCapture,
      category: 'actions',
      keywords: ['scratchpad', 'note', 'write', 'capture', 'jot', 'idea', 'thought'],
    },
    {
      id: 'open-notes',
      label: 'Open notes',
      action: () => openPad(),
      category: 'navigation',
      keywords: ['scratchpad', 'notes', 'pad', 'archived'],
    },
  ], [openCapture, openPad]);

  return {
    phone, captureOpen, callHasPriority, discardDictationRef, padOpen, openCapture, closeCapture, toggleCapture, openPad, closePad, togglePad, returnFocusRef, commands,
  };
}
