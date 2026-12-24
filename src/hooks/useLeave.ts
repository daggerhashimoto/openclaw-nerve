import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

/**
 * Calls back when an element goes away with the focus in it, so that the focus is not lost with it. A button
 * that was disabled while it sent has lost the focus already by then: nobody else has it, so it counts too.
 */
export function useLeave(element: RefObject<HTMLElement | null>, onLeave: () => void): void {
  const latest = useRef(onLeave);
  useEffect(() => { latest.current = onLeave; });
  useLayoutEffect(() => {
    const node = element.current;
    let inside = false;
    const enter = () => { inside = true; };
    const leave = ({ relatedTarget }: FocusEvent) => {
      if (relatedTarget instanceof Node && !node?.contains(relatedTarget)) inside = false;
    };
    node?.addEventListener('focusin', enter);
    node?.addEventListener('focusout', leave);
    return () => {
      node?.removeEventListener('focusin', enter);
      node?.removeEventListener('focusout', leave);
      const { activeElement } = document;
      const nowhere = !activeElement || activeElement === document.body;
      if (node?.contains(activeElement) || (inside && nowhere)) queueMicrotask(() => latest.current());
    };
  }, [element]);
}
