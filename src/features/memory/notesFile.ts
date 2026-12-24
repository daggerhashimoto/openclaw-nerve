/**
 * Takes a notes file (MEMORY.md or a day of `memory/`) apart into sections and the lines people see.
 *
 * Every line keeps the place it came from, so a change can go back there and leave the rest of the file
 * alone (`notesEdit.ts`). The rules are those of the Memory page, which are close to Markdown but not
 * the same: a bullet is one line with everything indented under it, a paragraph is one line however it
 * is wrapped, and only a `## ` heading of the file itself starts a section, never one in a code block.
 *
 * It does not render Markdown and does not change the text. Offsets are UTF-16 units of the text that
 * was read, which is what `PUT /api/memories/text` counts in.
 */

/** A stretch of the file's text. The end is not part of it. */
export interface SourceRange {
  start: number;
  end: number;
}

/**
 * `item` is a bullet or a numbered item, `text` a paragraph, `heading` a heading inside a section. The
 * others are shown as they render and are changed as text. A `comment` renders as nothing.
 */
export type NotesLineKind = 'item' | 'text' | 'heading' | 'table' | 'code' | 'quote' | 'html' | 'comment' | 'rule';

export interface NotesLine extends SourceRange {
  kind: NotesLineKind;
  /**
   * What the edit box shows: the Markdown of the line itself, on one line, without its bullet. For the
   * kinds that open as text it is their source.
   */
  text: string;
  /** Where that text stands. Null when the line can only be changed as text. */
  own: SourceRange | null;
  /** What is indented under an item, without the indentation. Empty when there is nothing. */
  nested: string;
  /** `-` or `3.` on an item, `###` on a heading, else empty. */
  marker: string;
}

export interface NotesSection extends SourceRange {
  /** Null for what stands before the first `## `. */
  title: string | null;
  /** 0 for the first section of this title, 1 for the second. */
  occurrence: number;
  /** Where the section's text begins, after its heading or the title of the file. */
  bodyStart: number;
  lines: NotesLine[];
}

export interface NotesFile {
  text: string;
  /** The `# ` heading at the top, when it is the only one: the name of the file, and no note. */
  title: string | null;
  frontMatter: SourceRange | null;
  /** In the order of the file. The part before the first `## ` is there only when it holds lines, or when there is no other. */
  sections: NotesSection[];
}

/** The name of the part before the first `## ` of MEMORY.md. */
export const SAVED = 'Saved';

/** A line of the file as an editor counts them. */
interface Row extends SourceRange {
  /** Where the next row starts: after the line break, if there is one. */
  next: number;
  /** The text without its indentation and the spaces at its end. */
  words: string;
  /** Where those words start. */
  at: number;
  /** How far in they stand, with tabs to every fourth column. */
  indent: number;
}

function rowsOf(text: string): Row[] {
  const rows: Row[] = [];
  let start = text.startsWith('\uFEFF') ? 1 : 0;
  while (start < text.length) {
    const found = text.indexOf('\n', start);
    const next = found < 0 ? text.length : found + 1;
    const end = found < 0 ? next : found > start && text[found - 1] === '\r' ? found - 1 : found;
    let at = start;
    let indent = 0;
    for (; at < end && (text[at] === ' ' || text[at] === '\t'); at++) indent += text[at] === '\t' ? 4 - (indent % 4) : 1;
    rows.push({ start, end, next, words: text.slice(at, end).trimEnd(), at, indent });
    start = next;
  }
  return rows;
}

const HEADING = /^(#{1,6})(?:[ \t]+(.*?))??(?:[ \t]+#+)?$/;
const RULE = /^(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const FENCE = /^(?:(`{3,})[^`]*|(~{3,}).*)$/;
const ITEM = /^([-*+]|\d{1,9}[.)])(?:([ \t]+)(.*))?$/;
const UNDERLINE = /^(?:=+|-+)$/;
const TABLE_RULE = /^\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?$/;
/** Tags that start a block of HTML, which then runs up to a blank line. */
const HTML_BLOCK = /^<\/?(?:address|article|aside|blockquote|body|center|col|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|hr|html|iframe|li|link|main|menu|nav|ol|optgroup|option|p|param|section|summary|table|tbody|td|tfoot|th|thead|title|tr|ul)(?:[ \t/>]|$)/i;
/** Any other tag does so when it has the row to itself. */
const LONE_TAG = /^(?:<[a-z][a-z0-9-]*(?:[ \t]+[^<>]*)?\/?>|<\/[a-z][a-z0-9-]*[ \t]*>)$/i;
const SETTING = /^[\w-]+[ \t]*:(?:[ \t]|$)/;
const RAW_TAG = /^<(script|pre|style|textarea)(?:[ \t>]|$)/i;

const cellsIn = (words: string) => words.replace(/^\|/, '').replace(/\|$/, '').replace(/\\\|/g, '').split('|').length;

function startsTable(rows: Row[], i: number): boolean {
  const head = rows[i].words;
  const rule = rows[i + 1]?.words ?? '';
  return (head.includes('|') || rule.includes('|')) && TABLE_RULE.test(rule) && rows[i + 1].indent < 4
    && !ITEM.test(rule) && cellsIn(head) === cellsIn(rule);
}

/** Whether a row starts something of its own, whatever stands above it. Lists and tables have rules of their own. */
function startsBlock(words: string): boolean {
  return words === '' || words[0] === '>' || RULE.test(words) || HEADING.test(words) || FENCE.test(words)
    || words.startsWith('<!--') || RAW_TAG.test(words) || HTML_BLOCK.test(words);
}

/** Whether a row is something else than the next words of a paragraph. */
function interruptsText(rows: Row[], i: number): boolean {
  const item = ITEM.exec(rows[i].words);
  // In the middle of a paragraph "1984. A year" is a sentence, and only a 1 starts a list.
  if (item?.[3] && (item[1].length === 1 || /^1[.)]$/.test(item[1]))) return true;
  return startsBlock(rows[i].words) || startsTable(rows, i);
}

/** Whether a row leaves the item, quote or table above it, when nothing but its words could keep it there. */
function leavesBlock(words: string): boolean {
  return startsBlock(words) || ITEM.test(words);
}

/** What closes the block of code that a row opens. */
function fenceEnd(opening: string): RegExp {
  const length = /^(?:`+|~+)/.exec(opening)?.[0].length ?? 3;
  return new RegExp(`^${opening[0]}{${length},}$`);
}

/** The row after a fenced block of code, which runs to the end of the file when nothing closes it. */
function endOfFence(rows: Row[], first: number): number {
  const closes = fenceEnd(rows[first].words);
  for (let i = first + 1; i < rows.length; i++) if (rows[i].indent < 4 && closes.test(rows[i].words)) return i + 1;
  return rows.length;
}

function endOfHtml(rows: Row[], first: number): number {
  const { words } = rows[first];
  const raw = RAW_TAG.exec(words);
  const closes = words.startsWith('<!--') ? '-->' : raw ? `</${raw[1].toLowerCase()}>` : null;
  for (let i = first; i < rows.length; i++) {
    if (closes === null ? rows[i].words === '' : rows[i].words.toLowerCase().includes(closes)) return closes === null ? i : i + 1;
  }
  return rows.length;
}

/** The row after a paragraph that starts at a row. */
function endOfText(rows: Row[], first: number): number {
  let i = first + 1;
  while (i < rows.length && !(rows[i].indent < 4 && interruptsText(rows, i)) && rows[i].words !== '') {
    if (rows[i].indent < 4 && UNDERLINE.test(rows[i].words)) break;
    i++;
  }
  return i;
}

/**
 * The row after an item. What is indented further than its bullet belongs to it, also after a blank
 * row. A row that is not indented still does when it goes on with the item's last sentence.
 */
function endOfItem(rows: Row[], first: number): number {
  const { indent, words } = rows[first];
  let end = first + 1;
  let closes: RegExp | null = null;
  let openText = false;
  // What a row that belongs to the item leaves open: a block of code, a sentence, or nothing.
  const read = (content: string) => {
    if (closes) {
      if (closes.test(content)) closes = null;
      openText = false;
    } else if (FENCE.test(content)) {
      closes = fenceEnd(content);
      openText = false;
    } else {
      const inner = ITEM.exec(content);
      openText = inner ? inner[3] !== undefined : content !== '' && !HEADING.test(content) && !RULE.test(content);
    }
  };
  read(ITEM.exec(words)?.[3] ?? '');
  for (let i = first + 1; i < rows.length; i++) {
    const row = rows[i];
    if (row.words === '') {
      openText = false;
      continue;
    }
    if (row.indent <= indent && (!openText || leavesBlock(row.words) || startsTable(rows, i))) break;
    if (row.indent > indent) read(row.words);
    end = i + 1;
  }
  return end;
}

/** Several rows as one, the way an edit box shows them. */
const joined = (rows: Row[]) => rows.map((row) => row.words).filter(Boolean).join(' ');

function outdented(text: string, rows: Row[]): string {
  const indent = Math.min(...rows.filter((row) => row.words !== '').map((row) => row.indent));
  return rows.map((row) => {
    let at = row.start;
    for (let columns = 0; at < row.at && columns < indent; at++) columns += text[at] === '\t' ? 4 - (columns % 4) : 1;
    return text.slice(at, row.end);
  }).join('\n').trimEnd();
}

function itemLine(text: string, rows: Row[], first: number, end: number): NotesLine {
  const [, marker, gap = '', words = ''] = ITEM.exec(rows[first].words)!;
  const range = { start: rows[first].start, end: rows[end - 1].end };
  const at = rows[first].at + marker.length + gap.length;
  // A block of code or a table right after the bullet leaves nothing that could stand in an edit box.
  const opensBlock = FENCE.test(words) || (words.includes('|') && end > first + 1 && TABLE_RULE.test(rows[first + 1].words));
  if (opensBlock) {
    return { ...range, kind: 'item', text: text.slice(at, range.end), own: null, nested: '', marker };
  }
  let ownEnd = first + 1;
  if (words !== '') while (ownEnd < end && !interruptsText(rows, ownEnd) && !UNDERLINE.test(rows[ownEnd].words)) ownEnd++;
  let restStart = ownEnd;
  while (restStart < end && rows[restStart].words === '') restStart++;
  const last = rows[ownEnd - 1];
  return {
    ...range, kind: 'item', marker,
    text: [words, ...rows.slice(first + 1, ownEnd).map((row) => row.words)].join(' '),
    own: { start: at, end: ownEnd === first + 1 ? at + words.length : last.at + last.words.length },
    nested: restStart < end ? outdented(text, rows.slice(restStart, end)) : '',
  };
}

/** The row after the front matter, or 0. It has to read as settings all through: a rule at the top hides no notes. */
function endOfFrontMatter(rows: Row[]): number {
  if (rows[0]?.words !== '---' || rows[0].indent > 0 || !SETTING.test(rows[1]?.words ?? '')) return 0;
  for (let i = 1; i < rows.length; i++) {
    const { words, indent } = rows[i];
    if (indent === 0 && /^(?:---|\.\.\.)$/.test(words)) return i + 1;
    if (indent === 0 && words !== '' && !SETTING.test(words) && !/^(?:- |#)/.test(words)) return 0;
  }
  return 0;
}

/** Takes the text of a file apart. */
export function parseNotes(text: string): NotesFile {
  const rows = rowsOf(text);
  const counts = new Map<string | null, number>();
  const newSection = (title: string | null, start: number, bodyStart: number): NotesSection => {
    const occurrence = counts.get(title) ?? 0;
    counts.set(title, occurrence + 1);
    return { title, occurrence, start, bodyStart, end: text.length, lines: [] };
  };

  let i = endOfFrontMatter(rows);
  const frontMatter = i > 0 ? { start: rows[0].start, end: rows[i - 1].end } : null;
  const top = i > 0 ? rows[i - 1].next : rows[0]?.start ?? 0;
  const sections = [newSection(null, top, top)];
  let topHeadings = 0;

  const block = (kind: NotesLineKind, first: number, end: number): NotesLine => {
    const range = { start: rows[first].start, end: rows[end - 1].end };
    return { ...range, kind, text: text.slice(range.start, range.end), own: null, nested: '', marker: '' };
  };

  while (i < rows.length) {
    const row = rows[i];
    const { words } = row;
    const section = sections[sections.length - 1];
    let end = i + 1;
    if (words === '') {
      i = end;
      continue;
    }

    const heading = row.indent < 4 ? HEADING.exec(words) : null;
    if (heading) {
      const title = heading[2] ?? '';
      if (heading[1] === '##') {
        section.end = row.start;
        sections.push(newSection(title, row.start, row.next));
      } else {
        const start = row.at + heading[1].length + (/^[ \t]*/.exec(words.slice(heading[1].length))?.[0].length ?? 0);
        if (heading[1] === '#') topHeadings++;
        section.lines.push({
          start: row.start, end: row.end, kind: 'heading', text: title, own: { start, end: start + title.length }, nested: '', marker: heading[1],
        });
      }
    } else if (row.indent >= 4) {
      while (end < rows.length && (rows[end].indent >= 4 || rows[end].words === '')) end++;
      while (rows[end - 1].words === '') end--;
      section.lines.push(block('code', i, end));
    } else if (FENCE.test(words)) {
      end = endOfFence(rows, i);
      section.lines.push(block('code', i, end));
    } else if (RULE.test(words)) {
      section.lines.push(block('rule', i, end));
    } else if (words[0] === '>') {
      while (end < rows.length && (rows[end].words[0] === '>' || !(leavesBlock(rows[end].words) || startsTable(rows, end)))) end++;
      section.lines.push(block('quote', i, end));
    } else if (words.startsWith('<!--') || RAW_TAG.test(words) || HTML_BLOCK.test(words) || LONE_TAG.test(words)) {
      end = endOfHtml(rows, i);
      const line = block('html', i, end);
      section.lines.push(/^\s*<!--(?:(?!-->)[\s\S])*-->\s*$/.test(line.text) ? { ...line, kind: 'comment' } : line);
    } else if (ITEM.test(words)) {
      end = endOfItem(rows, i);
      section.lines.push(itemLine(text, rows, i, end));
    } else if (startsTable(rows, i)) {
      end = i + 2;
      while (end < rows.length && rows[end].indent < 4 && !leavesBlock(rows[end].words) && !LONE_TAG.test(rows[end].words)) end++;
      section.lines.push(block('table', i, end));
    } else {
      end = endOfText(rows, i);
      const own = rows.slice(i, end);
      const last = own[own.length - 1];
      const line = { text: joined(own), own: { start: row.at, end: last.at + last.words.length }, nested: '' };
      // Words over a row of dashes or equal signs are a heading, written the old way.
      const underline = rows[end]?.indent < 4 && UNDERLINE.test(rows[end].words) ? rows[end] : null;
      if (underline) {
        end++;
        if (underline.words[0] === '=') topHeadings++;
        section.lines.push({ ...line, start: row.start, end: underline.end, kind: 'heading', marker: underline.words[0] === '=' ? '#' : '##' });
      } else {
        section.lines.push({ ...line, start: row.start, end: last.end, kind: 'text', marker: '' });
      }
    }
    i = end;
  }

  const [before, ...rest] = sections;
  const [first] = before.lines;
  const named = first?.kind === 'heading' && first.marker === '#' && topHeadings === 1;
  if (named) {
    before.lines.shift();
    before.bodyStart = rows.find((row) => row.start >= first.end)?.start ?? text.length;
  }
  return {
    text, frontMatter,
    title: named ? first.text : null,
    sections: before.lines.length > 0 || rest.length === 0 ? sections : rest,
  };
}

/** A heading without the signs of bold, code and links. */
export function plainTitle(heading: string): string {
  return heading.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*`]|(?<!\w)_|_(?!\w)/g, '').trim() || heading;
}

/** Whether a line is a note of its own, and not a heading or something that does not show. */
export function isNote(line: NotesLine): boolean {
  return line.kind !== 'heading' && line.kind !== 'rule' && line.kind !== 'comment';
}

export function notesIn(file: NotesFile): number {
  return file.sections.reduce((count, section) => count + section.lines.filter(isNote).length, 0);
}
