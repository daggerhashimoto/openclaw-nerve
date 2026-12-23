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
});
