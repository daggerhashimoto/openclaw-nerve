import { useMemo } from 'react';
import { useSessionContext } from '@/contexts/SessionContext';
import { agentKeyLetters } from '@/lib/agentKeys';
import { getSessionKey, type Session } from '@/types';
import { getAgentDisplayName, getGivenAgentName, getRootAgentId, getTopLevelAgentSessions } from './sessionKeys';

export interface KnownAgent {
  id: string;
  name: string;
  /** What stands on its key: "A", or "At" where a first letter is shared. */
  letters: string;
}

/**
 * Every agent the app knows, in the order of the agents list: those with a main chat, then the ones
 * only the gateway's roster names. Their letters are the same wherever a key shows.
 */
export function knownAgents(
  sessions: Session[], names: Readonly<Record<string, string>> = {}, mainAgentName = 'Agent',
): KnownAgent[] {
  const agents = new Map<string, string>();
  for (const session of getTopLevelAgentSessions(sessions)) {
    const id = getRootAgentId(getSessionKey(session));
    if (id) agents.set(id, (!getGivenAgentName(session) && !session.identityName && names[id]) || getAgentDisplayName(session, id, mainAgentName));
  }
  for (const [id, name] of Object.entries(names)) if (!agents.has(id)) agents.set(id, name);
  const list = [...agents].map(([id, name]) => ({ id, name }));
  const letters = agentKeyLetters(list);
  return list.map((agent) => ({ ...agent, letters: letters.get(agent.id) ?? '?' }));
}

export function useAgents(): KnownAgent[] {
  // A transcript can be drawn on its own (outside SessionProvider): it then knows no agents.
  let ctx: ReturnType<typeof useSessionContext> | null = null;
  try {
    ctx = useSessionContext();
  } catch {
    ctx = null;
  }
  const sessions = ctx?.sessions;
  const identityNames = ctx?.identityNames;
  const agentName = ctx?.agentName;
  return useMemo(() => (sessions ? knownAgents(sessions, identityNames, agentName) : []), [sessions, identityNames, agentName]);
}

/** Whether `useAgents` names all of them. Before the first list is in, one that is missing may still come. */
export function useAgentsKnown(): boolean {
  return useSessionContext().sessionsReady;
}
