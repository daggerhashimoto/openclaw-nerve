import { useEffect, useState } from 'react';
import { cn } from '@/lib/utils';
import { isPerformanceModePreferenceEnabled } from '@/lib/performanceMode';

/**
 * A row's meta text: what the agent is doing, set beside its name. When the words change they swap
 * on their own timing rather than cutting. The old text leaves in 90ms (up 3px, a 2px blur) and the
 * new text arrives 90ms later over 180ms, so no frame holds both. The outgoing text stays in the
 * DOM until its animation ends. Reduced motion and performance mode switch at once, with no blur.
 */
export interface MetaParts {
  /** A tool's name, set in primary text. */
  name?: string;
  /** What the tool is doing, or the status word or session kind. */
  text: string;
}

interface MetaSwapProps extends MetaParts {
  /** Classes for the whole meta, e.g. the truncation and colour of the row. */
  className?: string;
}

/** Longer than the swap itself, so a swap whose animation never runs does not leave the old text behind. */
const SWAP_CLEANUP_MS = 400;

function metaDiffers(a: MetaParts, b: MetaParts): boolean {
  return a.name !== b.name || a.text !== b.text;
}

function motionIsOff(): boolean {
  if (isPerformanceModePreferenceEnabled()) return true;
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function Parts({ name, text }: MetaParts) {
  return (
    <>
      {name && <span className="text-foreground">{name}</span>}
      {name && text ? ' ' : null}
      {text}
    </>
  );
}

export function MetaSwap({ name, text, className }: MetaSwapProps) {
  // What shows now, what is leaving, and how many swaps happened (a new swap restarts the animations).
  // Derived while rendering: a change of words is one render, with nothing to catch up in an effect.
  const [current, setCurrent] = useState<MetaParts>({ name, text });
  const [leaving, setLeaving] = useState<MetaParts | null>(null);
  const [swaps, setSwaps] = useState(0);
  if (metaDiffers(current, { name, text })) {
    setLeaving(motionIsOff() ? null : current);
    setCurrent({ name, text });
    setSwaps((n) => n + 1);
  }

  // The animation's end clears the old text; the timer covers a swap whose animation never ran.
  useEffect(() => {
    if (!leaving) return;
    const timer = setTimeout(() => setLeaving(null), SWAP_CLEANUP_MS);
    return () => clearTimeout(timer);
  }, [leaving, swaps]);

  return (
    <span className={cn('meta-swap', className)}>
      {leaving && (
        <span
          key={`out-${swaps}`}
          aria-hidden="true"
          className="meta-swap-line meta-swap-out"
          onAnimationEnd={() => setLeaving(null)}
        >
          <Parts {...leaving} />
        </span>
      )}
      <span
        key={`in-${swaps}`}
        className={cn('meta-swap-line', swaps > 0 && 'meta-swap-in')}
      >
        <Parts name={current.name} text={current.text} />
      </span>
    </span>
  );
}
