/**
 * What the Memory page shows of a file: its sections and lines, cut down to what a search leaves, and
 * the place of the box in which a line is being changed.
 *
 * A section whose name holds the words of a search shows all its lines, since they stand under that word.
 * A search in digits also finds days by the name of their file, as in "2100" for `2026-12-12-2100.md`.
 */

import type { DayNotes } from './dailyNotes';
import type { OpenPlace } from './memoryDrafts';
import type { NotesFileName } from './notesApi';
import { findLine, lineAddress, type LineAddress, type SectionAddress } from './notesEdit';
import { isNote, type NotesFile, type NotesLine, type NotesSection } from './notesFile';
import { findWords, searchNotes, searchWords } from './notesSearch';

export interface ShownLine {
  /** The same while the line reads the same at the same place among its equals. */
  key: string;
  line: NotesLine;
}

export interface ShownSection {
  key: string;
  section: NotesSection;
  lines: ShownLine[];
  /** The key of the line in whose place the box stands. */
  boxOn: string | null;
  /** The box of a new line stands at the end. */
  boxAtEnd: boolean;
}

export interface ShownFile {
  file: NotesFileName;
  notes: NotesFile;
  /** Only its beginning is here. */
  cut: boolean;
  sections: ShownSection[];
  /** How many notes show. */
  count: number;
}

export interface Search {
  /** As it was typed, without the spaces around it. */
  query: string;
  words: readonly string[];
}

export function searchOf(typed: string): Search | null {
  const words = searchWords(typed);
  return words.length === 0 ? null : { query: typed.trim(), words };
}

type LineName = Pick<LineAddress, 'section' | 'kind' | 'text' | 'index'>;

export function lineKey(file: NotesFileName, { section, kind, text, index }: LineName): string {
  return JSON.stringify([file, section.title, section.occurrence, kind, text, index]);
}

export function sectionKey(file: NotesFileName, { title, occurrence }: SectionAddress): string {
  return JSON.stringify([file, title, occurrence]);
}

/** The keys of a section's lines, in one go. */
function keysOf(file: NotesFileName, section: NotesSection): string[] {
  const counts = new Map<string, number>();
  return section.lines.map((line) => {
    const text = line.text.replace(/\r\n/g, '\n');
    const reads = `${line.kind}\0${text}`;
    const index = counts.get(reads) ?? 0;
    counts.set(reads, index + 1);
    return lineKey(file, { section, kind: line.kind, text, index });
  });
}

/** Where the box of an open line stands: in place of a line, at the end of a section, or nowhere in this file. */
export type BoxPlace = { section: NotesSection; line: NotesLine | null } | null;

/**
 * The line that stands where another one stood when it was opened: between the same two lines. Null when
 * it was taken away, or when so much changed around it that nobody can tell.
 */
export function lineInstead(section: NotesSection, address: LineAddress): NotesLine | null {
  const { lines } = section;
  const reads = (line: NotesLine | undefined, words: string | null) => (line ? line.text.replace(/\r\n/g, '\n') : null) === words;
  const between = lines.filter((line, i) => line.own !== null && reads(lines[i - 1], address.before) && reads(lines[i + 1], address.after));
  return between.length === 1 ? between[0] : null;
}

export function boxPlaceIn(notes: NotesFile, place: OpenPlace): BoxPlace {
  const address = place.kind === 'line' ? place.line.section : place.section;
  if (place.kind === 'line') {
    const found = findLine(notes, place.line);
    if (found) return found;
  }
  const section = notes.sections.find((candidate) => candidate.title === address.title && candidate.occurrence === address.occurrence);
  if (!section) return null;
  return { section, line: place.kind === 'line' ? lineInstead(section, place.line) : null };
}

/** Whether a search in digits means this file: "2100", "21:00", "11-23". */
function namesFile(file: string, query: string): boolean {
  const digits = query.replace(/:/g, '');
  if (!/^[\d-]{4,}$/.test(digits)) return false;
  // Without a dash it is no date, and the year alone would find them all
  return digits.includes('-') ? file.includes(digits) : file.replace(/^\d{4}-/, '').includes(digits);
}

export interface FileToShow {
  file: NotesFileName;
  notes: NotesFile;
  cut: boolean;
}

export const dayFileToShow = ({ file, notes, cut }: DayNotes): FileToShow => ({ file, notes, cut });

/** The sections and lines of a file that show. Without a search all of them do. */
export function showFile({ file, notes, cut }: FileToShow, search: Search | null, open: OpenPlace | null): ShownFile {
  const box = open !== null && open.file === file ? boxPlaceIn(notes, open) : null;
  const found = search ? new Set(searchNotes(notes, search.words).map(({ line }) => line)) : null;
  const whole = search !== null && file !== null && namesFile(file, search.query);
  let count = 0;
  const sections = notes.sections.flatMap((section): ShownSection[] => {
    const all = found === null || whole || (section.title !== null && findWords(section.title, search?.words ?? []) !== null);
    const keys = keysOf(file, section);
    const lines: ShownLine[] = [];
    /** Small headings wait for a line below them that shows. */
    let headings: ShownLine[] = [];
    section.lines.forEach((line, i) => {
      if (line.kind === 'rule' || line.kind === 'comment') return;
      const shown = { key: keys[i], line };
      if (line.kind === 'heading' && !all && line !== box?.line) {
        headings = [...headings.filter((heading) => heading.line.marker.length < line.marker.length), shown];
        return;
      }
      const matches = all || found.has(line);
      if (!matches && line !== box?.line) return;
      lines.push(...headings, shown);
      headings = [];
      if (matches && isNote(line)) count += 1;
    });
    const boxAtEnd = box?.section === section && box.line === null;
    // The part before the first heading is only there when it holds something
    const empty = lines.length === 0 && !boxAtEnd;
    if (empty && (found !== null ? !all : section.title === null)) return [];
    const boxOn = lines.find(({ line }) => line === box?.line)?.key ?? null;
    return [{ key: sectionKey(file, section), section, lines, boxOn, boxAtEnd }];
  });
  return { file, notes, cut, sections, count };
}

/** Where a line stands, for a box that opens in its place. */
export function placeOfLine(file: NotesFileName, notes: NotesFile, section: NotesSection, line: NotesLine): OpenPlace {
  return { file, kind: 'line', line: lineAddress(notes, section, line) };
}
