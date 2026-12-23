import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

/** Calls back when an element goes away with the focus in it, so that the focus is not lost with it. */
export function useLeave(element: RefObject<HTMLElement | null>, onLeave: () => void): void {
  const latest = useRef(onLeave);
  useEffect(() => { latest.current = onLeave; });
  useLayoutEffect(() => {
    const node = element.current;
    return () => {
      if (node?.contains(document.activeElement)) queueMicrotask(() => latest.current());
    };
  }, [element]);
}
