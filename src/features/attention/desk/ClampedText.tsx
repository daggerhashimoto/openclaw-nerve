import { lazy, Suspense, useLayoutEffect, useRef, useState } from 'react';
import { WordButton } from '@/components/ui/WordButton';
import { cn } from '@/lib/utils';

const MarkdownRenderer = lazy(() => import('@/features/markdown/MarkdownRenderer').then((m) => ({ default: m.MarkdownRenderer })));

/** Longer than this is cut to six lines where nothing can be measured. */
const CLAMP_CHARS = 420;

interface ClampedTextProps {
  text: string;
  /** How much fits in six lines, for where there is no layout to measure. */
  chars?: number;
  /** Drawn as Markdown, without its pictures. */
  markdown?: boolean;
  className?: string;
}

/** A text of six lines, with Show all in place when there is more of it. Nothing is ever cut for good. */
export function ClampedText({ text, chars = CLAMP_CHARS, markdown = false, className }: ClampedTextProps) {
  const [all, setAll] = useState(false);
  const block = useRef<HTMLDivElement & HTMLParagraphElement>(null);
  const [overflows, setOverflows] = useState<boolean | null>(null);
  useLayoutEffect(() => {
    const element = block.current;
    if (all || !element) return;
    const check = () => setOverflows(element.clientHeight ? element.scrollHeight > element.clientHeight + 1 : null);
    check();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(check);
    observer.observe(element);
    return () => observer.disconnect();
  }, [all, text]);
  const long = overflows ?? (text.length > chars || text.split('\n').length > 6);
  const cut = long && !all;
  return (
    <div className={cn('desk-clamp', className)}>
      {markdown ? (
        <div ref={block} data-clamped={cut || undefined} className={cn('desk-clamp-text msg-body', !all && 'is-held')}>
          <Suspense fallback={<p className="whitespace-pre-wrap">{text}</p>}><MarkdownRenderer content={text} suppressImages /></Suspense>
        </div>
      ) : (
        <p ref={block} data-clamped={cut || undefined} className={cn('whitespace-pre-wrap', !all && 'line-clamp-6')}>{text}</p>
      )}
      {long && (
        <WordButton className="type-small desk-reach" aria-expanded={all} onClick={(event) => { event.stopPropagation(); setAll((value) => !value); }}>
          {all ? 'Show less' : 'Show all'}
        </WordButton>
      )}
    </div>
  );
}
