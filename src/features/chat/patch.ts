/**
 * Reads a diff somebody wrote as text (`git diff`, or the few lines of one that an agent puts into an
 * answer) as files with their changed lines.
 */

import type { ChangedLine } from './lineChanges';

/** Where the next lines stand in the file, between two parts of a diff. */
export interface PatchPlace {
  kind: 'place';
  text: string;
}

export interface PatchFile {
  /** Empty when the text names no file. */
  path: string;
  rows: (ChangedLine | PatchPlace)[];
  /** The file's part of the diff, as it was written. */
  source: string;
}

/** Where a part begins in the new file, and what git writes behind it: often the function it is in. */
const PART = /^@@+ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@+ ?(.*)$/;
/** What git says about a file before its lines. */
const ABOUT = /^(?:index [\da-f]+\.\.|(?:new|deleted) file mode |(?:old|new) mode |(?:dis)?similarity index |copy (?:from|to) )/;

/** The path of a `---` or `+++` line, without git's letter, its quotes and a date after a tab. */
function pathOf(words: string): string {
  const path = words.split('\t')[0].trim().replace(/^"(.*)"$/, '$1');
  return path === '/dev/null' ? '' : path.replace(/^[ab]\//, '');
}

/** The words for where a part stands. The counts in its heading are not used: an agent often gets them wrong. */
function placeOf(heading: string): string {
  const part = PART.exec(heading);
  if (!part) return heading.replace(/^@@+\s*|\s*@@+$/g, '');
  const within = part[2].trim();
  return `Line ${part[1]}${within && `, ${within}`}`;
}

/** The files of a diff, or null when no line of the text was added or removed. */
export function parsePatch(text: string): PatchFile[] | null {
  const lines = text.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n');
  const files: PatchFile[] = [];
  let file: PatchFile | undefined;
  const begin = (path: string): PatchFile => {
    // The first lines of `git diff` name a file that has no lines yet
    if (file && file.rows.length === 0) file.path = path || file.path;
    else {
      file = { path, rows: [], source: '' };
      files.push(file);
    }
    return file;
  };

  lines.forEach((line, at) => {
    const names = /^--- \S/.test(line) && /^\+\+\+ \S/.test(lines[at + 1] ?? '');
    const git = /^diff --git (?:"?a\/.*?"?) "?b\/(.*?)"?$/.exec(line);
    if (git || names) {
      begin(git ? git[1] : pathOf(lines[at + 1].slice(4)) || pathOf(line.slice(4))).source += `${line}\n`;
      return;
    }
    const open = file ?? begin('');
    open.source += `${line}\n`;
    if (/^\+\+\+ \S/.test(line) && /^--- \S/.test(lines[at - 1] ?? '')) return;
    if (ABOUT.test(line) || line.startsWith('\\ No newline')) return;
    if (line.startsWith('@@')) {
      const place = placeOf(line);
      // The first part of a file needs no line above it that only says "Line 1"
      if (open.rows.length > 0 || place.includes(', ')) open.rows.push({ kind: 'place', text: place || 'Further down' });
    } else if (/^(?:rename from |rename to |Binary files )/.test(line)) open.rows.push({ kind: 'place', text: line });
    else if (line.startsWith('+')) open.rows.push({ kind: 'added', text: line.slice(1) });
    else if (line.startsWith('-')) open.rows.push({ kind: 'removed', text: line.slice(1) });
    else open.rows.push({ kind: 'same', text: line.startsWith(' ') ? line.slice(1) : line });
  });

  const found = files.filter(({ rows }) => rows.length > 0).map((one) => ({ ...one, source: one.source.trimEnd() }));
  return found.some(({ rows }) => rows.some(({ kind }) => kind === 'added' || kind === 'removed')) ? found : null;
}
