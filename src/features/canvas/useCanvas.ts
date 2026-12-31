import { createContext, useCallback, useState } from 'react';
import { useBackHandler } from '@/hooks/useBackHandler';

export const OpenCanvas = createContext<((button: HTMLButtonElement, path?: string) => void) | null>(null);

/**
 * `interrupted`: something that the preview would cover needs the operator, so it closes.
 * `agentId`: the workspace a file path belongs to. A preview keeps the one it was opened for, so a
 * roster that drops cannot point the same path at another agent's workspace.
 */
export function useCanvas(room: string, sessionId: string | undefined, inChat: boolean, interrupted = false, agentId = '') {
  const [selection, setSelection] = useState<{
    room: string;
    sessionId?: string;
    button: HTMLButtonElement;
    path?: string;
    agentId: string;
  } | null>(null);
  // In design pixels. Until its edge is dragged the preview takes its usual share of the room.
  const [width, setWidth] = useState<number | null>(null);
  const open = useCallback((button: HTMLButtonElement, path?: string) => {
    setSelection({ room, sessionId, button, path, agentId });
  }, [room, sessionId, agentId]);
  const dismiss = useCallback(() => setSelection(null), []);
  const close = useCallback(() => {
    dismiss();
    requestAnimationFrame(() => selection?.button.focus({ preventScroll: true }));
  }, [dismiss, selection]);

  if (selection && (!inChat || interrupted || selection.room !== room ||
    (sessionId && selection.sessionId && sessionId !== selection.sessionId))) {
    setSelection(null);
  } else if (selection && sessionId && !selection.sessionId) {
    // Opened while the roster was reconnecting: the first session it names is the one to keep.
    setSelection({ ...selection, sessionId });
  } else if (selection && agentId && !selection.agentId) {
    // The same for the workspace: the first agent named for this room is the one to keep.
    setSelection({ ...selection, agentId });
  }
  useBackHandler(!!selection, close);
  return { open, close, dismiss, path: selection?.path, agentId: selection?.agentId ?? '', visible: !!selection, width, setWidth };
}
