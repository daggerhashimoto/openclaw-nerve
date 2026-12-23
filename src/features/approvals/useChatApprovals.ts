import { useCallback, useMemo } from 'react';
import { useGateway } from '@/contexts/GatewayContext';
import { useExecApprovals, type EndedApproval } from '@/features/attention/execApprovals';
import { stillOpen, useOnTheWay } from '@/features/attention/onTheWay';
import { useNativeApprovals } from '@/features/attention/useNativeApprovals';
import { approvalsOfChat, type WaitingApproval } from './chatApprovals';
import type { CommandList } from './useCommandOk';

export interface ChatApprovals {
  /** What waits for an OK in the chat, the oldest first. */
  approvals: readonly WaitingApproval[];
  /** Commands of this chat that are over. */
  ended: readonly EndedApproval[];
  /** What the controls of a command need from the shared list. */
  commands: CommandList;
  reloadPlugins: () => void;
}

/** What waits for an OK in any chat, open or not. The shared stores keep it current while `active`. */
export function useChatApprovals(sessionKey: string, active: boolean): ChatApprovals {
  const { connectionState } = useGateway();
  const { approvals: all, ended: over, status, forget, reload } = useExecApprovals({ active, connected: connectionState === 'connected' });
  const { plugins: { rows: plugins, reload: readPlugins } } = useNativeApprovals(active);
  // One that was answered on the Desk waits there for Undo, and is not asked again
  const decided = useOnTheWay('commands');
  const approvals = useMemo(
    () => approvalsOfChat(sessionKey, stillOpen(all, decided, ({ id }) => id), plugins),
    [sessionKey, all, decided, plugins],
  );
  const ended = useMemo(() => over.filter(({ approval }) => approval.sessionKey === sessionKey), [over, sessionKey]);
  const { checkedAt } = status;
  const commands = useMemo(() => ({ forget, reload, checkedAt }), [forget, reload, checkedAt]);
  const reloadPlugins = useCallback(() => readPlugins(), [readPlugins]);
  return useMemo(() => ({ approvals, ended, commands, reloadPlugins }), [approvals, ended, commands, reloadPlugins]);
}
