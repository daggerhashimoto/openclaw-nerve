import { describe, expect, it } from 'vitest';
import { knownAgents } from './useAgents';

describe('knownAgents', () => {
  it('lists every agent once, in the order of the list, with letters that tell them apart', () => {
    const agents = knownAgents([
      { sessionKey: 'agent:scout:main', identityName: 'Scout' },
      { sessionKey: 'agent:atlas:main', identityName: 'Atlas' },
      { sessionKey: 'agent:atlas:subagent:x', label: 'Audit' },
      { sessionKey: 'agent:arrow:main' },
    ], { atlas: 'Atlas', arrow: 'Arrow', mira: 'Mira' });
    expect(agents.map(({ id, name, letters }) => [id, name, letters])).toEqual([
      ['arrow', 'Arrow', 'Ar'],
      ['atlas', 'Atlas', 'At'],
      ['scout', 'Scout', 'S'],
      ['mira', 'Mira', 'M'],
    ]);
  });

  it('never calls an agent by the contact its main chat is with', () => {
    const agents = knownAgents([
      { sessionKey: 'agent:atlas:main', identityName: 'Atlas', label: 'Sam (@sam) id:42' },
      { sessionKey: 'agent:forge:main', identityName: 'Forge', label: '+1 555 010 0199' },
      { sessionKey: 'agent:scout:main', identityName: 'Scout', label: 'Sam', origin: { label: 'Sam' } } as never,
    ]);
    expect(agents.map(({ name }) => name).sort()).toEqual(['Atlas', 'Forge', 'Scout']);
  });

  it('goes by the name an agent was given in the list, for its name and its letters', () => {
    const agents = knownAgents([
      { sessionKey: 'agent:forge:main', identityName: 'Forge', label: 'Billing' },
      // What the gateway calls a main chat by itself is no name
      { sessionKey: 'agent:scout:main', identityName: 'Scout', label: 'Scout (scout)' },
      { sessionKey: 'agent:atlas:main', identityName: 'Atlas', label: 'main' },
    ], { forge: 'Forge' });
    expect(Object.fromEntries(agents.map(({ id, name, letters }) => [id, `${name} ${letters}`]))).toEqual({ atlas: 'Atlas A', forge: 'Billing B', scout: 'Scout S' });
  });
});
