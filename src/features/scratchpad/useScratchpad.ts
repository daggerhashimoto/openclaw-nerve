import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { Command } from '@/features/command-palette/types';
import { notesStore } from './notesStore';
import { useMediaQuery } from './useMediaQuery';

export interface Scratchpad {
  /** A phone sized screen, where the top bar takes two rows and the pad the whole screen. */
  phone: boolean;
  captureOpen: boolean;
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
export function useScratchpad(): Scratchpad {
  const phone = useMediaQuery('(max-width: 639px)');
  const [captureOpen, setCaptureOpen] = useState(false);
  const [padOpen, setPadOpen] = useState(false);
  const returnFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => notesStore.start(), []);

  const openCapture = useCallback(() => setCaptureOpen(true), []);
  const closeCapture = useCallback(() => setCaptureOpen(false), []);
  const toggleCapture = useCallback(() => setCaptureOpen((open) => !open), []);

  const openPad = useCallback((returnTo: HTMLElement | null = null) => {
    returnFocusRef.current = returnTo;
    setCaptureOpen(false);
    setPadOpen(true);
  }, []);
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
    phone, captureOpen, padOpen, openCapture, closeCapture, toggleCapture, openPad, closePad, togglePad, returnFocusRef, commands,
  };
}
