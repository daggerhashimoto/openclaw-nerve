import {
  getAgentDisplayName, getChatRoomNames, getSessionDisplayLabel, getSessionType, isSubagentSessionKey, isTopLevelAgentSessionKey,
} from '@/features/sessions/sessionKeys';
import { getSessionKey, type Session } from '@/types';

export interface ChatNames {
  /** The chat's own name, or the agent's in its main chat. */
  title: string;
  /** What kind of chat it is: "Main chat", "Ada, cron", "Ada, subagent". */
  kind: string;
  /** Who answers in it. */
  agentName: string;
  agentId: string | null;
}

function kindOf(sessionKey: string, agentName: string): string {
  switch (getSessionType(sessionKey)) {
    case 'cron':
    case 'cron-run': return `${agentName}, cron`;
    case 'subagent': return `${agentName}, subagent`;
    default: return agentName;
  }
}

/** What the head of a chat says, from the list of chats. */
export function chatNames(
  sessionKey: string, sessions: Session[], mainAgentName: string, knownNames: Readonly<Record<string, string>> = {},
): ChatNames {
  const { agentId, agentName: roomAgent, sessionName } = getChatRoomNames(sessionKey, sessions, mainAgentName, knownNames);
  if (!agentId) return { title: sessionName ?? roomAgent, kind: '', agentName: roomAgent, agentId };
  const root = sessions.find((session) => getSessionKey(session) === `agent:${agentId}:main`);
  const agentName = getAgentDisplayName(root ?? (knownNames[agentId] ? { sessionKey: '', identityName: knownNames[agentId] } : undefined), agentId, mainAgentName);
  if (isTopLevelAgentSessionKey(sessionKey)) return { title: agentName, kind: 'Main chat', agentName, agentId };
  const own = sessions.find((session) => getSessionKey(session) === sessionKey);
  const title = sessionName ?? (own && isSubagentSessionKey(sessionKey) ? getSessionDisplayLabel(own, mainAgentName) : agentName);
  return { title, kind: kindOf(sessionKey, agentName), agentName, agentId };
}
