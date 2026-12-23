/**
 * Changes to the text of a notes file (MEMORY.md or a daily file).
 *
 * Each one takes the text as it is and returns it with one piece put in, taken out or replaced. The
 * text is never taken apart into lines and joined again, so all of the rest stays as it was: blank
 * lines, spaces at the end of a line, and line ends, also when a file has both kinds.
 * @module
 */

export interface NoteLine {
  /** The line without its line end. */
  text: string;
  /** Where it starts in the file, in UTF-16 units. */
  start: number;
  /** Where it stops, its line end included. */
  end: number;
  /** Empty for a last line that has none. */
  lineEnd: '' | '\n' | '\r\n';
  /** Part of a fenced code block, the fences included. */
  code: boolean;
}

// A block can open in a list item, on the line of its bullet too.
const OPENING_FENCE = /^\s*(?:(?:[-*+]|\d{1,9}[.)])\s+)*(`{3,}|~{3,})([^]*)$/;
const CLOSING_FENCE = /^\s*(`{3,}|~{3,})\s*$/;

/**
 * Marks the fenced code blocks. A fence that nothing closes is an ordinary line. Markdown would take
 * the rest of the file as code, and deleting the section it is in would then delete all later ones.
 */
function markCode(lines: NoteLine[]): void {
  // The shortest fence of each kind known to have no closing one further down
  const unclosed = { '`': Infinity, '~': Infinity };
  for (let i = 0; i < lines.length; i += 1) {
    const [, fence, info] = OPENING_FENCE.exec(lines[i].text) ?? [];
    if (!fence) continue;
    const kind = fence[0] as '`' | '~';
    if (fence.length >= unclosed[kind] || (kind === '`' && info.includes('`'))) continue;

    let close = i + 1;
    while (close < lines.length) {
      const closing = CLOSING_FENCE.exec(lines[close].text)?.[1];
      if (closing?.[0] === kind && closing.length >= fence.length) break;
      close += 1;
    }
    if (close === lines.length) {
      unclosed[kind] = fence.length;
      continue;
    }
    for (let at = i; at <= close; at += 1) lines[at].code = true;
    i = close;
  }
}

export function readNoteLines(content: string): NoteLine[] {
  const lines: NoteLine[] = [];
  for (let start = 0; start < content.length;) {
    const newline = content.indexOf('\n', start);
    const end = newline === -1 ? content.length : newline + 1;
    const lineEnd = newline === -1 ? '' : content[newline - 1] === '\r' && newline > start ? '\r\n' : '\n';
    lines.push({ text: content.slice(start, end - lineEnd.length), start, end, lineEnd, code: false });
    start = end;
  }
  markCode(lines);
  return lines;
}

/** The title of a `## ` heading, else null. Four spaces make a line code, or part of the list item above it. */
export function sectionTitle(line: NoteLine): string | null {
  if (line.code) return null;
  const heading = /^\uFEFF? {0,3}## ([^]*)$/.exec(line.text);
  return heading?.[1].trim() || null;
}

/** The text of a bullet or a numbered line as the list shows it, without its bold and code marks, else null. */
export function itemText(line: NoteLine): string | null {
  if (line.code) return null;
  const trimmed = line.text.trim();
  if (!/^[-*]\s+/.test(trimmed) && !/^\d+\.\s/.test(trimmed)) return null;
  return trimmed.replace(/^[-*]\s+|^\d+\.\s+/, '').replace(/\*\*/g, '').replace(/`/g, '').trim() || null;
}

/** Takes out the first section with this title: its heading and everything up to the next one. */
export function deleteSection(content: string, title: string): string | null {
  const lines = readNoteLines(content);
  const heading = lines.findIndex((line) => sectionTitle(line) === title);
  if (heading === -1) return null;
  const next = lines.find((line, i) => i > heading && sectionTitle(line) !== null);
  return content.slice(0, lines[heading].start) + (next ? content.slice(next.start) : '');
}

/** Takes out the first bullet with this text, in the named section when one is named: that one line. */
export function deleteItem(content: string, item: string, section?: string): string | null {
  let current: string | null = null;
  for (const line of readNoteLines(content)) {
    const title = sectionTitle(line);
    if (title !== null) current = title;
    else if ((section === undefined || current === section) && itemText(line) === item) {
      return content.slice(0, line.start) + content.slice(line.end);
    }
  }
  return null;
}

/** The line end used at a line: its own, or the one before it when it is the last and has none. */
function lineEndAt(lines: NoteLine[], index: number): '\n' | '\r\n' {
  return lines[index]?.lineEnd || lines[index - 1]?.lineEnd || '\n';
}

/** Puts a bullet at the end of a section, or in a new section at the end of the file. */
export function appendItem(content: string, item: string, section: string): string {
  const lines = readNoteLines(content);
  const wanted = section.toLowerCase();
  const heading = lines.findIndex((line) => sectionTitle(line)?.toLowerCase() === wanted);

  if (heading === -1) {
    const lineEnd = lineEndAt(lines, lines.length - 1);
    const gap = content === '' ? '' : content.endsWith('\n') ? lineEnd : lineEnd + lineEnd;
    return `${content}${gap}## ${section}${lineEnd}- ${item}${lineEnd}`;
  }

  let last = heading;
  for (let i = heading + 1; i < lines.length && sectionTitle(lines[i]) === null; i += 1) {
    if (lines[i].text.trim()) last = i;
  }
  const lineEnd = lineEndAt(lines, last);
  const { end } = lines[last];
  // A last line without a line end gets one, and the new last line has none
  const added = lines[last].lineEnd ? `- ${item}${lineEnd}` : `${lineEnd}- ${item}`;
  return content.slice(0, end) + added + content.slice(end);
}

export interface TextRange {
  /** Where the range starts, in UTF-16 units. */
  at: number;
  /** What the caller read there. */
  baseContent: string;
  /** What is to stand there. */
  content: string;
}

export type RangeResult =
  | { ok: true; text: string }
  | { ok: false; status: 400 | 409; error: string };

/**
 * Replaces a range of the text, when it still reads as the caller read it. It is not looked for
 * anywhere else: the caller reads again and decides.
 */
export function replaceRange(text: string, { at, baseContent, content }: TextRange): RangeResult {
  if (baseContent === '' && (text !== '' || at !== 0)) {
    return { ok: false, status: 400, error: 'baseContent can only be empty when the whole file is' };
  }
  const end = at + baseContent.length;
  if (text.slice(at, end) !== baseContent) {
    return { ok: false, status: 409, error: 'The text changed since you read it' };
  }
  const next = text.slice(0, at) + content + text.slice(end);
  // Half of a character cannot be written down, and what stands beside it would be lost with it.
  if (Buffer.from(next).toString() !== next) {
    return { ok: false, status: 400, error: 'The range or the new text cuts a character in two' };
  }
  return { ok: true, text: next };
}
