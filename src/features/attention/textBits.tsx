/** Small pieces of text the parts of the Desk share. */

import { useState, type CSSProperties } from 'react';
import { isPerformanceModePreferenceEnabled } from '@/lib/performanceMode';
import { cn } from '@/lib/utils';

/** It came in while the Desk was open. Quiet: orange is for what waits. */
export function NewTag() {
  return <span className="type-mono">New</span>;
}

/** One pass of the shimmer's light, in ms (the animation in index.css); placeholders share its clock. */
const SHIMMER_MS = 2000;

/**
 * The lines a summary will fill while it is written: quiet bars in the text's own line height, so
 * the text lands without moving anything, lit by a slow band of light. Every placeholder joins one
 * clock, so the light crosses the page as one pass. Still under reduced motion and in performance
 * mode. Decorative: callers that matter say "Summarizing..." to assistive tech.
 */
export function SummaryShimmer({ widths, className }: { widths: readonly string[]; className?: string }) {
  // Joined once, on the page's clock; a later render must not restart the pass.
  const [phase] = useState(() => -(Date.now() % SHIMMER_MS));
  return (
    <span
      aria-hidden="true"
      data-testid="summary-shimmer"
      className={cn('summary-shimmer', isPerformanceModePreferenceEnabled() && 'summary-shimmer-still', className)}
      style={{ '--shimmer-phase': `${phase}ms` } as CSSProperties}
    >
      {widths.map((width, index) => (
        <span key={index} className="summary-shimmer-line"><span style={{ width }} /></span>
      ))}
    </span>
  );
}
