import { useLayoutEffect, useRef } from 'react';
import { onceOnScreen } from '@/lib/onScreen';
import { cn } from '@/lib/utils';
import './approvals.css';

interface CommandTextProps {
  children: string;
  /** Its beginning and its end have been on screen, so there is nothing left that nobody could see. */
  onEnd?: () => void;
  className?: string;
}

/**
 * A command, whole: long lines wrap and nothing is cut. Above eight lines it scrolls. It says when it has
 * been read to its end, which only what is really on screen can tell: behind another view, in a hidden page
 * or under a window nothing of it was seen.
 */
export function CommandText({ children, onEnd, className }: CommandTextProps) {
  const block = useRef<HTMLPreElement>(null);
  const start = useRef<HTMLSpanElement>(null);
  const end = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const element = block.current;
    if (!element || !start.current || !end.current || !onEnd) return;
    const missing = new Set([start.current, end.current]);
    const stops = [...missing].map((mark) => onceOnScreen(mark, () => {
      missing.delete(mark);
      if (missing.size === 0) onEnd();
    }, element));
    return () => stops.forEach((stop) => stop());
  }, [children, onEnd]);

  return (
    <pre
      ref={block}
      dir="ltr"
      aria-label="Command"
      // It scrolls when it is long, so the keyboard has to reach it
      tabIndex={0}
      className={cn('command-text surface-code', className)}
    >
      <span ref={start} aria-hidden="true" />
      {children}
      <span ref={end} aria-hidden="true" />
    </pre>
  );
}
