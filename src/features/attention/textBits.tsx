/** Small text pieces shared by the board's rows, the plate and the Today digest. */

import { Fragment, useState, type CSSProperties, type ReactNode } from 'react';
import { nameHueStyle } from '@/lib/agentColors';
import { isPerformanceModePreferenceEnabled } from '@/lib/performanceMode';
import { cn } from '@/lib/utils';

const CLOCK = /(\b\d{1,2}:\d{2}\b)/;

/** Running text with every HH:MM set in monospace. */
export function Clocked({ text }: { text: string }) {
  return (
    <>
      {text.split(CLOCK).map((part, index) => (
        index % 2 === 1
          ? <span key={index} className="font-mono tabular">{part}</span>
          : <Fragment key={index}>{part}</Fragment>
      ))}
    </>
  );
}

/** A reason line with the owner's name in its family hue and clock times in monospace. */
export function ReasonText({ text, ownerName, hue }: { text: string; ownerName?: string; hue?: string }) {
  const at = ownerName ? text.indexOf(ownerName) : -1;
  if (!ownerName || at < 0) return <Clocked text={text} />;
  return (
    <>
      <Clocked text={text.slice(0, at)} />
      <span className={cn('font-display font-semibold', hue ? 'name-hued' : 'text-foreground')} style={nameHueStyle(hue)}>
        {ownerName}
      </span>
      <Clocked text={text.slice(at + ownerName.length)} />
    </>
  );
}

/** Arrived since the board was ranked. Quiet mono: cantaloupe is for what waits on the operator. */
export function NewTag() {
  return <span className="shrink-0 font-mono text-[0.8rem] text-muted-foreground">New</span>;
}

/**
 * Counts in a row that wraps between items, never inside one, with a dot between them. Each
 * item carries its dot in front, and the row sits one dot's width to the left behind a sideways
 * clip, so whichever item starts a line hides its dot: no line starts or ends on a dot. The
 * clip keeps a few pixels to the left so a focus ring on the first item still shows.
 */
export function DotRow({ items, className }: { items: { key: string; node: ReactNode }[]; className?: string }) {
  return (
    <span className={cn('-ml-1 block overflow-x-clip pl-1', className)}>
      <span className="-ml-[1.5em] flex flex-wrap items-baseline">
        {items.map(({ key, node }) => (
          <span key={key} className="inline-flex items-baseline whitespace-nowrap">
            <span aria-hidden="true" className="inline-block w-[1.5em] shrink-0 text-center font-normal text-muted-foreground">·</span>
            {node}
          </span>
        ))}
      </span>
    </span>
  );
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
