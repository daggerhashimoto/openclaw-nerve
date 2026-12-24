/**
 * Where a new memory goes in MEMORY.md, and over which route.
 *
 * `POST /api/memories` adds a bullet to a section it finds by name and hands the words to the agent's own
 * search as well, so it is the first choice. It finds only the first section of a name, writes `- ` in
 * front of the words whatever the section holds, and does not know what a block that stands open would do to
 * them. So its result is worked out here first. When the words would not end up as a line of their own in the
 * section that is meant, the memory is written as a change of the text instead.
 */

import {
  addressAt, endOfWords, leavesOthers, lineBreak, nextRow, oneLine, planChange, seen, withRows,
  type NotesPlan, type NotesUndo, type SectionAddress,
} from './notesEdit';
import { parseNotes, type NotesFile, type NotesSection } from './notesFile';

/** A section that is there, or the name of a new one. */
export type MemoryPlace = { under: SectionAddress } | { name: string };

export type MemoryPlan =
  /** `text` and `section` for the route, and the file as it reads then. */
  | { result: 'post'; section: string; text: string; after: string; undo: NotesUndo }
  | { result: 'text'; planOn: (text: string) => NotesPlan };

/** The longest name the route takes. */
export const MAX_SECTION_NAME = 200;

/** What the route starts a MEMORY.md with that is not there yet. */
const NEW_FILE = '# MEMORY.md\n';

/** The name as the route reads it off the heading: all that stands behind the `##`. */
function routeName(file: NotesFile, section: NotesSection): string {
  const row = file.text.slice(section.start, nextRow(file.text, section.start));
  return row.replace(/^\uFEFF? {0,3}##/, '').trim();
}

function firstNamed(file: NotesFile, name: string): NotesSection | undefined {
  const wanted = name.toLowerCase();
  return file.sections.find((section) => section.title !== null && routeName(file, section).toLowerCase() === wanted);
}

const plan = (section: string, text: string, before: string, after: string, place: number): MemoryPlan => {
  const line = addressAt(parseNotes(after), place);
  const done = { kind: 'section', section: { title: null, occurrence: 0 }, opened: before, text: after } as const;
  return { result: 'post', section, text, after, undo: { from: after, to: before, back: line ? { kind: 'forget', line } : done, done } };
};

/** `read` is the text of MEMORY.md, or null when there is no such file. */
export function planMemory(read: string | null, place: MemoryPlace, typed: string): MemoryPlan {
  const words = oneLine(typed);
  const text = read ?? NEW_FILE;
  const file = parseNotes(text);
  const all = seen(file);
  const lines = (sections: readonly NotesSection[]) => sections.reduce((sum, section) => sum + section.lines.length, 0);
  const named = 'name' in place ? firstNamed(file, oneLine(place.name)) : undefined;
  const section = 'under' in place
    ? file.sections.filter(({ title }) => title === place.under.title)[place.under.occurrence]
    : named;

  if (!section) {
    if ('under' in place) return { result: 'text', planOn: () => ({ result: 'changed' }) };
    const name = oneLine(place.name);
    const eol = lineBreak(text, text.length);
    const gap = text === '' ? '' : text.endsWith('\n') ? eol : eol + eol;
    const after = `${text}${gap}## ${name}${eol}- ${words}${eol}`;
    return plan(name, words, text, after, all.length);
  }

  const address = { title: section.title, occurrence: section.occurrence };
  const name = section.title === null ? '' : routeName(file, section);
  if (name !== '' && name.length <= MAX_SECTION_NAME && firstNamed(file, name) === section) {
    const end = lines(file.sections.slice(0, file.sections.indexOf(section) + 1));
    const at = endOfWords(file, section);
    for (const source of [words, `\\${words}`]) {
      const after = withRows(text, at, `- ${source}${lineBreak(text, at)}`);
      const now = parseNotes(after);
      const line = leavesOthers(all, seen(now), end, 0, 1) ? addressAt(now, end) : null;
      if (line && line.kind === 'item' && line.section.title === address.title && line.section.occurrence === address.occurrence) {
        return plan(name, source, text, after, end);
      }
    }
  }
  return { result: 'text', planOn: (now) => planChange(now, { kind: 'add', section: address, text: typed }) };
}
