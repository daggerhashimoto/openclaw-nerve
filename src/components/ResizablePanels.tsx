import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { MOTION } from '@/lib/motion';
import { ColumnEdge } from './ColumnEdge';
import './resizable-panels.css';

export interface RightColumn {
  /** Its width in design pixels, or null for the usual one. */
  width: number | null;
  /** Where a double press and Enter bring it back to. `room` is what both columns share. */
  usual: (room: number) => number;
  least: (room: number) => number;
  most: (room: number) => number;
  /** The new width, once the edge is let go. Without it the column has no edge to drag. */
  onChange?: (width: number) => void;
}

interface ResizablePanelsProps {
  left: ReactNode;
  right: ReactNode;
  column: RightColumn;
  /** The right column has the whole room. The left one stays mounted, out of sight. */
  whole?: boolean;
  /** Text size in pixels: a design pixel is a fifteenth of it. */
  textSize: number;
  /** What the edge changes, for screen readers. */
  edgeLabel: string;
  /** What the frame draws on the rule between the columns: its nodes. */
  nodes?: ReactNode;
  leftClassName?: string;
  rightClassName?: string;
}

/**
 * The chat and the column at its right, with one rule between them. Widths are design pixels, so
 * the column grows with the text. The chat takes what is left.
 *
 * While the edge is dragged only the column's own width is written, once a frame and without a
 * render. When the width changes by itself (another tab, a double press) the column moves to it,
 * and its content already has the width it is moving to, so no line in it breaks twice.
 */
export function ResizablePanels({
  left, right, column, whole = false, textSize, edgeLabel, nodes, leftClassName = '', rightClassName = '',
}: ResizablePanelsProps) {
  const container = useRef<HTMLDivElement>(null);
  const aside = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState<number | null>(null);
  const unit = textSize / 15;

  useLayoutEffect(() => {
    const element = container.current;
    if (!element) return;
    const measure = () => {
      const { width } = element.getBoundingClientRect();
      // Another view is in front: the room is as it was
      if (width > 0) setRoom(width / unit);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [unit]);

  const space = room ?? 0;
  const usual = column.usual(space);
  const least = room === null ? 0 : Math.round(column.least(space));
  const most = room === null ? Infinity : Math.max(least, Math.floor(column.most(space)));
  const width = Math.max(least, Math.min(most, column.width ?? usual));

  // The column moves only when its width was changed, not when the window was
  const wanted = `${column.width ?? 'usual'}`;
  const lastWanted = useRef(wanted);
  useEffect(() => {
    const element = aside.current;
    if (!element || lastWanted.current === wanted) return;
    lastWanted.current = wanted;
    const timer = setTimeout(() => { delete element.dataset.moves; }, MOTION.columns);
    return () => clearTimeout(timer);
  }, [wanted]);
  useLayoutEffect(() => {
    if (aside.current && lastWanted.current !== wanted) aside.current.dataset.moves = '';
  }, [wanted]);

  const frame = useRef(0);
  const dragged = useRef<number | null>(null);
  const write = useCallback(() => {
    frame.current = 0;
    if (aside.current && dragged.current !== null) aside.current.style.setProperty('--column-width', String(dragged.current));
  }, []);
  const drag = useCallback((next: number) => {
    dragged.current = next;
    if (aside.current) delete aside.current.dataset.moves;
    frame.current ||= requestAnimationFrame(write);
  }, [write]);
  useEffect(() => () => cancelAnimationFrame(frame.current), []);
  const { onChange } = column;
  const change = useCallback((to: number) => {
    const next = Math.round(to);
    if (dragged.current !== null) {
      // Let go: the column already stands there, so it must not move once more
      write();
      dragged.current = null;
      lastWanted.current = String(next);
    }
    onChange?.(next);
  }, [onChange, write]);

  return (
    <div ref={container} className="columns" data-whole={whole ? '' : undefined}>
      <div className={`columns-left ${leftClassName}`}>{left}</div>
      <div ref={aside} className={`columns-right ${rightClassName}`} style={{ '--column-width': width } as React.CSSProperties}>
        {!whole && nodes}
        {!whole && onChange && room !== null && (
          <ColumnEdge
            side="left"
            label={edgeLabel}
            width={width}
            least={least}
            most={most}
            usual={Math.max(least, Math.min(most, usual))}
            textSize={textSize}
            onDrag={drag}
            onChange={change}
          />
        )}
        <div className="columns-right-content">{right}</div>
      </div>
    </div>
  );
}
