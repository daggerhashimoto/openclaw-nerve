import { useLayoutEffect, useState, type RefObject } from 'react';
import { useMediaQuery } from '@/hooks/useMediaQuery';

/** How much room the chat's column has: from 621 all of it, from 441 less, and below that as on a phone. */
export type Column = 'wide' | 'narrow' | 'slim';

/** Under this, buttons a finger can hit leave no room for the model. They do not shrink with the text. */
const TOUCH_SLIM = 560;

/** In design pixels, at a text size of 15. Larger text makes a column narrower. */
export function columnOf(width: number, fontSize: number, touch = false): Column {
  const design = (width / fontSize) * 15;
  if (design <= 440 || (touch && width <= TOUCH_SLIM)) return 'slim';
  return design <= 620 ? 'narrow' : 'wide';
}

/** Follows the width of an element, for what cannot be left to a container query. */
export function useColumn(element: RefObject<HTMLElement | null>): Column {
  const [column, setColumn] = useState<Column>('wide');
  const touch = useMediaQuery('(pointer: coarse)');
  useLayoutEffect(() => {
    const box = element.current;
    if (!box || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const width = box.getBoundingClientRect().width;
      if (width > 0) setColumn(columnOf(width, parseFloat(getComputedStyle(document.documentElement).fontSize) || 15, touch));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    // The text size changes the measure without changing the column
    const root = new MutationObserver(measure);
    root.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
    return () => {
      observer.disconnect();
      root.disconnect();
    };
  }, [element, touch]);
  return column;
}
