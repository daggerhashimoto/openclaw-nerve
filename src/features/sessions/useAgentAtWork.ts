import { useMemo } from 'react';
import { useSessionContext } from '@/contexts/SessionContext';
import { isSessionLive } from '@/lib/paneState';
import { getSessionKey } from '@/types';
import { getRootAgentId } from './sessionKeys';

/** Whether any chat of this agent, or one of its subagents, works right now. */
export function useAgentAtWork(agentId: string): boolean {
  const { sessions, busyState, agentStatus } = useSessionContext();
  return useMemo(
    () => sessions.some((session) => getRootAgentId(getSessionKey(session)) === agentId && isSessionLive(session, busyState, agentStatus)),
    [sessions, busyState, agentStatus, agentId],
  );
}
