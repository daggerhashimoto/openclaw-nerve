/**
 * The times of src/styles/motion.css for code that needs them: a timer that must agree with a
 * transition, a library that wants milliseconds. In CSS, use the --motion-* tokens.
 */
import { useSyncExternalStore } from 'react';

export const MOTION = {
  /** Pointer over something, focus, pressing. */
  touch: 70,
  /** A state changes color, a shadow grows. */
  state: 120,
  /** A card lands, cards move aside. */
  settle: 150,
  /** Steps fold, a row leaves. */
  fold: 160,
  /** Columns change their width. */
  columns: 180,
  /** A page opens. */
  page: 200,
  /** The diamond moves from tab to tab. */
  tab: 220,
  /** One beat of the current step's diamond. */
  pulse: 1600,
} as const;

/** The one easing there is. Nothing bounces. */
export const MOTION_EASE = 'cubic-bezier(0.2, 0, 0, 1)';

/** How long an action can be undone. */
export const UNDO_MS = 6000;

const QUERY = '(prefers-reduced-motion: reduce)';

/** True when nothing may move: reduced motion is asked for, or performance mode is on. */
export function isStill(): boolean {
  if (typeof document === 'undefined') return false;
  if (document.documentElement.getAttribute('data-performance') === 'on') return true;
  return typeof window.matchMedia === 'function' && window.matchMedia(QUERY).matches;
}

function watch(changed: () => void): () => void {
  const media = typeof window.matchMedia === 'function' ? window.matchMedia(QUERY) : null;
  media?.addEventListener?.('change', changed);
  const observer = new MutationObserver(changed);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-performance'] });
  return () => {
    media?.removeEventListener?.('change', changed);
    observer.disconnect();
  };
}

/** isStill() for a component that draws something else while nothing may move, such as no lamp strip. */
export function useStill(): boolean {
  return useSyncExternalStore(watch, isStill, () => false);
}

/** A time that is 0 while nothing may move. */
export function motionMs(name: keyof typeof MOTION): number {
  return isStill() ? 0 : MOTION[name];
}
