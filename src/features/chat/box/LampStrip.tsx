import { memo, type CSSProperties } from 'react';
import { useStill } from '@/lib/motion';

/** As many columns as the widest box holds: they stand 8 apart. */
const COLUMNS = 105;
const RHYTHMS = ['lamps-a', 'lamps-b', 'lamps-c', 'lamps-b'];

/** The same strip on every load: each column has a rhythm, a length and a start of its own. */
const LAMPS: CSSProperties[] = Array.from({ length: COLUMNS }, (_, index) => {
  const part = (seed: number) => {
    const x = Math.sin((index + 1) * seed) * 10_000;
    return x - Math.floor(x);
  };
  return {
    left: `calc(${index * 8} * var(--u))`,
    animationName: RHYTHMS[Math.floor(part(12.9898) * RHYTHMS.length)],
    animationDuration: `${(2.6 + part(78.233) * 3).toFixed(2)}s`,
    animationDelay: `${(-part(37.719) * 6).toFixed(2)}s`,
  };
});

/** Small lamps that move above the box while the agent works. Decoration: gone when nothing may move. */
export const LampStrip = memo(function LampStrip({ performanceMode = false }: { performanceMode?: boolean }) {
  const still = useStill();
  if (still || performanceMode) return null;
  return (
    <div className="lamp-strip" aria-hidden="true" data-testid="lamp-strip">
      {LAMPS.map((style, index) => <i key={index} style={style} />)}
    </div>
  );
});
