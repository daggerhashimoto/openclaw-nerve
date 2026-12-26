export type MentionKind = '@' | '$';

export interface MentionOption {
  id: string;
  name: string;
  letters?: string;
}

interface MentionToken {
  kind: MentionKind;
  start: number;
  end: number;
}

export interface MentionQuery extends MentionToken {
  query: string;
}

const MENTION_BODY = /[A-Za-z0-9_-]/;
const SKILL_BODY = /[\p{L}\p{M}\p{N}_:-]/u;

/** OpenClaw references have a letter and are not shell variables or prices. */
export function isSkillName(name: string) {
  return /^[\p{L}_][\p{L}\p{M}\p{N}_:-]*$/u.test(name) && /\p{L}/u.test(name)
    && !name.endsWith(':') && !/^[A-Z_][A-Z0-9_]*$/.test(name);
}

// A second skill starts after whitespace; a math closer follows a non-space.
const INLINE_MATH = /\$(?!\s)(?:\\[^\n]|[^$\\\n])*(?<!\s)\$/y;

const INDENTED_LINE = /^(?: {4}|\t)/;

/** Four spaces or a tab after a blank line open Markdown code, which stays literal; a plain line closes it. */
function indentedCodeRanges(text: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  const lines = text.split('\n');
  let start = -1;
  let offset = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const indented = INDENTED_LINE.test(line);
    if (start < 0) {
      if (indented && (index === 0 || lines[index - 1].trim() === '')) start = offset;
    } else if (!indented && line.trim() !== '') {
      ranges.push({ start, end: offset });
      start = -1;
    }
    offset += line.length + 1;
  }
  if (start >= 0) ranges.push({ start, end: text.length });
  return ranges;
}

/** Scan native text once, leaving Markdown code and embedded email/URL markers alone. */
export function* mentionTokens(text: string): Generator<MentionToken> {
  if (!text.includes('@') && !text.includes('$')) return;
  let code = '';
  let fenced = false;
  let lineStart = 0;
  const indented = indentedCodeRanges(text);
  let indentedAt = 0;
  for (let at = 0; at < text.length;) {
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
    if (!code && (char === '@' || char === '$') && (at === 0 || /[\s(<[{]/.test(text[at - 1]))) {
      while (indentedAt < indented.length && indented[indentedAt].end <= at) indentedAt += 1;
      const block = indented[indentedAt];
      if (block && at >= block.start) {
        at += 1;
        continue;
      }
      if (char === '$') {
        if (text[at + 1] === '$') {
          const close = text.indexOf('$$', at + 2);
          if (close < 0) return;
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
      let end = at + 1;
      const body = char === '$' ? SKILL_BODY : MENTION_BODY;
      while (end < text.length && body.test(text[end])) end += 1;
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
