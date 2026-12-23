import { useCallback, useLayoutEffect, useRef } from 'react';
import { cn } from '@/lib/utils';
import './approvals.css';

interface CommandTextProps {
  children: string;
  /** Its end has been in view, so there is nothing left that nobody saw. */
  onEnd?: () => void;
  className?: string;
}

/** How far from its end a scrolled text still counts as read to the end, for sizes that are no whole pixels. */
const SLACK = 2;

/**
 * A command, whole: long lines wrap and nothing is cut. Above eight lines it scrolls, and says when
 * its end came into view.
 */
export function CommandText({ children, onEnd, className }: CommandTextProps) {
  const block = useRef<HTMLPreElement>(null);
  const look = useCallback(() => {
    const element = block.current;
    if (!element) return;
    const scrolls = element.scrollHeight > element.clientHeight + SLACK;
    element.toggleAttribute('data-scrolls', scrolls);
    if (element.scrollTop + element.clientHeight >= element.scrollHeight - SLACK) onEnd?.();
  }, [onEnd]);

  useLayoutEffect(() => {
    look();
    if (!block.current || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(look);
    observer.observe(block.current);
    return () => observer.disconnect();
  }, [look, children]);

  return (
    <pre
      ref={block}
      dir="ltr"
      aria-label="Command"
      // It scrolls when it is long, so the keyboard has to reach it
      tabIndex={0}
      className={cn('command-text surface-code', className)}
      onScroll={look}
    >
      {children}
    </pre>
  );
}
