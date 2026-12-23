import { useLayoutEffect, useRef, type RefObject } from 'react';
import { SteadyField } from '../lib/steadyField';

/**
 * Keeps the field somebody types in where it is on screen, whatever changes above it. `content` is
 * the one element inside `scroller`, and draws the room it needs from --room-above and --room-below.
 */
export function useSteadyField(scroller: RefObject<HTMLElement | null>, content: RefObject<HTMLElement | null>): void {
  const steady = useRef<SteadyField | null>(null);
  useLayoutEffect(() => {
    if (!scroller.current || !content.current) return;
    const field = new SteadyField(scroller.current, content.current);
    steady.current = field;
    return () => {
      steady.current = null;
      field.end();
    };
  }, [scroller, content]);
  useLayoutEffect(() => { steady.current?.hold(); });
}
