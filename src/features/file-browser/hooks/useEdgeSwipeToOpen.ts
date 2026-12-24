import type React from 'react';
import { useCallback, useEffect, useMemo, useRef } from 'react';

const EDGE_SWIPE_ZONE_PX = 24;
const OPEN_THRESHOLD_PX = 72;
const MAX_VERTICAL_DRIFT_PX = 36;

// Modal surfaces render inside the app shell, so their touches reach the shell's
// handlers too. The command palette has no dialog role and is gated by its owner.
const OPEN_MODAL_SELECTOR = '[role="dialog"], [role="alertdialog"], dialog[open]';

function isModalOpen(): boolean {
  return typeof document !== 'undefined' && document.querySelector(OPEN_MODAL_SELECTOR) !== null;
}

/** Whether something under the finger can still move to the right by itself, such as wide code. */
function scrollsBack(target: EventTarget | null, shell: Element): boolean {
  for (let node = target instanceof Element ? target : null; node && node !== shell; node = node.parentElement) {
    if (node.scrollLeft > 0) return true;
  }
  return false;
}

interface EdgeSwipeBindings {
  onTouchStart: (event: React.TouchEvent<HTMLDivElement>) => void;
  onTouchMove: (event: React.TouchEvent<HTMLDivElement>) => void;
  onTouchEnd: (event: React.TouchEvent<HTMLDivElement>) => void;
  onTouchCancel: (event: React.TouchEvent<HTMLDivElement>) => void;
}

interface UseEdgeSwipeToOpenOptions {
  enabled: boolean;
  onOpen: () => void;
}

interface UseEdgeSwipeToOpenResult {
  bind: EdgeSwipeBindings;
}

interface Swipe {
  finger: number;
  x: number;
  y: number;
}

/**
 * A swipe from the left edge. It follows touches, not pointers: over a page that scrolls the browser
 * takes the gesture after the first moves and cancels its pointer, while touches go on arriving.
 */
export function useEdgeSwipeToOpen({
  enabled,
  onOpen,
}: UseEdgeSwipeToOpenOptions): UseEdgeSwipeToOpenResult {
  const swipeRef = useRef<Swipe | null>(null);

  const reset = useCallback(() => {
    swipeRef.current = null;
  }, []);

  // A swipe in flight when the gesture turns off must not survive until it is
  // back on: the handlers bail while disabled and would never see the finger lift.
  useEffect(() => {
    if (!enabled) reset();
  }, [enabled, reset]);

  const onTouchStart = useCallback((event: React.TouchEvent<HTMLDivElement>) => {
    if (!enabled) return;
    // Its element can leave the page under the finger, and then no end of that touch arrives here
    const running = swipeRef.current;
    if (running && Array.from(event.touches).some((one) => one.identifier === running.finger)) return;
    swipeRef.current = null;
    const touch = event.changedTouches[0];
    if (!touch || touch.clientX > EDGE_SWIPE_ZONE_PX) return;
    if (isModalOpen() || scrollsBack(event.target, event.currentTarget)) return;
    swipeRef.current = { finger: touch.identifier, x: touch.clientX, y: touch.clientY };
  }, [enabled]);

  const onTouchMove = useCallback((event: React.TouchEvent<HTMLDivElement>) => {
    const swipe = swipeRef.current;
    if (!enabled || !swipe) return;
    const touch = Array.from(event.changedTouches).find((one) => one.identifier === swipe.finger);
    if (!touch) return;

    if (Math.abs(touch.clientY - swipe.y) > MAX_VERTICAL_DRIFT_PX) {
      reset();
      return;
    }

    if (touch.clientX - swipe.x >= OPEN_THRESHOLD_PX) {
      onOpen();
      reset();
    }
  }, [enabled, onOpen, reset]);

  const onTouchEnd = useCallback((event: React.TouchEvent<HTMLDivElement>) => {
    const finger = swipeRef.current?.finger;
    if (Array.from(event.changedTouches).some((one) => one.identifier === finger)) reset();
  }, [reset]);

  const bind = useMemo<EdgeSwipeBindings>(() => ({
    onTouchStart,
    onTouchMove,
    onTouchEnd,
    onTouchCancel: onTouchEnd,
  }), [onTouchEnd, onTouchMove, onTouchStart]);

  return {
    bind,
  };
}
