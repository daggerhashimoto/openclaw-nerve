/** A static sparkline for the host's history: one inline SVG, no chart library, nothing animated. */

import { sparklinePath, type SparkPoint } from './sparklinePath';

export interface SparkSeries {
  points: SparkPoint[];
  /** Stroke colour as a class, e.g. `text-foreground`. */
  className: string;
}

interface SparklineProps {
  series: SparkSeries[];
  /** Fixed ceiling (100 for a percent), or `undefined` to fit the data. */
  max?: number;
  windowMs: number;
  gapMs: number;
  label: string;
  /** Height as a class; the line keeps a 1px stroke at any size. */
  heightClass?: string;
}

const WIDTH = 100;
const HEIGHT = 20;
/** Never stretch less than this much history across the box, so one new point is not a full-width line. */
const MIN_SPAN_MS = 30_000;

export function Sparkline({ series, max, windowMs, gapMs, label, heightClass = 'h-5' }: SparklineProps) {
  const all = series.flatMap((s) => s.points).filter((p) => p.v !== null);
  if (all.length < 2) return <span className={`block ${heightClass}`} aria-hidden="true" />;
  const end = Math.max(...all.map((p) => p.t));
  const first = Math.min(...all.map((p) => p.t));
  const start = Math.max(end - windowMs, Math.min(first, end - MIN_SPAN_MS));
  const ceiling = max ?? Math.max(1, ...all.map((p) => p.v!)) * 1.1;
  return (
    <svg
      viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
      preserveAspectRatio="none"
      role="img"
      aria-label={label}
      className={`block w-full overflow-visible ${heightClass}`}
    >
      <line x1="0" y1={HEIGHT - 0.5} x2={WIDTH} y2={HEIGHT - 0.5} className="stroke-border" strokeWidth="1" vectorEffect="non-scaling-stroke" />
      {series.map((s, i) => (
        <path
          key={i}
          d={sparklinePath(s.points, { start, end, max: ceiling, gapMs, width: WIDTH, height: HEIGHT })}
          fill="none"
          stroke="currentColor"
          strokeWidth="1"
          strokeLinecap="round"
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
          className={s.className}
        />
      ))}
    </svg>
  );
}
