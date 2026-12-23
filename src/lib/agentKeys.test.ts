import { describe, expect, it } from 'vitest';
import { agentKeyColor, agentKeyLetters } from './agentKeys';

function lettersOf(...names: string[]) {
  const letters = agentKeyLetters(names.map((name, index) => ({ id: `${index}`, name })));
  return names.map((_, index) => letters.get(`${index}`));
}

describe('agentKeyLetters', () => {
  it('shows an agent by its first letter', () => {
    expect(lettersOf('Atlas', 'Forge', 'scout')).toEqual(['A', 'F', 'S']);
  });

  it('gives two agents with the same first letter two letters each', () => {
    expect(lettersOf('Atlas', 'Forge', 'Arrow')).toEqual(['At', 'F', 'Ar']);
  });

  it('looks further along the name when the second letter is shared too', () => {
    expect(lettersOf('Atlas', 'Athena')).toEqual(['Al', 'Ah']);
  });

  it('numbers names that cannot be told apart', () => {
    expect(lettersOf('A', 'A')).toEqual(['A1', 'A2']);
    expect(new Set(lettersOf('Atlas', 'Atlas')).size).toBe(2);
  });

  it('skips marks before the name, and never leaves a key empty', () => {
    expect(lettersOf('🤖 Kit', '"Émile"', '…')).toEqual(['K', 'É', '?']);
  });

  it('gives an agent listed twice one entry', () => {
    const letters = agentKeyLetters([{ id: 'kim', name: 'Kit' }, { id: 'kim', name: 'Kit' }]);
    expect([...letters]).toEqual([['kim', 'K']]);
  });

  it('gives every agent of a large fleet different letters', () => {
    const letters = lettersOf('Kit', 'Kai', 'Karl', 'Kira', 'Lotte', 'Lea', 'Rosa', 'Tara', 'Tobi');
    expect(new Set(letters).size).toBe(letters.length);
  });
});

describe('agentKeyColor', () => {
  it('gives no agent a color of its own', () => {
    expect(agentKeyColor('kim')).toBeUndefined();
  });
});
