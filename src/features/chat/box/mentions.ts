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

const MENTION_BODY = /[A-Za-z0-9_-]/;

const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;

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
    if (!code && char === '@' && (at === 0 || /[\s(<[{]/.test(text[at - 1]))
      && !insideUrl(at)) {
      while (indentedAt < indented.length && indented[indentedAt].end <= at) indentedAt += 1;
      const block = indented[indentedAt];
      if (block && at >= block.start) {
        at += 1;
        continue;
      }
      let end = at + 1;
      while (end < text.length && MENTION_BODY.test(text[end])) end += 1;
      yield { start: at, end };
      at = end;
    } else at += 1;
  }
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
  let end = mention.start + 1;
  while (end < text.length && MENTION_BODY.test(text[end])) end += 1;
  const suffix = text.slice(end);
  const inserted = `@${agentId}${suffix ? '' : ' '}`;
  return {
    text: text.slice(0, mention.start) + inserted + suffix,
    caret: mention.start + inserted.length + (/^\s/.test(suffix) ? 1 : 0),
  };
}
