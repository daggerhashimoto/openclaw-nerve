/**
 * A file as a page to read: its name, what it says first, and its parts with their headings. Where each
 * part begins is kept, so that Edit can open the editor there. It does not render and does not change
 * the text.
 */

import { parseNotes } from '@/features/memory/notesFile';

export interface FilePart {
  /** Null for what stands before the first heading. */
  title: string | null;
  /** Where it begins in the file, at its heading. */
  start: number;
  /** The first paragraph of a file, when it stands before any heading. */
  lead: string;
  /** The Markdown under the heading. */
  body: string;
}

export interface FilePageText {
  /** The one `# ` heading of the file, else null. */
  title: string | null;
  /** The settings between two rows of dashes at the top, as they are written. */
  frontMatter: string;
  parts: FilePart[];
}

/** Bold, code and links in a heading, without their signs. */
function bare(heading: string): string {
  return heading.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*`]|(?<!\w)_|_(?!\w)/g, '').trim() || heading;
}

export function readFilePage(text: string): FilePageText {
  const notes = parseNotes(text);
  const parts = notes.sections.map((section): FilePart => {
    const first = section.lines[0];
    const leads = section.title === null && first?.kind === 'text';
    return {
      title: section.title === null ? null : bare(section.title),
      start: section.title === null ? first?.start ?? section.start : section.start,
      lead: leads ? text.slice(first.start, first.end) : '',
      body: text.slice(leads ? first.end : section.bodyStart, section.end).replace(/^\s*\n|\s+$/g, ''),
    };
  });
  return {
    title: notes.title === null ? null : bare(notes.title),
    frontMatter: notes.frontMatter ? text.slice(notes.frontMatter.start, notes.frontMatter.end) : '',
    parts: parts.filter((part) => part.title !== null || part.lead !== '' || part.body !== ''),
  };
}

export interface PathLinksPage {
  prefixes: { paths: string[]; start: number };
  aliases: { pairs: [short: string, path: string][]; start: number };
}

/** The two parts of CHAT_PATH_LINKS.json, or null when it cannot be read as that. */
export function readPathLinks(text: string): PathLinksPage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const { prefixes = [], aliases = {} } = parsed as { prefixes?: unknown; aliases?: unknown };
  if (!Array.isArray(prefixes) || !aliases || typeof aliases !== 'object' || Array.isArray(aliases)) return null;
  /** The line of a name, or the top. */
  const lineOf = (name: string) => {
    const at = text.search(new RegExp(`"${name}"\\s*:`));
    return at < 0 ? 0 : text.lastIndexOf('\n', at) + 1;
  };
  return {
    prefixes: { paths: prefixes.filter((path): path is string => typeof path === 'string'), start: lineOf('prefixes') },
    aliases: {
      pairs: Object.entries(aliases).filter((pair): pair is [string, string] => typeof pair[1] === 'string'),
      start: lineOf('aliases'),
    },
  };
}
