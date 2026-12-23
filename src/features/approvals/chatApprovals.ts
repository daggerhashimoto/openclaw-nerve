import type { EndedApproval, ExecApproval } from '@/features/attention/execApprovals';
import type { NativeApproval } from '@/features/attention/nativeApproval';

/** Something in a chat that waits for an OK: a command, or what a plugin asks. */
export type WaitingApproval =
  | { kind: 'command'; id: string; createdAt: number; command: ExecApproval }
  | { kind: 'plugin'; id: string; createdAt: number; plugin: NativeApproval };

/** What waits for an OK in one chat, the oldest first. */
export function approvalsOfChat(sessionKey: string, commands: readonly ExecApproval[], plugins: readonly NativeApproval[] = []): WaitingApproval[] {
  return [
    ...commands.filter((command) => command.sessionKey === sessionKey)
      .map((command): WaitingApproval => ({ kind: 'command', id: command.id, createdAt: command.createdAt, command })),
    ...plugins.filter((plugin) => plugin.sessionKey === sessionKey)
      .map((plugin): WaitingApproval => ({ kind: 'plugin', id: plugin.id, createdAt: plugin.created, plugin })),
  ].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

/** Says what became of a command that is no longer there to be answered. */
export function endWords({ end, here }: Pick<EndedApproval, 'end' | 'here'>): string {
  const where = here ? '' : ' elsewhere';
  switch (end) {
    case 'allowed': return `The command was allowed${where}.`;
    case 'denied':
    case 'withdrawn': return `The command was denied${where}.`;
    case 'expired': return 'Time ran out, so the command did not run.';
    case 'gone': return 'The command no longer waits.';
    default: return `The command was answered${where}.`;
  }
}

/** Where a command would run, as far as the request says: its folder and its host. */
export function placeOf({ cwd, host }: Pick<ExecApproval, 'cwd' | 'host'>): { cwd?: string; host?: string } | null {
  return cwd || host ? { cwd, host } : null;
}
