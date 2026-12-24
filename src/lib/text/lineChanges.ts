/**
 * What an editor says about changes: the blue bars beside its lines, "3 lines changed", and the few
 * lines that the notice shows when a file changed underneath, with only the new words lit.
 *
 * It compares and counts. Putting versions together is `mergeText.ts`, and a full diff is `DiffView`.
 */

import { hunksOf, splitLines, type Hunk } from './lineDiff';
import { mergeTexts } from './mergeText';

export interface LineChanges {
  /** Lines of the text as it is now that are new or changed, counted from 1. */
  lines: number[];
  /** Lines after which something was taken out, 0 for the top of the text. */
  gaps: number[];
  /** How many lines changed. A line that was replaced counts once, and one that was taken out counts too. */
  count: number;
}

const words = (text: string) => splitLines(text).map((line) => line.text);

export function changedLines(opened: string, now: string): LineChanges {
  const changes: LineChanges = { lines: [], gaps: [], count: 0 };
  for (const { from, fromEnd, to, toEnd } of hunksOf(words(opened), words(now))) {
    for (let line = to; line < toEnd; line++) changes.lines.push(line + 1);
    if (to === toEnd) changes.gaps.push(to);
    changes.count += Math.max(fromEnd - from, toEnd - to);
  }
  return changes;
}

/** "3 lines changed". Empty when none did. */
export function linesChanged(count: number): string {
  return count === 0 ? '' : `${count} ${count === 1 ? 'line' : 'lines'} changed`;
}

// ─── The notice ───

export interface LinePart {
  text: string;
  isNew: boolean;
}

export interface NoticeLine {
  /**
   * The number it gets when both changes are kept, or the one it has on disk when they clash. A line
   * that was taken out has the number it had in the opened text.
   */
  number: number;
  removed: boolean;
  parts: LinePart[];
}

export interface ChangeNotice {
  /** Whether both versions touched the same lines, so that they cannot be put together. */
  clash: boolean;
  lines: NoticeLine[];
  /** How many more lines changed on disk than are listed. */
  more: number;
}

const TOKENS = /\s+|[\p{L}\p{N}\p{M}_]+|[^\s\p{L}\p{N}\p{M}_]/gu;
const isWord = (token: string) => /[\p{L}\p{N}]/u.test(token);

/** A line in parts, with the words that the older one does not have marked. */
export function newWords(before: string, after: string): LinePart[] {
  const older = before.match(TOKENS) ?? [];
  const newer = after.match(TOKENS) ?? [];
  const lit = newer.map(() => false);
  for (const { to, toEnd } of hunksOf(older, newer)) lit.fill(true, to, toEnd);

  // A space or one short word between new words belongs to them: "short and warm" is one change.
  for (let i = 0; i < lit.length; i++) {
    if (lit[i] || !lit[i - 1]) continue;
    let end = i;
    while (end < lit.length && !lit[end]) end++;
    const gap = newer.slice(i, end);
    const between = gap.filter(isWord);
    const bridges = end < lit.length && gap.every((token) => isWord(token) || /^\s+$/.test(token))
      && (between.length === 0 || (between.length === 1 && between[0].length <= 3));
    if (bridges) lit.fill(true, i, end);
    i = end;
  }

  const parts: LinePart[] = [];
  newer.forEach((text, i) => {
    const last = parts[parts.length - 1];
    if (last?.isNew === lit[i]) last.text += text;
    else parts.push({ text, isNew: lit[i] });
  });
  // The words are what is new. The signs around them are lit only when no word is.
  const anyWord = parts.some((part) => part.isNew && isWord(part.text));
  const around = anyWord ? /^([^\p{L}\p{N}]*)([\s\S]*?)([^\p{L}\p{N}]*)$/u : /^(\s*)([\s\S]*?)(\s*)$/;
  const out: LinePart[] = [];
  const add = (text: string, isNew: boolean) => {
    const last = out[out.length - 1];
    if (text === '') return;
    if (last?.isNew === isNew) last.text += text;
    else out.push({ text, isNew });
  };
  for (const part of parts) {
    const [, lead, middle, trail] = (part.isNew ? around.exec(part.text) : null) ?? ['', part.text, '', ''];
    add(lead, false);
    add(middle, true);
    add(trail, false);
  }
  return out;
}

/** How much two lines have in common, from 0 to 1. */
function likeness(a: string, b: string): number {
  const older = a.match(TOKENS)?.filter(isWord) ?? [];
  const newer = b.match(TOKENS)?.filter(isWord) ?? [];
  if (older.length + newer.length === 0) return 0;
  const changed = hunksOf(older, newer).reduce((sum, hunk) => sum + hunk.toEnd - hunk.to, 0);
  return (2 * (newer.length - changed)) / (older.length + newer.length);
}

/** The lines of one change as the notice shows them, each beside the line it came from. */
function noticeLines(hunk: Hunk, opened: readonly string[], disk: readonly string[]): NoticeLine[] {
  const older = opened.slice(hunk.from, hunk.fromEnd);
  const newer = disk.slice(hunk.to, hunk.toEnd);
  const lines: NoticeLine[] = [];
  let next = 0;
  newer.forEach((text, i) => {
    let match = older.length === newer.length ? i : -1;
    for (let j = next; match < 0 && j < older.length; j++) if (likeness(older[j], text) >= 0.5) match = j;
    if (match >= 0) next = match + 1;
    const parts = match >= 0 ? newWords(older[match], text) : text === '' ? [] : [{ text, isNew: true }];
    lines.push({ number: hunk.to + i + 1, removed: false, parts });
  });
  if (newer.length === 0) {
    older.forEach((text, i) => lines.push({ number: hunk.from + i + 1, removed: true, parts: text === '' ? [] : [{ text, isNew: false }] }));
  }
  return lines;
}

/** Where the lines of one text stand in another that has them all, by their numbers. */
function numbersIn(from: readonly string[], to: readonly string[]): (number: number) => number {
  const hunks = hunksOf(from, to);
  return (number) => {
    const before = hunks.filter((hunk) => hunk.fromEnd < number).at(-1);
    return before ? number - before.fromEnd + before.toEnd : number;
  };
}

/**
 * What the notice says when a file changed while someone was typing: whether both changes can be kept,
 * and a few of the lines that changed on disk. Lines that both touched come first.
 */
export function changeNotice(opened: string, mine: string, disk: string, limit = 4): ChangeNotice {
  const merge = mergeTexts(opened, mine, disk);
  const before = words(opened);
  const now = words(disk);
  const met = new Set(merge.clash ? merge.disk.map((hunk) => hunk.from) : []);
  const all = hunksOf(before, now).flatMap((hunk) => noticeLines(hunk, before, now).map((line) => ({ line, met: met.has(hunk.from) })));
  // An empty line tells nobody anything, unless there is nothing else.
  const telling = all.filter(({ line }) => line.parts.some((part) => part.text.trim() !== ''));
  const shown = (telling.length > 0 ? telling : all).sort((a, b) => Number(b.met) - Number(a.met)).slice(0, limit);
  // Somebody who types counts the lines in the editor, where their own are in already
  const numberOf = merge.clash ? (number: number) => number : numbersIn(now, words(merge.text));
  return {
    clash: merge.clash,
    lines: shown.map(({ line }) => (line.removed ? line : { ...line, number: numberOf(line.number) })).sort((a, b) => a.number - b.number),
    more: Math.max(0, (telling.length > 0 ? telling.length : all.length) - shown.length),
  };
}
