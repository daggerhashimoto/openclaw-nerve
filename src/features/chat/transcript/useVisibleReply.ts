import { useEffect, type RefObject } from 'react';
import type { ReplyMarker } from '@/features/sessions/replyMarkers';
import { isModalDialogOpen } from '@/lib/modalDialog';
import type { ChatMsg } from '../types';

/** A click can precede both the history read and the lazy markdown renderer. */
export function useVisibleReply(root: RefObject<HTMLDivElement | null>, room: string | undefined,
  marker: ReplyMarker | undefined, row: ChatMsg | undefined, enabled: boolean, onRead?: (key: string, expected: ReplyMarker) => void) {
  useEffect(() => {
    const el = root.current;
    if (!room || !marker || !row || !enabled || !el || !onRead) return;
    const target = el.querySelector<HTMLElement>('[data-new-reply] .turn-body');
    if (!target || typeof IntersectionObserver === 'undefined') return;
    let active = true;
    let modal: MutationObserver | undefined;
    const check = () => {
      if (!active || document.visibilityState !== 'visible' || !target.isConnected || target.querySelector('[data-loading-reply]')) return;
      if (isModalDialogOpen()) {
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
