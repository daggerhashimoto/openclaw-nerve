/**
 * Puts the files of `memory/` into days, as the strip and the list of days show them.
 *
 * A day can have several files (`2026-11-23.md` and `2026-11-23-standup.md`), and a file without a date
 * in front of its name belongs to none: those are the other notes, after the days.
 *
 * It takes the files as `GET /api/memories/text` sends them and does not ask for more. Which weeks the
 * strip shows, and what today is, is up to the page.
 */

import { notesIn, parseNotes, type NotesFile } from './notesFile';

/** One file of `GET /api/memories/text`. */
export interface DayFile {
  /** The date in front of its name, as the server reads it. */
  date: string | null;
  /** Its name without `.md`, which is also how a change names it. */
  file: string;
  content: string;
  /** The file is longer than what was sent. */
  cut?: boolean;
}

export interface DayNotes {
  file: string;
  notes: NotesFile;
  /** Only the first part of the file is here, so it cannot be changed as a whole. */
  cut: boolean;
}

export interface NotesDay {
  /** `2026-11-23`. */
  date: string;
  /** The day's own file first, then the others by name. */
  files: DayNotes[];
  /** How many lines the day has, which is what the height of its cell shows. */
  lines: number;
}

/** The date in front of a file's name, if it is one that the calendar has. */
export function dateOfNotes(file: string): string | null {
  const date = /^(\d{4}-\d{2}-\d{2})(?!\d)/.exec(file)?.[1];
  const day = date === undefined ? null : new Date(`${date}T00:00:00Z`);
  return day && !Number.isNaN(day.getTime()) && day.toISOString().startsWith(date ?? '') ? date ?? null : null;
}

const byName = (a: DayNotes, b: DayNotes) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0);

/** Days with the newest first, and the files that belong to none, by name. */
export function groupDays(files: readonly DayFile[]): { days: NotesDay[]; other: DayNotes[] } {
  const days = new Map<string, DayNotes[]>();
  const other: DayNotes[] = [];
  for (const { file, content, cut } of files) {
    const entry: DayNotes = { file, notes: parseNotes(content), cut: cut === true };
    const date = dateOfNotes(file);
    if (date === null) other.push(entry);
    else days.set(date, [...(days.get(date) ?? []), entry]);
  }
  return {
    days: [...days].sort(([a], [b]) => (a < b ? 1 : -1)).map(([date, entries]) => ({
      // The shortest name is the date alone, and comes first by name as well.
      date, files: entries.sort(byName), lines: entries.reduce((sum, entry) => sum + notesIn(entry.notes), 0),
    })),
    other: other.sort(byName),
  };
}
