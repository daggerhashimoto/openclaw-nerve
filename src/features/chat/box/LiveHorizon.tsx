import { memo, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { useStill } from '@/lib/motion';

/** Columns stand 14 apart, from the middle outward, so a column keeps its place when the chat gets wider. */
const PITCH = 14;
const RHYTHMS = ['horizon-a', 'horizon-b', 'horizon-c', 'horizon-d'];
/** The first drawing, before the chat was measured. */
const FIRST = 96;

const columns = new Map<number, CSSProperties>();

/** The same horizon on every load: each column has a rhythm, a length and a start of its own. */
function column(place: number): CSSProperties {
  let style = columns.get(place);
  if (!style) {
    const part = (seed: number) => {
      const x = Math.sin((place + 1000.5) * seed) * 10_000;
      return x - Math.floor(x);
    };
    style = {
      left: `calc(50% + ${place * PITCH} * var(--u))`,
      animationName: RHYTHMS[Math.floor(part(12.9898) * RHYTHMS.length)],
      // Ten steps in 5 to 8 seconds, all on tenths of a second: many columns change in one drawing
      animationDuration: `${5 + Math.floor(part(78.233) * 4)}s`,
      animationDelay: `${(-Math.floor(part(37.719) * 80) / 10).toFixed(1)}s`,
    };
    columns.set(place, style);
  }
  return style;
}

/**
 * The live horizon: segmented bars that rise from the floor of the chat, over its whole width, behind the box and
 * the words, while the agent works. Decoration: gone when nothing may move.
 */
export const LiveHorizon = memo(function LiveHorizon({ performanceMode = false }: { performanceMode?: boolean }) {
  const still = useStill();
  const off = still || performanceMode;
  const layer = useRef<HTMLDivElement>(null);
  const [count, setCount] = useState(FIRST);
  useLayoutEffect(() => {
    const element = layer.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const width = element.getBoundingClientRect().width;
      const pitch = (PITCH / 15) * (parseFloat(getComputedStyle(document.documentElement).fontSize) || 15);
      // By twenties, so a drag at the edge of the column does not draw it anew at every step
      if (width > 0) setCount(Math.ceil(width / pitch / 20) * 20 + 2);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [off]);
  if (off) return null;
  return (
    <div ref={layer} className="live-horizon" aria-hidden="true" data-testid="live-horizon">
      {Array.from({ length: count }, (_, index) => index - count / 2).map((place) => <i key={place} style={column(place)} />)}
    </div>
  );
});
