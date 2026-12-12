/**
 * Hermes' memory files as Nerve reads them, and back.
 *
 * Hermes keeps `memories/MEMORY.md` (its notes) and `memories/USER.md` (the user profile) as a list
 * of entries joined by `\n§\n`, each stripped of surrounding whitespace, empty ones dropped and
 * duplicates dropped (first wins) on every read (tools/memory_tool_store.py:25, :704-706, :375).
 * Nerve reads MEMORY.md as markdown: `## ` lines are sections, `- ` lines are memories
 * (server/routes/memories.ts parseMemoryContent), and it changes the file by lines: it adds a
 * `- text` line under a section, removes one line, or replaces a section's lines.
 *
 * So Nerve is shown one `- ` line per entry. An entry that spans lines is shown on one line with
 * ` ↵ ` where its line breaks are, so removing it removes all of it. MEMORY.md's lines sit under one
 * `## General` section, the section Nerve adds a memory to by default (server/routes/memories.ts:
 * `section || 'General'`), so an added memory appears where it was put. Hermes has no sections:
 * other headings in what Nerve writes back are dropped, and their lines become entries like any other.
 *
 * Reading back is lossless for every entry Nerve did not change: a line that reads exactly as an
 * entry was shown maps back to that entry, character for character. A line Nerve added or changed
 * becomes a new entry (its ` ↵ ` turned back into line breaks).
 */

export const ENTRY_DELIMITER = '\n§\n';
/** What an entry's line breaks are shown as. */
export const LINE_BREAK_MARK = ' ↵ ';
/** The one section MEMORY.md is shown with: the one Nerve adds memories to by default. */
export const MEMORY_SECTION = 'General';

export type MemoryFileName = 'MEMORY.md' | 'USER.md';

// Python's str.strip() whitespace (str.isspace), which Hermes strips entries with
const PY_SPACE = '\\t\\n\\v\\f\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const PY_STRIP = new RegExp(`^[${PY_SPACE}]+|[${PY_SPACE}]+$`, 'gu');

/** Python's `str.strip()`. */
export function pyStrip(text: string): string {
  return text.replace(PY_STRIP, '');
}

/** Entries in file order, as Hermes parses and deduplicates them (memory_tool_store.py:375, :704-706). */
export function parseEntries(raw: string): string[] {
  return dedupe(raw.split(ENTRY_DELIMITER).map(pyStrip).filter(Boolean));
}

export function serializeEntries(entries: readonly string[]): string {
  return entries.join(ENTRY_DELIMITER);
}

/** The size Hermes holds against its char limit: code points of the joined file (memory_tool_store.py:316-317). */
export function charCount(entries: readonly string[]): number {
  return codePoints(serializeEntries(entries));
}

/** Code points of one text, as Python's `len` (a lone surrogate counts as one). */
export function codePoints(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
    }
    count += 1;
  }
  return count;
}

export function dedupe(entries: readonly string[]): string[] {
  return [...new Set(entries)];
}

/** One entry as Nerve is shown it: on one line. */
export function renderEntry(entry: string): string {
  return entry.replace(/\r?\n/g, LINE_BREAK_MARK);
}

/** A memory file as Nerve reads it. Empty when there are no entries. */
export function renderMemoryFile(name: MemoryFileName, entries: readonly string[]): string {
  if (entries.length === 0) return '';
  const lines = entries.map((entry) => `- ${renderEntry(entry)}`);
  return `${name === 'MEMORY.md' ? `## ${MEMORY_SECTION}\n` : ''}${lines.join('\n')}\n`;
}

const HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const BULLET = /^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+(.*)$/;
const INDENTED = /^(?: {2,}|\t)\S/;

/**
 * The entries in text Nerve wrote back. `known` are the entries it may have been shown (the file
 * now, and what was last read): a line that reads exactly as one of them was shown maps back to it.
 *
 * - A `#` heading is dropped (Hermes has no sections).
 * - A list line (`- `, `* `, `+ `, `1. `) is an entry.
 * - An indented line right after an entry continues it, as in markdown.
 * - Any other non-empty line is an entry of its own.
 */
export function parseMemoryMarkdown(text: string, known: Iterable<string>): string[] {
  const shown = new Map<string, string>();
  for (const entry of known) {
    const line = renderEntry(entry);
    if (!shown.has(line)) shown.set(line, entry);
  }
  const fromLine = (line: string): string => shown.get(line) ?? shown.get(pyStrip(line)) ?? pyStrip(line.split(LINE_BREAK_MARK).join('\n'));

  const entries: string[] = [];
  // The entry an indented line continues: only right after an entry line
  let open = false;
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (!pyStrip(line)) {
      open = false;
      continue;
    }
    if (HEADING.test(line)) {
      open = false;
      continue;
    }
    if (open && INDENTED.test(line) && !BULLET.test(line)) {
      const last = entries.length - 1;
      entries[last] = `${entries[last]}\n${pyStrip(line)}`;
      continue;
    }
    const bullet = BULLET.exec(line);
    const entry = fromLine(bullet ? bullet[1] : line);
    if (entry) {
      entries.push(entry);
      open = true;
    } else {
      open = false;
    }
  }
  return dedupe(entries.filter(Boolean));
}

/**
 * The entries to write, from what the writer last read (`base`), the file now (`current`) and what
 * the writer sent (`next`): the writer's list, without an entry Hermes removed since it read, plus
 * the entries Hermes added since, at the end. With no `base` (the writer read nothing on this
 * connection), the writer's list as sent.
 *
 * An entry the writer changed while Hermes changed it too ends up twice (both texts), never lost.
 */
export function mergeEntries(base: readonly string[] | null, current: readonly string[], next: readonly string[]): string[] {
  if (base === null) return dedupe(next);
  const before = new Set(base);
  const now = new Set(current);
  const sent = new Set(next);
  const kept = next.filter((entry) => !(before.has(entry) && !now.has(entry)));
  const addedMeanwhile = current.filter((entry) => !before.has(entry) && !sent.has(entry));
  return dedupe([...kept, ...addedMeanwhile]);
}
