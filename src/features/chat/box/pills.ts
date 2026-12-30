import { mentionTokens } from './mentions';
import { isKnownSlashCommand, slashTokenEnd } from './slashCommands';

type PillSegment =
  | { kind: 'pill'; pill: 'mention' | 'command' | 'skill'; text: string }
  | { kind: 'text'; text: string };

/** The mirror paints complete references even with the picker closed or skills offline. */
export function pillSegments(text: string, agentIds: ReadonlySet<string>) {
  const segments: PillSegment[] = [];
  let taken = 0;
  if (text.startsWith('/')) {
    const command = text.slice(0, slashTokenEnd(text));
    if (isKnownSlashCommand(command.toLowerCase())) {
      segments.push({ kind: 'pill', pill: 'command', text: command });
      taken = command.length;
    }
  }
  for (const { start, end, kind } of mentionTokens(text)) {
    if (end === start + 1) continue;
    const word = text.slice(start, end);
    if (kind === '@' && !agentIds.has(word.slice(1).toLowerCase())) continue;
    if (start > taken) segments.push({ kind: 'text', text: text.slice(taken, start) });
    segments.push({ kind: 'pill', pill: kind === '$' ? 'skill' : 'mention', text: word });
    taken = end;
  }
  if (taken < text.length) segments.push({ kind: 'text', text: text.slice(taken) });
  return segments;
}
