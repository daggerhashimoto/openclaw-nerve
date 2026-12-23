/**
 * Finds words in the lines of a notes file, and says where they stand so that the page can mark them.
 *
 * It searches what people see. The marks of Markdown and the address behind a link are left out, so
 * `**Launch** week` is found as "launch week" and a link only by its words. Upper case and accents do
 * not matter: "solen" finds "Şölen". A line matches when every word of the search is in it.
 *
 * It searches files that are already here. What the headline says about the result is in
 * `memoryWords.ts`.
 */

import { isNote, type NotesFile, type NotesLine, type NotesSection, type SourceRange } from './notesFile';

/** A text to search in, and where each of its characters starts and ends in the source. */
interface Readable {
  text: string;
  starts: number[];
  ends: number[];
}

/** One character as it is compared. It may become more than one, or none. */
function plain(char: string): string {
  if (char < '\u0080') return char.toLowerCase();
  return char.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\p{M}/gu, '').replace('ı', 'i');
}

/** The words of a search. */
export function searchWords(query: string): string[] {
  return [...new Set(query.split(/\s+/).map((word) => [...word].map(plain).join('')).filter(Boolean))];
}

const MARK = /[\\`[\]!<*_~]/;

/** Goes through Markdown and keeps what is shown, without its marks. */
function readable(markdown: string, verbatim: boolean): Readable {
  const starts: number[] = [];
  const ends: number[] = [];
  let text = '';
  /** Keeps the characters of a stretch, and says where the next one starts. */
  const keep = (from: number, to: number) => {
    let i = from;
    while (i < to) {
      const char = String.fromCodePoint(markdown.codePointAt(i) ?? 0);
      const kept = plain(char);
      i += char.length;
      for (let k = 0; k < kept.length; k++) {
        starts.push(i - char.length);
        ends.push(i);
      }
      // An accent written on its own belongs to the letter before it.
      if (kept === '' && ends.length > 0) ends[ends.length - 1] = i;
      text += kept;
    }
    return i;
  };
  const spaced = (char: string | undefined) => char === undefined || /\s/.test(char);
  const wordy = (char: string | undefined) => char !== undefined && /[\p{L}\p{N}]/u.test(char);
  let i = verbatim ? keep(0, markdown.length) : 0;
  while (i < markdown.length) {
    const char = markdown[i];
    if (!MARK.test(char)) {
      i = keep(i, i + 1);
      continue;
    }
    const rest = markdown.slice(i, i + 2000);
    if (char === '\\' && /^\\[!-/:-@[-`{-~]/.test(rest)) {
      i = keep(i + 1, i + 2);
      continue;
    }
    const ticks = /^`+/.exec(rest)?.[0];
    if (ticks) {
      const close = new RegExp(`(?<!\`)${ticks}(?!\`)`).exec(markdown.slice(i + ticks.length));
      if (close) {
        keep(i + ticks.length, i + ticks.length + close.index);
        i += 2 * ticks.length + close.index;
      } else {
        i = keep(i, i + ticks.length);
      }
      continue;
    }
    // The label of a link is read on its own, so marks inside it go as well.
    const target = char === ']' ? /^\]\((?:<[^>\n]*>|[^()\s]*(?:\([^()\s]*\)[^()\s]*)*)(?:\s+(?:"[^"]*"|'[^']*'))?\)/.exec(rest)?.[0] : undefined;
    if (target) {
      i += target.length;
      continue;
    }
    if (char === '[' || (char === '!' && markdown[i + 1] === '[')) {
      const label = /^!?\[(?:[^[\]\\]|\\.|\[[^[\]]*\])*\]\(/.test(rest);
      if (label) {
        i += char === '!' ? 2 : 1;
        continue;
      }
    }
    const tag = char === '<' ? /^<(?:!--[\s\S]*?--|\/?[a-z][a-z0-9-]*(?:\s[^<>]*)?\/?)>/i.exec(rest)?.[0] : undefined;
    if (tag) {
      i += tag.length;
      continue;
    }
    const marks = /^(?:\*{1,3}|_{1,3}|~~)/.exec(rest)?.[0];
    if (marks) {
      const [left, right] = [markdown[i - 1], markdown[i + marks.length]];
      // "2 * 3" and snake_case hold no emphasis.
      if (!(spaced(left) && spaced(right)) && !(char === '_' && wordy(left) && wordy(right))) {
        i += marks.length;
        continue;
      }
    }
    i = keep(i, i + 1);
  }
  return { text, starts, ends };
}

/** What each line reads as, kept while its file is: someone who types a search asks for it at every key. */
const read = new WeakMap<NotesLine, Readable>();

function readLine(file: NotesFile, line: NotesLine, start: number): Readable {
  const known = read.get(line) ?? readable(file.text.slice(start, line.end), line.kind === 'code');
  read.set(line, known);
  return known;
}

function placesOf({ text, starts, ends }: Readable, words: readonly string[]): SourceRange[] | null {
  const places: SourceRange[] = [];
  for (const word of words) {
    let from = text.indexOf(word);
    if (from < 0) return null;
    for (; from >= 0; from = text.indexOf(word, from + word.length)) {
      places.push({ start: starts[from], end: ends[from + word.length - 1] });
    }
  }
  // Two words may overlap, as in "sign signals".
  return places.sort((a, b) => a.start - b.start || a.end - b.end).reduce<SourceRange[]>((out, place) => {
    const last = out[out.length - 1];
    if (last && place.start < last.end) last.end = Math.max(last.end, place.end);
    else out.push({ ...place });
    return out;
  }, []);
}

/** Where the words stand in a text as it is shown, such as one piece of a rendered line. Null unless each is there. */
export function findWords(text: string, words: readonly string[]): SourceRange[] | null {
  return words.length === 0 ? null : placesOf(readable(text, true), words);
}

export interface NotesMatch {
  section: NotesSection;
  line: NotesLine;
  /** Where the words stand in the text of the file, in order and without overlaps. */
  places: SourceRange[];
}

/** The lines of a file that hold every word. Headings are not lines; what is indented under a line is part of it. */
export function searchNotes(file: NotesFile, words: readonly string[]): NotesMatch[] {
  if (words.length === 0) return [];
  return file.sections.flatMap((section) => section.lines.flatMap((line) => {
    if (!isNote(line)) return [];
    const start = line.own?.start ?? line.start;
    const places = placesOf(readLine(file, line, start), words);
    return places ? [{ section, line, places: places.map((place) => ({ start: place.start + start, end: place.end + start })) }] : [];
  }));
}

/**
 * The line that an entry of `GET /api/memories` stands for: that list has no marks and names every
 * bullet, also one that is indented under another. The first one that reads so, since it says no more.
 */
export function lineOfMemory(file: NotesFile, text: string): { section: NotesSection; line: NotesLine } | null {
  const unmarked = (row: string) => row.trim().replace(/^(?:[-*]\s+|\d+\.\s+)/, '').replace(/\*\*|`/g, '').trim();
  for (const section of file.sections) {
    for (const line of section.lines) {
      if (line.kind === 'item' && file.text.slice(line.start, line.end).split('\n').some((row) => unmarked(row) === text.trim())) return { section, line };
    }
  }
  return null;
}
