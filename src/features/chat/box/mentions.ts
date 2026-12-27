export interface MentionAgent {
  id: string;
  name: string;
}

export interface MentionQuery {
  query: string;
  start: number;
}

interface MentionToken {
  start: number;
  end: number;
}

/** A name may be written in any script, so the token follows Unicode letters, marks and digits. */
const MENTION_BODY = /[\p{L}\p{M}\p{N}_-]/u;

/** Where a sigil body starting at the given offset ends, stepping whole code points. */
export function bodyEnd(text: string, from: number): number {
  let end = from;
  while (end < text.length) {
    const char = String.fromCodePoint(text.codePointAt(end)!);
    if (!MENTION_BODY.test(char)) break;
    end += char.length;
  }
  return end;
}

const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;

const LIST_ITEM = /^(?:[-*+]|\d+[.)])\s+/;

/** A line of one repeated marker is a thematic break, which no list item can start. */
const THEMATIC_BREAK = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;

/** The column at which an indented line's content starts; a tab reaches the next stop. */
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
 * Four spaces or a tab after a blank line open Markdown code, which stays literal; a plain line closes it.
 * Inside a list item the text may be indented under its marker without being code, so an indented
 * line stays prose until it passes the marker's content column by four.
 */
function indentedCodeRanges(text: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  const lines = text.split('\n');
  let start = -1;
  let offset = 0;
  /** Content column of the list item holding the current lines, or 0 outside a list. */
  let listColumn = 0;
  let blank = true;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const blankLine = line.trim() === '';
    const width = indentWidth(line);
    const marker = LIST_ITEM.exec(line);
    const thematic = THEMATIC_BREAK.test(line);
    const indented = width >= 4;
    if (!blankLine && width === 0) listColumn = marker && !thematic ? marker[0].length : 0;
    else if (!blankLine && thematic) listColumn = 0;
    else if (!blankLine && marker && width >= listColumn) listColumn = width + marker[0].length;
    // A line back at or outside the marker column ends the list item it was written under
    else if (!blankLine && width < listColumn) listColumn = 0;
    const opensCode = indented && blank
      && (listColumn === 0 ? width >= 4 : width >= listColumn + 4);
    if (start < 0) {
      if (opensCode) start = offset;
    } else if (!indented && !blankLine) {
      ranges.push({ start, end: offset });
      start = -1;
    }
    blank = blankLine;
    offset += line.length + 1;
  }
  if (start >= 0) ranges.push({ start, end: text.length });
  return ranges;
}

/**
 * Scan native text once for references that open with one sigil (@ mentions, $ skills), leaving
 * Markdown code and embedded email/URL markers alone.
 */
export function* sigilTokens(text: string, sigil: string): Generator<MentionToken> {
  let code = '';
  let fenced = false;
  let lineStart = 0;
  let segment = 0;
  let walked = 0;
  const indented = indentedCodeRanges(text);
  let indentedAt = 0;
  /** Where the whitespace-delimited segment holding `at` starts; the walk only moves forward. */
  const segmentStart = (at: number): number => {
    while (walked < at) {
      if (/\s/.test(text[walked])) segment = walked + 1;
      walked += 1;
    }
    return segment;
  };
  /** A reference inside a URL path stays literal, so a shared link keeps pointing where it did. */
  const insideUrl = (at: number): boolean => URL_SCHEME.test(text.slice(segmentStart(at), at));
  for (let at = 0; at < text.length;) {
    // A code block stays literal throughout, so its backticks never open inline code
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
    if (!code && char === '\\') {
      at += text[at + 1] === '\n' ? 1 : 2;
      continue;
    }
    if (char === '`' || char === '~') {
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
    if (!code && char === sigil && (at === 0 || /[\s(<[{]/.test(text[at - 1]))
      && !insideUrl(at)) {
      while (indentedAt < indented.length && indented[indentedAt].end <= at) indentedAt += 1;
      const block = indented[indentedAt];
      if (block && at >= block.start) {
        at += 1;
        continue;
      }
      const end = bodyEnd(text, at + 1);
      yield { start: at, end };
      at = end;
    } else at += 1;
  }
}

/** The @ agent references of a text. */
export function* mentionTokens(text: string): Generator<MentionToken> {
  yield* sigilTokens(text, '@');
}

export function getMentionQuery(text: string, cursor: number): MentionQuery | null {
  for (const token of mentionTokens(text)) {
    if (token.start >= cursor) break;
    if (cursor <= token.end) {
      const query = text.slice(token.start + 1, cursor);
      return query.length <= 64 ? { query, start: token.start } : null;
    }
  }
  return null;
}

export function filterMentionAgents(query: string, agents: readonly MentionAgent[]): MentionAgent[] {
  const needle = query.toLowerCase();
  if (!needle) return [...agents];
  const byId: MentionAgent[] = [];
  const byName: MentionAgent[] = [];
  const within: MentionAgent[] = [];
  for (const agent of agents) {
    const id = agent.id.toLowerCase();
    const name = agent.name.toLowerCase();
    if (id.startsWith(needle)) byId.push(agent);
    else if (name.startsWith(needle)) byName.push(agent);
    else if (id.includes(needle) || name.includes(needle)) within.push(agent);
  }
  return [...byId, ...byName, ...within];
}

export function applyMention(text: string, mention: MentionQuery, agentId: string): { text: string; caret: number } {
  const end = bodyEnd(text, mention.start + 1);
  const suffix = text.slice(end);
  const inserted = '@' + agentId + (suffix ? '' : ' ');
  return {
    text: text.slice(0, mention.start) + inserted + suffix,
    caret: mention.start + inserted.length + (/^\s/.test(suffix) ? 1 : 0),
  };
}
