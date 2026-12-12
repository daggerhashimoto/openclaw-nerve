import { getSessionAgentId, getRootAgentSessionKey } from '@/features/sessions/sessionKeys';
import { getSessionKey, type Session } from '@/types';

export function getWorkspaceAgentId(sessionKey: string): string {
  return getSessionAgentId(sessionKey) ?? '';
}

/** The first chat on a fresh gateway can be a synthetic key, not evidence that its agent exists. */
export function getListedWorkspaceAgentId(sessionKey: string, sessions: Session[], defaultSessionKey?: string | null): string {
  const id = getWorkspaceAgentId(sessionKey);
  if (!id) return '';
  if (defaultSessionKey && getWorkspaceAgentId(defaultSessionKey) === id) return id;
  return sessions.some(session => getWorkspaceAgentId(getSessionKey(session)) === id) ? id : '';
}

export function getWorkspaceRootSessionKey(sessionKey: string): string {
  return getRootAgentSessionKey(sessionKey) ?? '';
}

export function getWorkspaceStorageKey(kind: string, agentId: string): string {
  return `nerve:workspace:${agentId.trim()}:${kind}`;
}
