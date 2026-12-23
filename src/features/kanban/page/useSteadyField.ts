import { useLayoutEffect, useRef, type RefObject } from 'react';

/**
 * Keeps the field somebody types in where it is on screen. A task changes while its page is open:
 * steps come, a note appears above. The page scrolls along by as much as the field would have moved.
 */
export function useSteadyField(scroller: RefObject<HTMLElement | null>): void {
  const seat = useRef<{ field: Element; top: number } | null>(null);

  useLayoutEffect(() => {
    const page = scroller.current;
    const field = document.activeElement;
    if (!page || !field?.matches('input, textarea') || !page.contains(field)) {
      seat.current = null;
      return;
    }
    const top = field.getBoundingClientRect().top;
    const moved = seat.current?.field === field ? top - seat.current.top : 0;
    if (moved !== 0) page.scrollBy(0, moved);
    seat.current = { field, top: field.getBoundingClientRect().top };
  });

  // Moved by the reader, the field is where the reader wants it
  useLayoutEffect(() => {
    const page = scroller.current;
    if (!page) return;
    const note = () => {
      const { current } = seat;
      if (current) current.top = current.field.getBoundingClientRect().top;
    };
    page.addEventListener('scroll', note, { passive: true });
    window.addEventListener('resize', note);
    return () => {
      page.removeEventListener('scroll', note);
      window.removeEventListener('resize', note);
    };
  }, [scroller]);
}
