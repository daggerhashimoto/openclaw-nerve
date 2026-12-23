import type { AttentionItem } from './types';

/** The longest command a collapsed approval row shows whole; a longer one waits for the open row. */
export const WHOLE_COMMAND_MAX = 200;

/**
 * Whether a closed row can show the whole command, so that Allow once may stand on it. The row has the
 * command's first line (or its preview) and the gateway's warning; a longer command, or one of several
 * lines, needs the open row's block first. Whether the line is wide enough for all of it the row measures
 * itself. Not a command: always true.
 */
export function commandFitsRow(item: AttentionItem): boolean {
  if (item.kind !== 'approval') return true;
  const command = item.detail.command;
  return command !== undefined && command === item.title && command.length <= WHOLE_COMMAND_MAX;
}

/** The same where no row measures it: then a command with a warning is never in view whole. */
export function commandInSight(item: AttentionItem): boolean {
  return commandFitsRow(item) && !(item.kind === 'approval' && item.detail.warning?.trim());
}
