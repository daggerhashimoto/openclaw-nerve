import { createContext, useCallback, useState } from 'react';
import { useBackHandler } from '@/hooks/useBackHandler';

export const OpenCanvas = createContext<((button: HTMLButtonElement) => void) | null>(null);

export function useCanvas(room: string, sessionId: string | undefined, inChat: boolean) {
  const [selection, setSelection] = useState<{
    room: string;
    sessionId?: string;
    button: HTMLButtonElement;
  } | null>(null);
  const [ratio, setRatio] = useState(47);
  const open = useCallback((button: HTMLButtonElement) => {
    setSelection({ room, sessionId, button });
  }, [room, sessionId]);
  const close = useCallback(() => {
    setSelection(null);
    requestAnimationFrame(() => selection?.button.focus({ preventScroll: true }));
  }, [selection]);

  if (selection && (!inChat || selection.room !== room ||
    (sessionId && selection.sessionId && sessionId !== selection.sessionId))) {
    setSelection(null);
  }
  useBackHandler(!!selection, close);
  return { open, close, visible: !!selection, ratio, setRatio };
}
