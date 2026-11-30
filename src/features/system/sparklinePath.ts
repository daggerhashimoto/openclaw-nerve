/** The geometry of the host's sparklines, apart from the component so it can be tested alone. */

export interface SparkPoint {
  t: number;
  v: number | null;
}

interface PathOptions {
  /** The right edge of the axis: the newest point. */
  end: number;
  /** The left edge of the axis. */
  start: number;
  /** The value at the top of the box. */
  max: number;
  /** A longer pause between two points breaks the line instead of joining them. */
  gapMs: number;
  width: number;
  height: number;
}

/**
 * The path of a series. A missing value or a long pause starts a new stroke, so a
 * stretch where nobody was reading shows as a gap, never as a straight line across it.
 */
export function sparklinePath(points: SparkPoint[], { start, end, max, gapMs, width, height }: PathOptions): string {
  const span = Math.max(1, end - start);
  const top = 1;
  const usable = height - 2;
  let d = '';
  let previous: SparkPoint | null = null;
  for (const point of points) {
    if (point.v === null || point.t < start) {
      previous = null;
      continue;
    }
    const x = ((point.t - start) / span) * width;
    const y = top + usable - Math.min(1, Math.max(0, point.v / max)) * usable;
    const continues = previous !== null && point.t - previous.t <= gapMs;
    d += continues ? ` L${x.toFixed(2)} ${y.toFixed(2)}` : `${d ? ' ' : ''}M${x.toFixed(2)} ${y.toFixed(2)}`;
    previous = point;
  }
  return d;
}


/** What the history spans, in minutes, for the label: `4 min`. */
export function spanLabel(points: SparkPoint[], windowMs: number): string {
  const known = points.filter((p) => p.v !== null);
  if (known.length < 2) return '';
  const span = Math.min(windowMs, known[known.length - 1]!.t - known[0]!.t);
  const minutes = Math.max(1, Math.round(span / 60_000));
  return `${minutes} min`;
}
