export type MentionKind = '@' | '$';

export interface MentionOption {
  id: string;
  name: string;
  letters?: string;
  /** The emblem of a skill. */
  emoji?: string;
}

interface MentionToken {
  kind: MentionKind;
  start: number;
  end: number;
}

export interface MentionQuery extends MentionToken {
  query: string;
}

/** What a reference may follow, besides the start of the text. */
const MENTION_BOUNDARY = /[\s(<[{]/;

/** A name may be written in any script. */
const MENTION_BODY = /[\p{L}\p{M}\p{N}_-]/u;
const SKILL_BODY = /[\p{L}\p{M}\p{N}_:-]/u;

/** OpenClaw references have a letter and are not shell variables or prices. */
export function isSkillName(name: string) {
  return /^[\p{L}_][\p{L}\p{M}\p{N}_:-]*$/u.test(name) && /\p{L}/u.test(name)
    && !name.endsWith(':') && !/^[A-Z_][A-Z0-9_]*$/.test(name);
}

/** Where the word at the given offset ends, in whole code points: half of a pair is no letter. */
function bodyEnd(text: string, from: number, body: RegExp): number {
  let end = from;
  while (end < text.length) {
    const char = String.fromCodePoint(text.codePointAt(end)!);
    if (!body.test(char)) break;
    end += char.length;
  }
  return end;
}

// A second skill starts after whitespace; a math closer follows a non-space.
const INLINE_MATH = /\$(?!\s)(?:\\[^\n]|[^$\\\n])*(?<!\s)\$/y;

const LIST_MARKER = /^(?:[-*+]|\d+[.)])\s+/;

/** `- - -` is a line across the page, not a list item. */
const THEMATIC_BREAK = /^(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,})$/;

/** The column at which the text of a line starts; a tab reaches the next stop of four. */
function indentWidth(line: string): number {
  let width = 0;
  for (const char of line) {
    if (char === ' ') width += 1;
    else if (char === '\t') width += 4 - (width % 4);
    else break;
  }
  return width;
}

/**
 * Four columns after a blank line open Markdown code, which stays literal; a line further left closes it.
 * In a list item they count from the item's own text, so a paragraph under its marker stays prose.
 */
function indentedCodeRanges(text: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  // The text columns of the list items around the current line, the innermost last
  const items: number[] = [];
  let start = -1;
  let codeColumn = 0;
  let blank = true;
  let offset = 0;
  for (const line of text.split('\n')) {
    const content = line.trim();
    if (content) {
      const width = indentWidth(line);
      if (start >= 0 && width < codeColumn) {
        ranges.push({ start, end: offset });
        start = -1;
      }
      if (start < 0) {
        while (items.length && width < items[items.length - 1]) items.pop();
        codeColumn = (items[items.length - 1] ?? 0) + 4;
        const marker = LIST_MARKER.exec(content);
        if (blank && width >= codeColumn) start = offset;
        else if (marker && width < codeColumn && !THEMATIC_BREAK.test(content)) items.push(width + marker[0].length);
      }
    }
    blank = !content;
    offset += line.length + 1;
  }
  if (start >= 0) ranges.push({ start, end: text.length });
  return ranges;
}

/**
 * Scan native text once, leaving Markdown code and embedded email/URL markers alone.
 * In `parsed` text, which Markdown was read from already, a backtick, a backslash, an indent and a `$$` are only characters.
 */
export function* mentionTokens(text: string, { parsed = false } = {}): Generator<MentionToken> {
  if (!text.includes('@') && !text.includes('$')) return;
  let code = '';
  let fenced = false;
  let lineStart = 0;
  let openFormula = false;
  const indented = parsed ? [] : indentedCodeRanges(text);
  let indentedAt = 0;
  let walked = 0;
  let link = false;
  /** A reference inside a URL stays literal, so a shared link keeps pointing where it did. The walk only moves forward. */
  const insideLink = (at: number) => {
    for (; walked < at; walked += 1) {
      if (/\s/.test(text[walked])) link = false;
      else if (text.startsWith('://', walked) && /[A-Za-z0-9+.-]/.test(text[walked - 1] ?? '')) link = true;
    }
    return link;
  };
  for (let at = 0; at < text.length;) {
    // Indented code is passed over whole, so a backtick in it opens nothing
    if (!code) {
      while (indentedAt < indented.length && indented[indentedAt].end <= at) indentedAt += 1;
      const block = indented[indentedAt];
      if (block && at >= block.start) {
        at = block.end;
        lineStart = at;
        continue;
      }
    }
    const char = text[at];
    if (char === '\n') {
      lineStart = ++at;
      continue;
    }
    if (!parsed && !code && char === '\\') {
      at += text[at + 1] === '\n' ? 1 : 2;
      continue;
    }
    if (!parsed && (char === '`' || char === '~')) {
      let end = at + 1;
      while (text[end] === char) end += 1;
      const marker = text.slice(at, end);
      const startsLine = at - lineStart <= 3 && /^ *$/.test(text.slice(lineStart, at));
      if (code) {
        if (fenced) {
          const lineEnd = text.indexOf('\n', end);
          if (startsLine && char === code[0] && marker.length >= code.length
            && text.slice(end, lineEnd < 0 ? text.length : lineEnd).trim() === '') {
            code = '';
            fenced = false;
          }
        } else if (char === '`' && marker === code) code = '';
      } else if (char === '`' || (startsLine && marker.length >= 3)) {
        code = marker;
        fenced = startsLine && marker.length >= 3;
      }
      at = end;
      continue;
    }
    if (!code && (char === '@' || char === '$') && (at === 0 || MENTION_BOUNDARY.test(text[at - 1])) && !insideLink(at)) {
      if (!parsed && char === '$') {
        // The rest may still become a formula, so it offers no skill; an agent in it is still an agent
        if (openFormula) {
          at += 1;
          continue;
        }
        if (text[at + 1] === '$') {
          const close = text.indexOf('$$', at + 2);
          if (close < 0) {
            openFormula = true;
            at += 2;
            continue;
          }
          at = close + 2;
          lineStart = text.lastIndexOf('\n', at - 1) + 1;
          continue;
        }
        INLINE_MATH.lastIndex = at;
        if (INLINE_MATH.test(text)) {
          at = INLINE_MATH.lastIndex;
          continue;
        }
      }
      let end = bodyEnd(text, at + 1, char === '$' ? SKILL_BODY : MENTION_BODY);
      if (char === '$') {
        while (text[end - 1] === ':') end -= 1;
        if (end > at + 1 && !isSkillName(text.slice(at + 1, end))) {
          at = end;
          continue;
        }
      }
      yield { start: at, end, kind: char };
      at = end;
    } else at += 1;
  }
}

/** The same rule as in the walk above: a scheme, then `://`. */
const URL_START = /[A-Za-z0-9+.-]:\/\//;

/**
 * What a line that comes in pieces hands on to its next piece: a few characters that `mentionTokens` reads as it would the whole line.
 * They are the last ones, and stand for the URL the line is still in. Their number does not grow with the line.
 */
export function carryLine(before: string, piece: string): string {
  const line = before + piece;
  let word = line.length;
  while (word > 0 && !/\s/.test(line[word - 1])) word -= 1;
  return URL_START.test(line.slice(word)) ? `x://${line.slice(-1)}` : line.slice(-3);
}

/**
 * What a piece of a line hands back to the piece before it, as `carryLine` hands on: the few characters that decide whether a name goes on.
 * Colons end the name of a skill, unless more of it follows them.
 */
export function peekLine(piece: string, after: string): string {
  const line = piece + after;
  let at = 0;
  while (line[at] === ':') at += 1;
  return (at > 0 ? ':' : '') + (at < line.length ? String.fromCodePoint(line.codePointAt(at)!) : '');
}

export function getMentionQuery(text: string, cursor: number): MentionQuery | null {
  for (const token of mentionTokens(text)) {
    if (token.start >= cursor) break;
    if (cursor <= token.end) {
      const query = text.slice(token.start + 1, cursor);
      return query.length <= 128 ? { ...token, query } : null;
    }
  }
  return null;
}

export function filterMentions(query: string, options: readonly MentionOption[]) {
  const needle = query.toLowerCase();
  if (!needle) return options;
  const byId: MentionOption[] = [];
  const byName: MentionOption[] = [];
  const within: MentionOption[] = [];
  for (const option of options) {
    const id = option.id.toLowerCase();
    const name = option.name.toLowerCase();
    if (id.startsWith(needle)) byId.push(option);
    else if (name.startsWith(needle)) byName.push(option);
    else if (id.includes(needle) || name.includes(needle)) within.push(option);
  }
  return [...byId, ...byName, ...within];
}

export function applyMention(text: string, mention: MentionQuery, id: string) {
  const suffix = text.slice(mention.end);
  const inserted = `${mention.kind}${id}${suffix ? '' : ' '}`;
  return {
    text: text.slice(0, mention.start) + inserted + suffix,
    caret: mention.start + inserted.length + (/^\s/.test(suffix) ? 1 : 0),
  };
}
