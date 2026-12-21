import type { AttentionItem } from './types';

/** The longest command a collapsed approval row shows whole; a longer one waits for the open row. */
export const WHOLE_COMMAND_MAX = 200;

/**
 * Whether an approval's collapsed row shows its whole command, so Allow can sit on it. The row
 * titles an approval with the command's first line (or its preview), and wraps that title whole
 * when it is the full command and short enough; anything else needs the open row's command block
 * first. Not an approval: always true.
 */
export function commandInSight(item: AttentionItem): boolean {
  if (item.kind !== 'approval') return true;
  if (item.detail.warning?.trim()) return false;
  const command = item.detail.command;
  return command !== undefined && command === item.title && command.length <= WHOLE_COMMAND_MAX;
}
