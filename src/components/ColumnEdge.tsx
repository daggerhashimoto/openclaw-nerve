import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { cn } from '@/lib/utils';

/** One press of an arrow key moves the edge by this much. */
const KEY_STEP = 24;

interface ColumnEdgeProps {
  label: string;
  /** Which side of its column the edge is on. At its left, dragging to the left makes the column wider. */
  side?: 'left' | 'right';
  /** Width of the column, in design pixels. */
  width: number;
  least: number;
  most: number;
  /** Where a double press and Enter bring it back to. */
  usual: number;
  /** Text size in pixels: a design pixel is a fifteenth of it. */
  textSize: number;
  /** While the edge is dragged, for each step. Draw it, do not keep it. */
  onDrag: (width: number) => void;
  /** The new width, once the edge is let go or a key moved it. */
  onChange: (width: number) => void;
  className?: string;
}

/**
 * The edge of a column: drag it, or use the arrow keys, Home, End and Enter. The keys move the edge
 * the way they point, and Home and End take it to the ends of its way.
 */
export function ColumnEdge({ label, side = 'right', width, least, most, usual, textSize, onDrag, onChange, className }: ColumnEdgeProps) {
  const drag = useRef<{ pointer: number; from: number; start: number; at: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const grows = side === 'right' ? 1 : -1;
  const clamp = (value: number) => Math.max(least, Math.min(most, value));

  useEffect(() => {
    if (!dragging) return;
    const { style } = document.body;
    style.cursor = 'col-resize';
    style.userSelect = 'none';
    return () => {
      style.cursor = '';
      style.userSelect = '';
    };
  }, [dragging]);

  const start = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || drag.current) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    drag.current = { pointer: event.pointerId, from: event.clientX, start: width, at: width };
    setDragging(true);
  };
  const move = (event: PointerEvent<HTMLDivElement>) => {
    const now = drag.current;
    if (!now || now.pointer !== event.pointerId) return;
    now.at = clamp(now.start + (grows * (event.clientX - now.from) * 15) / textSize);
    onDrag(now.at);
  };
  const end = (event: PointerEvent<HTMLDivElement>) => {
    const now = drag.current;
    if (!now || now.pointer !== event.pointerId) return;
    drag.current = null;
    setDragging(false);
    if (now.at !== now.start) onChange(now.at);
  };

  const press = (event: KeyboardEvent) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const next = event.key === 'ArrowLeft' ? width - grows * KEY_STEP
      : event.key === 'ArrowRight' ? width + grows * KEY_STEP
      : event.key === 'Home' ? (side === 'right' ? least : most)
      : event.key === 'End' ? (side === 'right' ? most : least)
      : event.key === 'Enter' ? usual
      : null;
    if (next === null) return;
    event.preventDefault();
    onChange(clamp(next));
  };

  return (
    <div
      className={cn('column-edge', className)}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={Math.round(width)}
      aria-valuemin={least}
      aria-valuemax={most}
      tabIndex={0}
      title="Drag to change the width. Double-click for the usual one."
      data-side={side}
      data-dragging={dragging || undefined}
      onPointerDown={start}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={end}
      onDoubleClick={() => onChange(usual)}
      onKeyDown={press}
    />
  );
}
