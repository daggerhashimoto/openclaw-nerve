/**
 * Swipe on a phone row (Now's Waiting on you and Failing). Right applies the row's main action
 * (Approve, Allow, Run now, Retry; on an agent's question it opens the Reply field), left parks
 * the item Later for an hour. Never Reject, Deny, Stop or Pause: the caller only passes the main
 * action and Later. The buttons stay; the swipe is a shortcut.
 *
 * The row follows the finger with the action's word and pane revealed behind it, commits only
 * past half the row's width and springs back otherwise. Scrolling always wins: the row is
 * `touch-action: pan-y`, the direction is decided after the first 10px, and a move that is more
 * vertical than horizontal lets go for good. Under reduced motion the row still follows the
 * finger but springs back at once.
 */

import { useRef, useState } from 'react';
import { Pane } from '@/components/ui/Pane';
import { cn } from '@/lib/utils';

export interface SwipeAction {
  /** The word behind the row: "Approve", "Later". */
  label: string;
  run: () => void;
}

export interface SwipeConfig {
  /** Swipe right: the row's main action, or null when it has none a swipe may take. */
  right: SwipeAction | null;
  /** Swipe left: Later in 1 hour. */
  left: SwipeAction | null;
}

/** Movement before the direction is decided. */
export const SWIPE_SLOP_PX = 10;
/** Past this share of the row's width a release commits. */
export const SWIPE_COMMIT = 0.5;

interface Drag {
  id: number;
  x: number;
  y: number;
  axis: 'undecided' | 'x';
}

function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
  } catch {
    return false;
  }
}

export function SwipeRow({ config, children }: { config: SwipeConfig; children: React.ReactNode }) {
  const frontRef = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const suppressClick = useRef(false);
  const [dx, setDx] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [armed, setArmed] = useState(false);
  const [reduced, setReduced] = useState(false);

  const width = () => frontRef.current?.getBoundingClientRect().width ?? 0;
  /** Past half the row: a release now commits. */
  const pastHalf = (moved: number) => {
    const rowWidth = width();
    return rowWidth > 0 && Math.abs(moved) > rowWidth * SWIPE_COMMIT;
  };
  const reset = () => {
    drag.current = null;
    setDragging(false);
    setArmed(false);
    setDx(0);
  };

  /** Only a direction the row has an action for moves it; the other stays put. */
  const clamp = (value: number) => {
    if (value > 0 && !config.right) return 0;
    if (value < 0 && !config.left) return 0;
    return value;
  };

  const onPointerDown = (event: React.PointerEvent) => {
    // Ignore secondary touches while a pointer is already being tracked.
    if (drag.current !== null) return;
    // A touch drag fires no click, so the flag from the last drag is stale by the next press.
    suppressClick.current = false;
    // A mouse clicks; the swipe is for touch and pen.
    if (event.pointerType === 'mouse' || (!config.right && !config.left)) return;
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, axis: 'undecided' };
    setReduced(prefersReducedMotion());
  };

  const onPointerMove = (event: React.PointerEvent) => {
    const current = drag.current;
    if (!current || current.id !== event.pointerId) return;
    const moveX = event.clientX - current.x;
    const moveY = event.clientY - current.y;
    if (current.axis === 'undecided') {
      if (Math.abs(moveX) < SWIPE_SLOP_PX && Math.abs(moveY) < SWIPE_SLOP_PX) return;
      // Scrolling wins: a move that is not clearly sideways lets go until the finger lifts.
      if (Math.abs(moveY) >= Math.abs(moveX)) {
        drag.current = null;
        return;
      }
      current.axis = 'x';
      setDragging(true);
      try {
        (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
      } catch {
        // Capture is a nicety; the row still follows the finger without it.
      }
    }
    const moved = clamp(moveX);
    setDx(moved);
    setArmed(pastHalf(moved));
  };

  const onPointerUp = (event: React.PointerEvent) => {
    const current = drag.current;
    if (!current || current.id !== event.pointerId) return;
    if (current.axis !== 'x') {
      drag.current = null;
      return;
    }
    // The click that ends a drag must not open the row.
    suppressClick.current = true;
    const moved = clamp(event.clientX - current.x);
    const committed = pastHalf(moved);
    reset();
    if (!committed) return;
    if (moved > 0) config.right?.run();
    else config.left?.run();
  };

  const side = dx > 0 ? config.right : dx < 0 ? config.left : null;

  return (
    <div
      data-testid="swipe-row"
      className="swipe-row relative touch-pan-y overflow-hidden"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={(event) => {
        if (event.pointerId !== undefined && drag.current && drag.current.id !== event.pointerId) return;
        reset();
      }}
      // Only the row losing its own capture ends a drag: a touch starts captured by the button under
      // the finger, and taking it for the row makes that button lose it (the event bubbles here).
      onLostPointerCapture={(event) => {
        if (
          event.target === event.currentTarget &&
          drag.current?.axis === 'x' &&
          (event.pointerId === undefined || drag.current.id === event.pointerId)
        ) {
          reset();
        }
      }}
      onClickCapture={(event) => {
        if (!suppressClick.current) return;
        suppressClick.current = false;
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      {side && (
        // What the swipe will do, behind the row on the side it uncovers.
        <div
          aria-hidden="true"
          data-testid="swipe-reveal"
          data-armed={armed || undefined}
          className={cn(
            'absolute inset-0 flex items-center gap-2.5 bg-raised px-4 text-[0.933rem]',
            dx > 0 ? 'justify-start' : 'justify-end',
            armed ? 'text-foreground' : 'text-muted-foreground',
          )}
        >
          {dx > 0 && <Pane state={armed ? 'operator' : 'off'} label="" />}
          <span className="font-semibold">{side.label}</span>
          {dx < 0 && <Pane state="off" label="" />}
        </div>
      )}
      <div
        ref={frontRef}
        data-testid="swipe-front"
        className="swipe-front relative bg-[var(--swipe-ground,var(--color-card))]"
        style={{
          transform: dx !== 0 ? `translateX(${dx}px)` : undefined,
          // Springs back on the arrive ease; follows the finger without lag; instant when motion is reduced.
          transition: dragging || reduced ? 'none' : 'transform 200ms var(--arrive-ease)',
        }}
      >
        {children}
      </div>
    </div>
  );
}
