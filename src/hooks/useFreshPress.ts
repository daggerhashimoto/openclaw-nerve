import { useLayoutEffect, type RefObject } from 'react';
import { watchPresses } from '@/lib/freshPress';

/** In this part of the page, what names itself with `data-stands` takes no press that was meant for what stood there before. */
export function useFreshPress(root: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => (root.current ? watchPresses(root.current) : undefined), [root]);
}
