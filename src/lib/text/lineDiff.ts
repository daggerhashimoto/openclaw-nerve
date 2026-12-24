/**
 * Which lines two texts share, for the merge and for the marks beside an editor.
 *
 * Lines are compared by their words. How a line ends is kept beside them, so a file with Windows line
 * ends is not a file in which every line changed. Lines are counted as an editor counts them: a text
 * that ends with a line break has an empty last line.
 *
 * It finds the differences and does not draw them; `DiffView` and `FileChanges` do that.
 */

import diff from 'diff-sequences';

export interface TextLine {
  text: string;
  /** Whether it ends with `\r\n`. Null for the last line, which has no line break. */
  cr: boolean | null;
}

/** Lines `from` up to `fromEnd` of the older text became lines `to` up to `toEnd` of the newer one. Counted from 0. */
export interface Hunk {
  from: number;
  fromEnd: number;
  to: number;
  toEnd: number;
}

/** Beyond this many lines a line-by-line answer takes too long while someone types. */
const MOST_LINES = 6000;

export function splitLines(text: string): TextLine[] {
  const parts = text.split('\n');
  return parts.map((part, i) => {
    if (i === parts.length - 1) return { text: part, cr: null };
    return part.endsWith('\r') ? { text: part.slice(0, -1), cr: true } : { text: part, cr: false };
  });
}

export function joinLines(lines: readonly TextLine[], fallback: boolean): string {
  return lines.map((line, i) => (i === lines.length - 1 ? line.text : `${line.text}${line.cr ?? fallback ? '\r\n' : '\n'}`)).join('');
}

/** What changed from one list to another, in order. Hunks never touch: there is something shared between any two. */
export function hunksOf(before: readonly string[], after: readonly string[]): Hunk[] {
  const shorter = Math.min(before.length, after.length);
  let head = 0;
  while (head < shorter && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < shorter - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  const fromEnd = before.length - tail;
  const toEnd = after.length - tail;

  const hunks: Hunk[] = [];
  let from = head;
  let to = head;
  const upTo = (nextFrom: number, nextTo: number) => {
    if (nextFrom > from || nextTo > to) hunks.push({ from, fromEnd: nextFrom, to, toEnd: nextTo });
  };
  if (fromEnd - head + toEnd - head <= MOST_LINES) {
    diff(fromEnd - head, toEnd - head, (i, j) => before[head + i] === after[head + j], (count, i, j) => {
      upTo(head + i, head + j);
      from = head + i + count;
      to = head + j + count;
    });
  }
  upTo(fromEnd, toEnd);
  return hunks;
}

/**
 * Gives a text from an editor the line ends of the text that was opened. Editors keep only `\n`, so
 * without this a save would change every line of a file with Windows line ends. A lone `\r` stays in the
 * text of an editor and needs no help.
 */
export function keepLineEnds(opened: string, edited: string): string {
  if (!opened.includes('\r\n')) return edited;
  const before = splitLines(opened);
  // There only `\n` ends a line. A `\r` before one is a character of the line, as in a file with `\r\r\n`.
  const after = edited.split('\n');
  const hunks = hunksOf(before.map((line) => line.text), after);
  const lines: TextLine[] = [];
  let from = 0;
  let cr = before[0].cr ?? true;
  const add = (text: string, end: boolean | null) => {
    cr = end ?? cr;
    lines.push({ text, cr });
  };
  for (const hunk of [...hunks, { from: before.length, fromEnd: before.length, to: after.length, toEnd: after.length }]) {
    for (; from < hunk.from; from++) add(before[from].text, before[from].cr);
    // A new line ends like the one it stands in for, or like the one above it.
    for (let to = hunk.to; to < hunk.toEnd; to++) add(after[to], before[Math.min(from + to - hunk.to, hunk.fromEnd - 1)]?.cr ?? null);
    from = hunk.fromEnd;
  }
  return joinLines(lines, cr);
}
