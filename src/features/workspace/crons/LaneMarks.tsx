import type { CSSProperties } from 'react';
import { CELLS, type LaneMark } from './cronDay';

/** Without the empty pixel after the last cell: where a cell is no whole number of pixels, a sliver of the next one would show there. */
const wide = (cells: number) => `calc(var(--cell) * ${cells} - 1px)`;
const cells = (at: number, size: number): CSSProperties => ({ left: `calc(var(--cell) * ${at})`, width: wide(size) });

/** The marks of a lane, over its empty cells. Those stop at `until`, where a time ends the lane. */
export function LaneMarks({ marks, until = CELLS }: { marks: readonly LaneMark[]; until?: number }) {
  return (
    <>
      <i className="cron-cells" style={{ width: wide(until) }} />
      {marks.map(({ mark, at, size }) => <i key={at} className="cron-mark" data-mark={mark} style={cells(at, size)} />)}
    </>
  );
}
