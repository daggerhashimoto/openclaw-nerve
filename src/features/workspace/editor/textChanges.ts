/**
 * How one text becomes another in an open editor: only the lines that differ are replaced, so the
 * cursor, the selection and the place on screen stay where they are. And where a place in one version
 * of a text stands in another. Both take texts with plain `\n` line ends.
 */

import { hunksOf } from '@/lib/text/lineDiff';

export interface TextChange {
  from: number;
  to: number;
  insert: string;
}

/** Where each line begins, and after them the length the text would have with one more line break. */
function lineStarts(lines: readonly string[]): number[] {
  const starts = [0];
  for (const line of lines) starts.push(starts[starts.length - 1] + line.length + 1);
  return starts;
}

export function textChanges(before: string, after: string): TextChange[] {
  if (before === after) return [];
  const older = before.split('\n');
  const newer = after.split('\n');
  const starts = lineStarts(older);
  return hunksOf(older, newer).map(({ from, fromEnd, to, toEnd }) => {
    const lines = newer.slice(to, toEnd);
    if (fromEnd < older.length) return { from: starts[from], to: starts[fromEnd], insert: lines.map((line) => `${line}\n`).join('') };
    // The last line has no line break of its own: the one before it comes or goes with it
    if (from === 0) return { from: 0, to: before.length, insert: after };
    return { from: starts[from] - 1, to: before.length, insert: lines.map((line) => `\n${line}`).join('') };
  });
}

/** Where the line that `offset` is on begins in another version of the text, or the nearest line that is left. */
export function placeIn(before: string, after: string, offset: number): number {
  const older = before.split('\n');
  const newer = after.split('\n');
  const line = before.slice(0, offset).split('\n').length - 1;
  let place = line;
  for (const { from, fromEnd, to, toEnd } of hunksOf(older, newer)) {
    if (from > line) break;
    place = line < fromEnd ? Math.min(to + line - from, Math.max(to, toEnd - 1)) : toEnd + line - fromEnd;
  }
  return Math.min(lineStarts(newer)[Math.min(place, newer.length - 1)], after.length);
}
