import { bodyEnd, sigilTokens } from './mentions';

export interface SkillRef {
  name: string;
  emoji?: string;
  description?: string;
}

export interface SkillQuery {
  query: string;
  start: number;
}

/** A skill body follows the mention body rules: names are written in one word. */
export function* skillTokens(text: string): Generator<{ start: number; end: number }> {
  yield* sigilTokens(text, '$');
}

/** The skill query under the caret, or null. */
export function getSkillQuery(text: string, cursor: number): SkillQuery | null {
  for (const token of skillTokens(text)) {
    if (token.start >= cursor) break;
    if (cursor <= token.end) {
      const query = text.slice(token.start + 1, cursor);
      return query.length <= 64 ? { query, start: token.start } : null;
    }
  }
  return null;
}

export function filterSkills(query: string, skills: readonly SkillRef[]): SkillRef[] {
  const needle = query.toLowerCase();
  if (!needle) return [...skills];
  const byName: SkillRef[] = [];
  const byDescription: SkillRef[] = [];
  const within: SkillRef[] = [];
  for (const skill of skills) {
    const name = skill.name.toLowerCase();
    const description = skill.description?.toLowerCase();
    if (name.startsWith(needle)) byName.push(skill);
    else if (description?.startsWith(needle)) byDescription.push(skill);
    else if (name.includes(needle) || description?.includes(needle)) within.push(skill);
  }
  return [...byName, ...byDescription, ...within];
}

export function applySkill(text: string, query: SkillQuery, skillName: string): { text: string; caret: number } {
  const end = bodyEnd(text, query.start + 1);
  const suffix = text.slice(end);
  const inserted = `$${skillName}${suffix ? '' : ' '}`;
  return {
    text: text.slice(0, query.start) + inserted + suffix,
    caret: query.start + inserted.length + (/^\s/.test(suffix) ? 1 : 0),
  };
}
