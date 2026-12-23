import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

/**
 * Keeps how far the Desk is scrolled while another view is open. A part that is not displayed loses its
 * place in some browsers, so it is noted here and put back when the Desk shows again. `layout` changes when
 * the element behind `root` does.
 */
export function useKeptScroll(root: RefObject<HTMLElement | null>, active: boolean, layout: unknown) {
  const place = useRef(0);
  useEffect(() => {
    const element = root.current;
    if (!element) return;
    const note = () => {
      // Hidden it has no height, and whatever it says then is not where the reader was
      if (element.clientHeight > 0) place.current = element.scrollTop;
    };
    element.addEventListener('scroll', note, { passive: true });
    return () => element.removeEventListener('scroll', note);
  }, [root, layout]);
  useLayoutEffect(() => {
    if (active && place.current > 0) root.current?.scrollTo({ top: place.current, behavior: 'instant' });
  }, [active, root]);
}
