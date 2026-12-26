import { mentionTokens } from './mentions';
import { isKnownSlashCommand, slashTokenEnd } from './slashCommands';

export type PillKind = 'mention' | 'command';

export type PillSegment =
  | { kind: 'pill'; pill: PillKind; text: string }
  | { kind: 'text'; text: string };

export function pillSegments(text: string, agentIds: ReadonlySet<string>): PillSegment[] {
  const segments: PillSegment[] = [];
  let taken = 0;
  const commandEnd = slashTokenEnd(text);
  const command = text.slice(0, commandEnd);
  if (isKnownSlashCommand(command.toLowerCase())) {
    segments.push({ kind: 'pill', pill: 'command', text: command });
    taken = commandEnd;
  }
  for (const token of mentionTokens(text)) {
    const word = text.slice(token.start, token.end);
    if (!agentIds.has(word.slice(1).toLowerCase())) continue;
    if (token.start > taken) segments.push({ kind: 'text', text: text.slice(taken, token.start) });
    segments.push({ kind: 'pill', pill: 'mention', text: word });
    taken = token.end;
  }
  if (taken < text.length) segments.push({ kind: 'text', text: text.slice(taken) });
  return segments;
}
