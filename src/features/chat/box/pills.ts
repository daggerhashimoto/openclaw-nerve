import { mentionTokens } from './mentions';
import { skillTokens } from './skills';
import { isKnownSlashCommand, slashTokenEnd } from './slashCommands';

export type PillKind = 'mention' | 'command' | 'skill';

export type PillSegment =
  | { kind: 'pill'; pill: PillKind; text: string }
  | { kind: 'text'; text: string };

export function pillSegments(text: string, agentIds: ReadonlySet<string>, skillNames?: ReadonlySet<string>): PillSegment[] {
  const segments: PillSegment[] = [];
  let taken = 0;
  const commandEnd = slashTokenEnd(text);
  const command = text.slice(0, commandEnd);
  if (isKnownSlashCommand(command.toLowerCase())) {
    segments.push({ kind: 'pill', pill: 'command', text: command });
    taken = commandEnd;
  }
  const hits: Array<{ start: number; end: number; pill: PillKind; word: string }> = [];
  for (const token of mentionTokens(text)) {
    const word = text.slice(token.start, token.end);
    if (!agentIds.has(word.slice(1).toLowerCase())) continue;
    hits.push({ ...token, pill: 'mention', word });
  }
  if (skillNames) {
    for (const token of skillTokens(text)) {
      const word = text.slice(token.start, token.end);
      if (!skillNames.has(word.slice(1).toLowerCase())) continue;
      hits.push({ ...token, pill: 'skill', word });
    }
  }
  hits.sort((left, right) => left.start - right.start);
  for (const hit of hits) {
    if (hit.start < taken) continue;
    if (hit.start > taken) segments.push({ kind: 'text', text: text.slice(taken, hit.start) });
    segments.push({ kind: 'pill', pill: hit.pill, text: hit.word });
    taken = hit.end;
  }
  if (taken < text.length) segments.push({ kind: 'text', text: text.slice(taken) });
  return segments;
}
