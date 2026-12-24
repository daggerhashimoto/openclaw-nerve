/** Small rules for showing the Markdown of a note. The renderer itself is `NotesMarkdown.tsx`. */

import { findWords } from './notesSearch';

/** Signs that Markdown may read as something else than letters. A line without any is shown as it is. */
const SIGNS = /[\\`*_~[\]<>&]|:\/\/|www\.|@/;

export function isPlain(text: string): boolean {
  return !SIGNS.test(text);
}

/**
 * The words of a line as Markdown that stays one line: "1984. A year" is a sentence here and no list. Only
 * its start can turn it into a block, since a line has no line breaks.
 */
export function asOneLine(text: string): string {
  return text.replace(/^(\d{1,9})([.)])(?=\s|$)/, '$1\\$2').replace(/^(?=(?:[-+*]|#{1,6})(?:\s|$)|>|~~~|```[^`]*$)/, '\\');
}

export interface Piece {
  text: string;
  marked: boolean;
}

/** A text as it is shown, cut where the searched words begin and end. */
export function piecesOf(text: string, words: readonly string[]): Piece[] {
  const places = words.flatMap((word) => findWords(text, [word]) ?? []).sort((a, b) => a.start - b.start || b.end - a.end);
  const pieces: Piece[] = [];
  let at = 0;
  for (const { start, end } of places) {
    if (end <= at) continue;
    const from = Math.max(start, at);
    if (from > at) pieces.push({ text: text.slice(at, from), marked: false });
    // Two words that touch or overlap are one mark
    const last = pieces[pieces.length - 1];
    if (last?.marked) last.text += text.slice(from, end);
    else pieces.push({ text: text.slice(from, end), marked: true });
    at = end;
  }
  if (at < text.length || pieces.length === 0) pieces.push({ text: text.slice(at), marked: false });
  return pieces;
}
