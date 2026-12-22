import { effortHeight } from './settings';

/** The height of each step in px. A bar is 3px wide with 1px between, so eight fit in 31px. */
const STEPS = [2, 4, 5, 7, 8, 10, 11, 13];

interface EffortBarsProps {
  effort: string | null;
  /** What the model offers: the bars go as high as its highest effort. */
  levels: readonly string[] | undefined;
}

/**
 * An effort as rising steps, in the colour of the text beside it: filled up to the effort, faint
 * for the ones above it that the model still has. The word beside it says the same.
 */
export function EffortBars({ effort, levels }: EffortBarsProps) {
  const at = effortHeight(effort);
  const top = Math.max(at, ...(levels ?? []).map(effortHeight));
  if (top === 0) return null;
  return (
    <svg className="shrink-0" width={31} height={13} aria-hidden="true" shapeRendering="crispEdges">
      {STEPS.slice(0, top).map((height, index) => (
        <rect key={height} className={index < at ? 'fill-current' : 'fill-pane-edge'} x={index * 4} y={13 - height} width={3} height={height} />
      ))}
    </svg>
  );
}
