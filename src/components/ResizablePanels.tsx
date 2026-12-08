import { useState, useRef, useCallback, useEffect, useLayoutEffect, useMemo, type ReactNode } from 'react';

/** Props for {@link ResizablePanels}. */
interface ResizablePanelsProps {
  /** Content rendered in the left pane. */
  left: ReactNode;
  /** Content rendered in the right pane. */
  right: ReactNode;
  /** Current width of the left pane as a percentage (0–100). */
  leftPercent: number;
  /** Callback fired on drag-end with the new left-pane percentage. */
  onResize: (leftPercent: number) => void;
  /** Minimum left-pane width percentage. @default 30 */
  minLeftPercent?: number;
  /** Maximum left-pane width percentage. @default 85 */
  maxLeftPercent?: number;
  /** Additional class names for the left pane wrapper. */
  leftClassName?: string;
  /** Additional class names for the right pane wrapper. */
  rightClassName?: string;
  /** Fixed pixel width for the right pane. When set, the left pane absorbs remaining width. */
  rightWidthPx?: number | null;
  /** Reports the computed right pane width while ratio mode is active. */
  onRightWidthChange?: (width: number) => void;
}

/**
 * Horizontally resizable two-pane layout with a draggable divider.
 *
 * Supports drag resizing, clamped min/max constraints, and double-click
 * to reset to the 55 % default split. Used as the main layout container
 * in the Nerve cockpit (sessions list + chat area).
 */
export function ResizablePanels({
  left,
  right,
  leftPercent,
  onResize,
  minLeftPercent = 30,
  maxLeftPercent = 85,
  leftClassName = '',
  rightClassName = '',
  rightWidthPx = null,
  onRightWidthChange,
}: ResizablePanelsProps) {
  const clampPercent = useCallback((percent: number) => {
    if (!Number.isFinite(percent)) {
      return Math.max(minLeftPercent, Math.min(maxLeftPercent, 55));
    }
    return Math.max(minLeftPercent, Math.min(maxLeftPercent, percent));
  }, [minLeftPercent, maxLeftPercent]);

  const [localPercent, setLocalPercent] = useState(() => clampPercent(leftPercent));
  const [localRightWidth, setLocalRightWidth] = useState<number | null>(rightWidthPx);
  const [containerWidth, setContainerWidth] = useState<number | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const isDragging = useRef(false);
  const localPercentRef = useRef(localPercent);

  useLayoutEffect(() => {
    localPercentRef.current = localPercent;
  }, [localPercent]);

  // Sync local state when prop changes (e.g., from localStorage load)
  useEffect(() => {
    if (!isDragging.current) {
      const nextPercent = clampPercent(leftPercent);
      localPercentRef.current = nextPercent;
      // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional sync from controlled prop
      setLocalPercent(nextPercent);
    }
  }, [clampPercent, leftPercent]);

  useEffect(() => {
    if (!isDragging.current) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional sync from controlled prop in fixed-width mode
      setLocalRightWidth(rightWidthPx);
    }
  }, [rightWidthPx]);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const updateMeasurements = () => {
      if (!containerRef.current) return;
      const measuredWidth = containerRef.current.getBoundingClientRect().width;
      if (!Number.isFinite(measuredWidth) || measuredWidth <= 0) return;
      setContainerWidth(measuredWidth);
      if (rightWidthPx === null && onRightWidthChange) {
        onRightWidthChange(measuredWidth * ((100 - localPercent) / 100));
      }
    };

    updateMeasurements();

    if (typeof ResizeObserver === 'undefined') return;

    const observer = new ResizeObserver(() => updateMeasurements());
    observer.observe(container);
    return () => observer.disconnect();
  }, [localPercent, onRightWidthChange, rightWidthPx]);

  const applyPercent = useCallback((nextPercent: number) => {
    const clampedPercent = clampPercent(nextPercent);
    localPercentRef.current = clampedPercent;
    setLocalPercent(clampedPercent);

    if (containerRef.current && rightWidthPx !== null) {
      const measuredWidth = containerRef.current.getBoundingClientRect().width;
      if (Number.isFinite(measuredWidth) && measuredWidth > 0) {
        setContainerWidth(measuredWidth);
        const nextRightWidth = measuredWidth * ((100 - clampedPercent) / 100);
        setLocalRightWidth(nextRightWidth);
        onRightWidthChange?.(nextRightWidth);
      }
    }

    return clampedPercent;
  }, [clampPercent, onRightWidthChange, rightWidthPx]);

  const applyPointerPosition = useCallback((clientX: number) => {
    if (!containerRef.current) return null;

    const rect = containerRef.current.getBoundingClientRect();
    if (!Number.isFinite(rect.width) || rect.width <= 0) return null;
    const rawPercent = ((clientX - rect.left) / rect.width) * 100;
    return applyPercent(rawPercent);
  }, [applyPercent]);

  const handleMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    isDragging.current = true;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  }, []);

  const handleMouseMove = useCallback((e: MouseEvent) => {
    if (!isDragging.current) return;
    applyPointerPosition(e.clientX);
  }, [applyPointerPosition]);

  const handleMouseUp = useCallback(() => {
    if (isDragging.current) {
      isDragging.current = false;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      onResize(localPercentRef.current);
    }
  }, [onResize]);

  // Double-click to reset to default (55%)
  const handleDoubleClick = useCallback(() => {
    const defaultPercent = applyPercent(55);
    onResize(defaultPercent);
  }, [applyPercent, onResize]);

  const effectiveRightWidth = rightWidthPx !== null ? Math.max(0, localRightWidth ?? rightWidthPx) : null;

  const ariaValueNow = useMemo(() => {
    if (effectiveRightWidth !== null && containerWidth !== null && containerWidth > 0) {
      return Math.round(clampPercent(((containerWidth - effectiveRightWidth) / containerWidth) * 100));
    }
    return Math.round(localPercent);
  }, [clampPercent, containerWidth, effectiveRightWidth, localPercent]);

  // The split on screen. With a fixed right width the left pane takes what is left, so the
  // stored percentage can differ from where the divider is; read it from the widths instead.
  const displayedPercent = useCallback(() => {
    if (effectiveRightWidth !== null && containerRef.current) {
      const containerWidth = containerRef.current.getBoundingClientRect().width;
      if (Number.isFinite(containerWidth) && containerWidth > 0) {
        return ((containerWidth - effectiveRightWidth) / containerWidth) * 100;
      }
    }
    return localPercentRef.current;
  }, [effectiveRightWidth]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 5 : 2;
    let nextPercent: number | null = null;
    if (e.key === 'ArrowLeft') {
      nextPercent = displayedPercent() - step;
    } else if (e.key === 'ArrowRight') {
      nextPercent = displayedPercent() + step;
    } else if (e.key === 'Home') {
      nextPercent = minLeftPercent;
    } else if (e.key === 'End') {
      nextPercent = maxLeftPercent;
    } else {
      return;
    }

    e.preventDefault();
    const clamped = applyPercent(nextPercent);
    onResize(clamped);
  }, [applyPercent, displayedPercent, maxLeftPercent, minLeftPercent, onResize]);

  useEffect(() => {
    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
      if (isDragging.current) {
        isDragging.current = false;
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
      }
    };
  }, [handleMouseMove, handleMouseUp]);

  return (
    <div ref={containerRef} className="flex-1 flex overflow-hidden">
      {/* Left panel */}
      <div
        className={`min-h-0 overflow-hidden ${leftClassName}`}
        style={effectiveRightWidth !== null ? { flex: '1 1 auto', minWidth: 0 } : { flex: `${localPercent} 1 0%`, minWidth: 0 }}
      >
        {left}
      </div>

      {/* Resize handle: a 1px rule in the layout, with a wider invisible hit area on top */}
      <div
        onMouseDown={handleMouseDown}
        onDoubleClick={handleDoubleClick}
        onKeyDown={handleKeyDown}
        tabIndex={0}
        className="group relative z-10 w-px shrink-0 cursor-col-resize bg-border outline-none before:absolute before:inset-y-0 before:-left-1 before:-right-1 before:content-[''] focus-visible:outline-2 focus-visible:outline-ring"
        title="Drag to resize. Double click to reset"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize panels"
        aria-valuenow={ariaValueNow}
        aria-valuemin={minLeftPercent}
        aria-valuemax={maxLeftPercent}
      >
        <div className="pointer-events-none absolute inset-y-0 -left-px -right-px bg-transparent transition-colors duration-[120ms] group-hover:bg-raised group-active:bg-raised" />
        <div className="pointer-events-none absolute inset-y-0 left-0 w-px bg-border transition-colors duration-[120ms] group-hover:bg-pane-edge group-active:bg-pane-edge" />
      </div>

      {/* Right panel */}
      <div
        className={`min-h-0 overflow-hidden ${rightClassName}`}
        style={effectiveRightWidth !== null ? { flex: '0 0 auto', width: `${effectiveRightWidth}px`, minWidth: 0 } : { flex: `${100 - localPercent} 1 0%`, minWidth: 0 }}
      >
        {right}
      </div>
    </div>
  );
}
