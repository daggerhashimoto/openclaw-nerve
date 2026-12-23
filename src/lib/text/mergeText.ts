/**
 * Puts two changed versions of one text together, line by line: the text that was opened, the one being
 * typed, and the one on disk now.
 *
 * It merges only when nobody can lose anything by it: both versions may change, add and remove lines,
 * but not the same ones. Two lines added at the same place count as the same, since nothing says which
 * goes first. Otherwise there is no merged text, and the reader has to choose.
 *
 * It does not save or show anything. What the notice above the editor lists comes from `lineChanges.ts`.
 * Text from an editor has to go through `keepLineEnds` first, or its lost `\r` count as changes.
 */

import { hunksOf, joinLines, splitLines, type Hunk, type TextLine } from './lineDiff';

/** With a clash there is no text. `disk` is then what changed on disk where the typed version changed as well. */
export type Merge =
  | { clash: false; text: string }
  | { clash: true; disk: Hunk[] };

/** Whether both hunks changed the same lines of the opened text, or added lines at the same place. */
function meet(a: Hunk, b: Hunk): boolean {
  const adds = [a, b].filter((hunk) => hunk.from === hunk.fromEnd);
  if (adds.length === 2) return a.from === b.from;
  // Lines added right before or after changed ones are other lines; in the middle of them they are not.
  if (adds.length === 1) return Math.min(a.from, b.from) < adds[0].from && adds[0].from < Math.max(a.fromEnd, b.fromEnd);
  return Math.max(a.from, b.from) < Math.min(a.fromEnd, b.fromEnd);
}

/** The end of a line that all three versions have: a change to it wins over no change. */
function lineEnd(opened: boolean | null, mine: boolean | null, disk: boolean | null): boolean | null {
  if (mine === null || mine === opened) return disk ?? mine ?? opened;
  if (disk === null || disk === opened) return mine;
  return mine || disk;
}

export function mergeTexts(opened: string, mine: string, disk: string): Merge {
  const base = splitLines(opened);
  const sides = [splitLines(mine), splitLines(disk)] as const;
  const words = (lines: readonly TextLine[]) => lines.map((line) => line.text);
  const [mineHunks, diskHunks] = sides.map((side) => hunksOf(words(base), words(side)));

  const sameChange = (a: Hunk, b: Hunk) => a.from === b.from && a.fromEnd === b.fromEnd && a.toEnd - a.to === b.toEnd - b.to
    && sides[0].slice(a.to, a.toEnd).every((line, i) => line.text === sides[1][b.to + i].text);
  const clashes = new Set<Hunk>();
  const twice = new Set<Hunk>();
  // Both lists are in order, so each hunk only has to be held against the few that can meet it.
  for (let i = 0, j = 0; i < mineHunks.length && j < diskHunks.length;) {
    const a = mineHunks[i];
    const b = diskHunks[j];
    if (meet(a, b)) (sameChange(a, b) ? twice : clashes).add(b);
    if (a.fromEnd < b.fromEnd || (a.fromEnd === b.fromEnd && a.from <= b.from)) i++;
    else j++;
  }
  if (clashes.size > 0) return { clash: true, disk: [...clashes] };

  const changes = [
    ...mineHunks.map((hunk) => ({ hunk, side: 0 as const })),
    ...diskHunks.filter((hunk) => !twice.has(hunk)).map((hunk) => ({ hunk, side: 1 as const })),
  ].sort((a, b) => a.hunk.from - b.hunk.from || a.hunk.fromEnd - b.hunk.fromEnd);
  const lines: TextLine[] = [];
  // Where the next shared line stands in each version, as a distance from its place in the opened text.
  const ahead = [0, 0];
  let from = 0;
  const shareUpTo = (end: number) => {
    for (; from < end; from++) {
      lines.push({ text: base[from].text, cr: lineEnd(base[from].cr, sides[0][from + ahead[0]].cr, sides[1][from + ahead[1]].cr) });
    }
  };
  for (const { hunk, side } of changes) {
    shareUpTo(hunk.from);
    lines.push(...sides[side].slice(hunk.to, hunk.toEnd));
    from = hunk.fromEnd;
    const grown = hunk.toEnd - hunk.to - (hunk.fromEnd - hunk.from);
    ahead[side] += grown;
    // Both made this change, so the lines after it have moved on disk as well.
    if (side === 0 && [...twice].some((other) => sameChange(hunk, other))) ahead[1] += grown;
  }
  shareUpTo(base.length);
  return { clash: false, text: joinLines(lines, opened.includes('\r\n') || mine.includes('\r\n') || disk.includes('\r\n')) };
}
