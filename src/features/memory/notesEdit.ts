/**
 * Changes to one line of a notes file, as the smallest edit that `PUT /api/memories/text` takes.
 *
 * A `NotesChange` says what somebody means: this line now reads so, forget that one, add one here. It
 * holds no positions, so it can wait: `planChange` finds the line in whatever the file reads now and
 * works out the edit. After a 409, read the file again and plan the same change on the new text. A line
 * that still reads as it did takes the change, and otherwise the result is `changed` and nothing is lost.
 *
 * All other lines keep every byte: spaces, line ends, tabs, and a missing line break at the end. A text
 * that would swallow or regroup other lines (a lone ``` for one) is escaped, so a line stays one line.
 *
 * It sends nothing and keeps no drafts. A change is plain data, so a draft may hold one.
 */

import { keepLineEnds } from '@/lib/text/lineDiff';
import { parseNotes, type NotesFile, type NotesLine, type NotesSection } from './notesFile';

/** Replaces `baseContent` at `at` by `content`, if the file still reads so there. */
export interface NotesEdit {
  /** In UTF-16 units from the start of the file's text. */
  at: number;
  /** Never empty, unless the whole file is. */
  baseContent: string;
  content: string;
}

export interface SectionAddress {
  title: string | null;
  occurrence: number;
}

/** A line by what it says and where, without a position. */
export interface LineAddress {
  section: SectionAddress;
  /** How many sections have this title. While that stays so, only the same one will do. */
  sections: number;
  kind: NotesLine['kind'];
  text: string;
  nested: string;
  /** Which one it is of the lines in its section that read the same, and how many there are. */
  index: number;
  count: number;
  /** What the lines around it say, to tell equal lines apart. Null at the start and the end of a section. */
  before: string | null;
  after: string | null;
}

export type NotesChange =
  /** A new text for a line. Line breaks become spaces, and no text at all forgets it. */
  | { kind: 'change'; line: LineAddress; text: string }
  /** Takes a line away, with everything indented under it. */
  | { kind: 'forget'; line: LineAddress }
  /** A new line at the end of a section. For a day without entries that is the section without a title. */
  | { kind: 'add'; section: SectionAddress; text: string }
  /**
   * A whole section as text, with its heading. `opened` is what it read when it was opened, or empty for
   * a new section, which goes to the end of the file. No text at all deletes it.
   */
  | { kind: 'section'; section: SectionAddress; opened: string; text: string }
  /** A whole file as text, such as a day. `opened` is what it read when it was opened. */
  | { kind: 'file'; opened: string; text: string }
  /** Puts a forgotten line back where it was. Made by `planChange` for Undo. */
  | { kind: 'restore'; line: LineAddress; source: string; gap: string }
  /** Gives a changed line its old source back. Made by `planChange` for Undo. */
  | { kind: 'revert'; line: LineAddress; source: string };

/** What takes a change back. Hand it to {@link planUndo} together with the file as it reads then. */
export interface NotesUndo {
  /** The file as the change left it, and as it was before. */
  from: string;
  to: string;
  /** What takes the change back on another text, and the change itself. */
  back: NotesChange;
  done: NotesChange;
}

export type NotesPlan =
  /** `text` is the whole file once the edit is written. */
  | { result: 'edit'; edit: NotesEdit; text: string; undo: NotesUndo }
  /** There is nothing to write. */
  | { result: 'same' }
  /** The line, or its section, no longer reads as it did. */
  | { result: 'changed' };

/** What a change makes of a file, and what takes it back. `changed` when it finds no place in it. */
type Outcome = { after: string; back: NotesChange } | 'changed';

/** A text as a note holds it: on one line, as adding a memory writes it. */
export function oneLine(text: string): string {
  return text.split(/[\r\n]+/).map((part) => part.trim()).filter(Boolean).join(' ');
}

const unix = (text: string) => text.replace(/\r\n/g, '\n');

// ─── Finding lines again ───

export function sectionAddress({ title, occurrence }: SectionAddress): SectionAddress {
  return { title, occurrence };
}

const sectionsNamed = (file: NotesFile, { title }: SectionAddress) => file.sections.filter((section) => section.title === title);

const reads = (line: NotesLine, address: Pick<LineAddress, 'kind' | 'text'>) => line.kind === address.kind && unix(line.text) === address.text;

/** A line without its position, to change it later or to keep in a draft. */
export function lineAddress(file: NotesFile, section: NotesSection, line: NotesLine): LineAddress {
  const place = section.lines.indexOf(line);
  const self = { kind: line.kind, text: unix(line.text) };
  const equal = section.lines.filter((other) => reads(other, self));
  const textAt = (i: number) => (section.lines[i] ? unix(section.lines[i].text) : null);
  return {
    section: sectionAddress(section), sections: sectionsNamed(file, section).length, ...self, nested: line.nested,
    index: equal.indexOf(line), count: equal.length, before: textAt(place - 1), after: textAt(place + 1),
  };
}

export interface FoundLine {
  section: NotesSection;
  line: NotesLine;
}

function findIn(file: NotesFile, section: NotesSection, address: LineAddress): NotesLine | null {
  const equal = section.lines.filter((line) => reads(line, address));
  if (equal.length === address.count) return equal[address.index] ?? null;
  // Somebody added or removed one that reads the same. Its neighbours tell which one is meant.
  const same = equal.filter((line) => {
    const { before, after } = lineAddress(file, section, line);
    return before === address.before && after === address.after;
  });
  return same.length === 1 ? same[0] : null;
}

/** The line an address means in a file, if it is still there and reads the same. */
export function findLine(file: NotesFile, address: LineAddress): FoundLine | null {
  const named = sectionsNamed(file, address.section);
  const found = named.flatMap((section) => {
    const line = findIn(file, section, address);
    return line ? [{ section, line }] : [];
  });
  const there = found.find(({ section }) => section.occurrence === address.section.occurrence);
  if (named.length === address.sections) return there ?? null;
  // Another section of this title has come or gone, so the place in line says nothing. Only one may hold it.
  return found.length === 1 ? found[0] : null;
}

/** A section as text, heading and all, as Edit as text opens it. */
export function sectionSource(file: NotesFile, section: NotesSection): string {
  return file.text.slice(section.start, section.end);
}

// ─── Edits ───

/** The start of the row an offset stands in. */
const rowStart = (text: string, at: number) => (at <= 0 ? 0 : text.lastIndexOf('\n', at - 1) + 1);
/** The start of the row after the one an offset stands in. */
export const nextRow = (text: string, at: number) => (text.indexOf('\n', at) < 0 ? text.length : text.indexOf('\n', at) + 1);

/**
 * The smallest edit that turns one text into another: whole rows, and at least one of them with words,
 * since nothing else would tell the server where it belongs. Null when the texts are the same.
 */
export function editBetween(before: string, after: string): NotesEdit | null {
  if (before === after) return null;
  let start = 0;
  const shorter = Math.min(before.length, after.length);
  while (start < shorter && before[start] === after[start]) start++;
  start = rowStart(before, start);

  let tail = 0;
  while (tail < shorter - start && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  const startsRow = (text: string) => text.length - tail === start || text[text.length - tail - 1] === '\n';
  while (tail > 0 && !(startsRow(before) && startsRow(after))) {
    const next = before.indexOf('\n', before.length - tail);
    tail = next < 0 ? 0 : before.length - next - 1;
  }

  let end = before.length - tail;
  while (start > 0 && before.slice(start, end).trim() === '') start = rowStart(before, start - 1);
  while (end < before.length && before.slice(start, end).trim() === '') {
    end = nextRow(before, end);
  }
  return { at: start, baseContent: before.slice(start, end), content: after.slice(start, after.length - (before.length - end)) };
}

/** What the server makes of an edit: the new text, or null when the file does not read as the edit says. */
export function applyEdit(text: string, { at, baseContent, content }: NotesEdit): string | null {
  if (baseContent === '' ? text !== '' : !text.startsWith(baseContent, at)) return null;
  return text.slice(0, at) + content + text.slice(at + baseContent.length);
}

function plan(before: string, after: string, back: NotesChange, done: NotesChange): NotesPlan {
  const edit = editBetween(before, after);
  return edit ? { result: 'edit', edit, text: after, undo: { from: after, to: before, back, done } } : { result: 'same' };
}

// ─── What each change does to the text ───

/** A line as the others see it, to check that a change leaves them alone. */
export const seen = (file: NotesFile) => file.sections.flatMap((section) => section.lines.map((line) => (
  [section.title, section.occurrence, line.kind, line.text, line.nested].join('\0')
)));

/** Whether all lines but one stayed as they were, and where that one was there are now `now` lines. */
export function leavesOthers(before: string[], after: string[], place: number, was: 0 | 1, now: 0 | 1): boolean {
  return after.length === before.length - was + now
    && before.slice(0, place).every((line, i) => line === after[i])
    && before.slice(place + was).every((line, i) => line === after[place + now + i]);
}

const placeOf = (file: NotesFile, { section, line }: FoundLine) => (
  file.sections.slice(0, file.sections.indexOf(section)).reduce((sum, other) => sum + other.lines.length, 0) + section.lines.indexOf(line)
);

function lineAt(file: NotesFile, place: number): FoundLine | null {
  let left = place;
  for (const section of file.sections) {
    if (left < section.lines.length) return { section, line: section.lines[left] };
    left -= section.lines.length;
  }
  return null;
}

export function addressAt(file: NotesFile, place: number): LineAddress | null {
  const found = lineAt(file, place);
  return found && lineAddress(file, found.section, found.line);
}

/** The line that a change left behind, by what takes the change back. Null when it left none. */
export function lineLeftBy({ back }: NotesUndo): LineAddress | null {
  return back.kind === 'forget' || back.kind === 'revert' ? back.line : null;
}

/** The first of some texts that leaves the other lines alone, else the first one of all. */
function gentlest(file: NotesFile, texts: readonly string[], place: number, was: 0 | 1, now: 0 | 1): string {
  const before = seen(file);
  return texts.find((text) => leavesOthers(before, seen(parseNotes(text)), place, was, now)) ?? texts[0];
}

function rewritten(file: NotesFile, address: LineAddress, sources: readonly string[]): Outcome {
  const found = findLine(file, address);
  const own = found?.line.own;
  if (!own) return 'changed';
  const { text } = file;
  // `-` alone is an empty item, and its first word needs a space before it.
  const space = own.start > 0 && /[-*+.)#]/.test(text[own.start - 1]) ? ' ' : '';
  const place = placeOf(file, found);
  // An empty bullet that gets words would take in the row below it, unless a blank row stands between.
  const texts = ['', lineBreak(text, found.line.start)].flatMap((gap) => (
    sources.map((source) => text.slice(0, own.start) + space + source + gap + text.slice(own.end))
  ));
  const after = gentlest(file, texts, place, 1, 1);
  return { after, back: { kind: 'revert', line: addressAt(parseNotes(after), place) ?? address, source: text.slice(own.start, own.end) } };
}

function forgotten(file: NotesFile, address: LineAddress): Outcome {
  const found = findLine(file, address);
  // Whatever stands under the line goes with it, so that has to be what the reader saw.
  if (!found || found.line.nested !== address.nested) return 'changed';
  const { section, line } = found;
  const { text } = file;
  const end = nextRow(text, line.end);
  const [head, tail] = [text.slice(0, line.start), text.slice(end)];
  // Without a blank row two paragraphs around it would become one.
  const after = gentlest(file, [head + tail, `${head}${lineBreak(text, line.start)}${tail}`], placeOf(file, found), 1, 0);
  const previous = section.lines[section.lines.indexOf(line) - 1];
  return {
    after,
    back: {
      kind: 'restore', line: lineAddress(file, section, line), source: text.slice(line.start, end),
      gap: text.slice(previous ? nextRow(text, previous.end) : section.bodyStart, line.start),
    },
  };
}

/** The line break used around an offset: that of the row above it, else of the file. */
export function lineBreak(text: string, at: number): string {
  const above = text.lastIndexOf('\n', at - 1);
  const found = at > 0 && above >= 0 ? above : text.indexOf('\n');
  return found > 0 && text[found - 1] === '\r' ? '\r\n' : '\n';
}

/** A text with some rows put in at the start of a row, or at the end of a file that has no last line break. */
export function withRows(text: string, at: number, rows: string): string {
  const eol = lineBreak(text, at);
  if (at < text.length) return text.slice(0, at) + (rows.endsWith('\n') ? rows : rows + eol) + text.slice(at);
  // A file that ends without a line break goes on doing so.
  return text === '' || text.endsWith('\n') ? text + rows : text + eol + rows.replace(/\r?\n$/, '');
}

/** Where a section's last words end, and the row after them starts. */
export function endOfWords(file: NotesFile, section: NotesSection): number {
  const words = file.text.slice(section.start, section.end).trimEnd().length;
  return words === 0 ? section.start : nextRow(file.text, section.start + words);
}

/** The section of an address. The part before the first heading is always there, if only as a place for a line. */
function sectionAt(file: NotesFile, address: SectionAddress): NotesSection | null {
  const section = sectionsNamed(file, address)[address.occurrence];
  if (section || address.title !== null) return section ?? null;
  const start = file.frontMatter ? nextRow(file.text, file.frontMatter.end) : file.text.startsWith('\uFEFF') ? 1 : 0;
  const bodyStart = file.title === null ? start : nextRow(file.text, start + file.text.slice(start).search(/\S/));
  return { title: null, occurrence: 0, start, bodyStart, end: file.sections[0].start, lines: [] };
}

/** The bullet or number for one more item after the lines of a section. */
function nextMarker(file: NotesFile, section: NotesSection): string {
  const last = [...section.lines].reverse().find((line) => line.kind === 'item');
  if (!last) return '-';
  const indent = /^[ \t]*/.exec(file.text.slice(last.start))?.[0] ?? '';
  const number = /^(\d+)([.)])$/.exec(last.marker);
  // A list that has ended does not go on counting after other lines.
  if (number && section.lines[section.lines.length - 1] !== last) return '-';
  return indent + (number ? `${Number(number[1]) + 1}${number[2]}` : last.marker);
}

function added(file: NotesFile, address: SectionAddress, words: string): Outcome {
  const section = sectionAt(file, address);
  if (!section) return 'changed';
  const { text } = file;
  const marker = nextMarker(file, section);
  const at = endOfWords(file, section);
  const last = section.lines[section.lines.length - 1];
  const variants = [words, `\\${words}`].flatMap((source) => {
    const eol = lineBreak(text, at);
    const row = `${marker} ${source}${eol}`;
    // Some HTML goes on to the next blank row, and a block of code that nothing closes to the end of the file.
    return [withRows(text, at, row), withRows(text, at, eol + row), ...(last ? [withRows(text, last.start, row)] : [])];
  });
  const before = file.sections.filter((other) => other.start < section.start).reduce((sum, other) => sum + other.lines.length, 0);
  const end = before + section.lines.length;
  const all = seen(file);
  for (const after of variants) {
    const now = parseNotes(after);
    const lines = seen(now);
    const place = [end, end - 1].find((i) => i >= before && leavesOthers(all, lines, i, 0, 1));
    const line = place === undefined ? null : addressAt(now, place);
    if (line?.section.title === address.title) return { after, back: { kind: 'forget', line } };
  }
  // The section cannot take a line at all, and has to be edited as text.
  return 'changed';
}

function restored(file: NotesFile, { line, source, gap }: Extract<NotesChange, { kind: 'restore' }>): Outcome {
  const { text } = file;
  const named = sectionsNamed(file, line.section);
  const section = sectionAt(file, line.section) ?? (named.length === 1 ? named[0] : null);
  if (!section) return 'changed';
  const { lines } = section;
  const saying = (words: string | null) => lines.filter((other) => words !== null && unix(other.text) === words);
  const above = saying(line.before);
  const below = saying(line.after);
  const afterGap = (at: number) => (gap !== '' && text.startsWith(gap, at) ? at + gap.length : at);
  // Between the lines it stood between, else beside the one that is left, else at the end of its section.
  const pair = above.find((other) => below.includes(lines[lines.indexOf(other) + 1]));
  const upper = pair ?? (above.length === 1 ? above[0] : undefined);
  const lower = below.length === 1 ? below[0] : undefined;
  let at: number;
  if (upper) at = afterGap(nextRow(text, upper.end));
  else if (line.before === null && (!lower || lines[0] === lower)) at = afterGap(section.bodyStart);
  else at = lower ? lower.start : endOfWords(file, section);
  const eol = lineBreak(text, at);
  const place = file.sections.reduce((sum, other) => sum + other.lines.filter((found) => found.start < at).length, 0);
  // A paragraph beside other words needs a blank row, or it becomes part of them.
  const texts = [source, source + eol, eol + source, eol + source + eol].map((rows) => withRows(text, at, rows));
  const after = gentlest(file, texts, place, 0, 1);
  return { after, back: { kind: 'forget', line: addressAt(parseNotes(after), place) ?? line } };
}

/** A section that is new, or that comes back after it was deleted, at the end of the file. */
function withSection(file: NotesFile, source: string): Outcome {
  const { text } = file;
  const eol = lineBreak(text, text.length);
  const ends = /(?:^|\n)[ \t]*\r?\n$/.test(text) || text === '';
  const after = withRows(text, text.length, (ends ? '' : eol) + source);
  const now = parseNotes(after);
  const last = now.sections[now.sections.length - 1];
  return { after, back: { kind: 'section', section: sectionAddress(last), opened: sectionSource(now, last), text: '' } };
}

function sectionAsText(file: NotesFile, { section: address, opened, text: typed }: Extract<NotesChange, { kind: 'section' }>): Outcome {
  if (opened === '') return withSection(file, typed);
  const sections = sectionsNamed(file, address);
  const { text } = file;
  const reading = (section: NotesSection) => unix(sectionSource(file, section)) === unix(opened);
  const section = [sections[address.occurrence], ...sections].find((candidate) => candidate && reading(candidate));
  if (!section) return 'changed';
  let source = keepLineEnds(sectionSource(file, section), unix(typed));
  // The next heading needs a row of its own.
  if (source !== '' && !source.endsWith('\n') && section.end < text.length) source += lineBreak(text, section.end);
  const after = text.slice(0, section.start) + source + text.slice(section.end);
  const now = parseNotes(after).sections.find((other) => other.start === section.start);
  return {
    after,
    back: { kind: 'section', section: source === '' || !now ? address : sectionAddress(now), opened: source, text: sectionSource(file, section) },
  };
}

function fileAsText(file: NotesFile, { opened, text: typed }: Extract<NotesChange, { kind: 'file' }>): Outcome {
  // Notes that come back after others were written in their place go below those
  if (opened === '' && file.text !== '') return withSection(file, typed);
  if (unix(file.text) !== unix(opened)) return 'changed';
  const after = keepLineEnds(file.text, unix(typed));
  return { after, back: { kind: 'file', opened: after, text: file.text } };
}

function outcomeOf(file: NotesFile, change: NotesChange): Outcome {
  switch (change.kind) {
    case 'change': {
      const typed = oneLine(change.text);
      return typed === '' ? forgotten(file, change.line) : rewritten(file, change.line, [typed, `\\${typed}`]);
    }
    case 'forget': return forgotten(file, change.line);
    case 'add': return added(file, change.section, oneLine(change.text));
    case 'section': return sectionAsText(file, change);
    case 'file': return fileAsText(file, change);
    case 'restore': return restored(file, change);
    case 'revert': return rewritten(file, change.line, [change.source]);
  }
}

/**
 * Works a change out on a file as it reads now. Plan the same change again on a newer text after a 409:
 * the result is an edit for that text, or `changed` when the line no longer reads as it did.
 */
export function planChange(text: string, change: NotesChange): NotesPlan {
  // The words it has already change nothing, also when the file has them on several rows.
  if (change.kind === 'change' && oneLine(change.text) === change.line.text) return { result: 'same' };
  if (change.kind === 'add' && oneLine(change.text) === '') return { result: 'same' };
  const outcome = outcomeOf(parseNotes(text), change);
  return outcome === 'changed' ? { result: 'changed' } : plan(text, outcome.after, outcome.back, change);
}

/**
 * Takes a change back. While the file still reads as the change left it, it gets every byte back. When
 * something else has changed since, the line alone goes back, and the rest stays as it is.
 */
export function planUndo(text: string, undo: NotesUndo): NotesPlan {
  return text === undo.from ? plan(undo.from, undo.to, undo.done, undo.back) : planChange(text, undo.back);
}
