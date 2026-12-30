import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { References, type ChipAgent, type KnownReferences } from '@/features/markdown/chipReferences';
import { isSkillReady, useSkills } from '@/features/workspace/hooks/useSkills';

interface TranscriptReferencesProps {
  /** Every agent an @ can name. */
  agents: readonly ChipAgent[];
  /** Whose skills a $ names: the agent of this chat. */
  agentId?: string;
  children: ReactNode;
}

/** What the references in a chat's texts stand for. Listing skills is slow, so they are read once a text names one. */
export function TranscriptReferences({ agents, agentId, children }: TranscriptReferencesProps) {
  const [wantedOf, setWantedOf] = useState<string | undefined>(undefined);
  const { skills } = useSkills(agentId ?? '', { active: agentId !== undefined && wantedOf === agentId });
  const wantSkills = useCallback(() => setWantedOf(agentId), [agentId]);
  const known = useMemo<KnownReferences>(() => ({
    agents: new Map(agents.map((agent) => [agent.id.toLowerCase(), agent])),
    skills: new Map(skills.filter(isSkillReady).map((skill) => [skill.name.toLowerCase(), skill])),
    wantSkills,
  }), [agents, skills, wantSkills]);
  return <References.Provider value={known}>{children}</References.Provider>;
}
