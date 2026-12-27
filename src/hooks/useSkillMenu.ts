import { useMemo } from 'react';
import { applySkill, filterSkills, getSkillQuery, type SkillRef } from '@/features/chat/box/skills';
import { useQueryMenu, type QueryMenuKernel } from './useQueryMenu';

interface UseSkillMenuParams {
  /** Every skill of the agent, in the order of the list. */
  skills: readonly SkillRef[];
  /** The text and the caret of the field as they are now. */
  read: () => { text: string; caret: number; caretEnd?: number };
  /** Puts the finished skill into the field, at the caret it names. */
  apply: (next: { text: string; caret: number }) => void;
}

/** The $ skill menu: the same machine the mention menu runs, over the agent's skills. */
export function useSkillMenu({ skills, read, apply }: UseSkillMenuParams) {
  const kernel = useMemo<QueryMenuKernel<SkillRef>>(() => ({
    getQuery: getSkillQuery,
    filter: (query) => filterSkills(query, skills),
    apply: (text, query, skill) => applySkill(text, query, skill.name),
    label: (skill) => skill.name,
  }), [skills]);
  return useQueryMenu({ kernel, read, apply });
}
