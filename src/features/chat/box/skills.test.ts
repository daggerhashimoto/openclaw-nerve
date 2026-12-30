import { describe, it, expect } from 'vitest';
import { applySkill, filterSkills, getSkillQuery, skillTokens, type SkillRef } from './skills';
import { pillSegments } from './pills';

const SKILLS: SkillRef[] = [
  { name: 'web-search', emoji: '\ud83d\udd0e', description: 'Search the web' },
  { name: 'screenshot', emoji: '\ud83d\udcf8', description: 'Take a screenshot' },
];

describe('skill tokens', () => {
  it('finds $ words in prose, not in URLs or code; prices stay raw until a known name validates them', () => {
    const text = 'run $web-search please, a price of $5, https://x.com/$web-search stays, `$screenshot` literal';
    const found = [...skillTokens(text)].map((token) => text.slice(token.start, token.end));
    expect(found).toEqual(['$web-search', '$5']);
  });

  it('answers the query under the caret and null past it', () => {
    const text = 'run $web-search on it';
    const caret = text.indexOf('search') + 3;
    expect(getSkillQuery(text, caret)?.query).toBe('web-sea');
    expect(getSkillQuery(text, 2)).toBeNull();
  });

  it('ranks by name, then description, then a word inside', () => {
    const ranked = filterSkills('screenshot', SKILLS).map((skill) => skill.name);
    expect(ranked[0]).toBe('screenshot');
    const web = filterSkills('web', SKILLS).map((skill) => skill.name);
    expect(web).toEqual(['web-search']);
  });

  it('writes the whole name over the typed word, with a space at the end', () => {
    const text = 'run $web';
    const query = getSkillQuery(text, text.length)!;
    const next = applySkill(text, query, 'web-search');
    expect(next.text).toBe('run $web-search ');
    expect(next.caret).toBe('run $web-search '.length);
  });
});

describe('skill pills', () => {
  it('wears a pill only on a known name, beside mention pills', () => {
    const agents = new Set(['designer']);
    const skills = new Set(['web-search']);
    const text = 'ping @designer and $web-search but $unknown not';
    const pills = pillSegments(text, agents, skills).filter((segment) => segment.kind === 'pill');
    expect(pills.map((pill) => (pill as { pill: string }).pill)).toEqual(['mention', 'skill']);
    expect(pills.map((pill) => (pill as { text: string }).text)).toEqual(['@designer', '$web-search']);
  });

  it('leaves the text plain where skills are not known', () => {
    const pills = pillSegments('just $words', new Set(), undefined).filter((segment) => segment.kind === 'pill');
    expect(pills).toEqual([]);
  });
});
