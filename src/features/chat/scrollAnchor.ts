/**
 * Keeping the reading position while rows appear above it.
 *
 * Older messages arrive above what the reader is looking at (a page lands, the
 * rows buffered above are shown, the turn at the top is processed again, an image
 * in a new row loads). The scroll position is a distance from the top, so any of
 * these would move what is read. Instead of measuring the whole list, the first row
 * in view is remembered with where it stood, and after the list changes the view is
 * moved until that row stands there again.
 *
 * Pure: positions go in, a distance to scroll comes out. The panel reads the layout.
 */

/** A row and where its top was, in pixels from the top of the scrolling area. */
export interface AnchorRow {
  key: string;
  top: number;
}

/**
 * The row to hold still and a few that follow it. When the first is gone (its turn
 * was processed again and its rows changed) the next stands in for it.
 */
export interface ScrollAnchor {
  rows: AnchorRow[];
}

/** How many rows are remembered: the first in view and the ones that could stand in for it. */
const REMEMBERED_ROWS = 4;

/**
 * Index of the first row that ends below `edge` (the top of the scrolling area, 0):
 * the first row any part of which is in view. Rows go from top to bottom, so this
 * is a binary search. -1 when every row ends above the edge.
 */
export function firstVisibleIndex(count: number, bottomOf: (index: number) => number, edge = 0): number {
  let low = 0;
  let high = count;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (bottomOf(middle) > edge) high = middle;
    else low = middle + 1;
  }
  return low < count ? low : -1;
}

/** The anchor for rows in view, from the first to hold still on. Null when there are none. */
export function anchorOf(rows: readonly AnchorRow[]): ScrollAnchor | null {
  if (rows.length === 0) return null;
  return { rows: rows.slice(0, REMEMBERED_ROWS).map(({ key, top }) => ({ key, top })) };
}

/**
 * How far to scroll for the anchor to stand where it did: positive moves the view
 * down. `topOf` gives the row's top now, or null when it is not on the page. The
 * first remembered row still there is the one held; none there means nothing to hold.
 */
export function anchorShift(anchor: ScrollAnchor, topOf: (key: string) => number | null): number {
  for (const row of anchor.rows) {
    const top = topOf(row.key);
    if (top !== null) return top - row.top;
  }
  return 0;
}
