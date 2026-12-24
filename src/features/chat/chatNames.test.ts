import { expect, it } from 'vitest';
import type { Session } from '@/types';
import { chatNames } from './chatNames';

const sessions = [
  { sessionKey: 'agent:main:main', identityName: 'Mia' },
  { sessionKey: 'agent:ada:main', identityName: 'Ada' },
  { sessionKey: 'agent:ada:subagent:1', label: 'Fix the parser' },
  { sessionKey: 'agent:ada:cron:7', label: 'Morning check' },
  { sessionKey: 'agent:main:telegram:direct:1', label: 'Sam (@sam) id:1', displayName: 'Sam (@sam) id:1' },
  { sessionKey: 'agent:ada:discord:channel:2', displayName: '#releases' },
  // A nonstandard key the gateway places under an agent through explicit parent metadata
  { sessionKey: 'custom-direct-key', label: 'Alice', parentSessionKey: 'agent:main:main' },
] as Session[];

it.each([
  ['agent:main:main', 'Mia', 'Main chat', 'Mia'],
  ['agent:ada:main', 'Ada', 'Main chat', 'Ada'],
  ['agent:ada:subagent:1', 'Fix the parser', 'Ada, subagent', 'Ada'],
  ['agent:ada:cron:7', 'Morning check', 'Ada, cron', 'Ada'],
  ['agent:main:telegram:direct:1', 'Sam (@sam) id:1', 'Mia', 'Mia'],
  ['agent:ada:discord:channel:2', '#releases', 'Ada', 'Ada'],
  ['custom-direct-key', 'Alice', 'Mia', 'Mia'],
])('names %s', (key, title, kind, agentName) => {
  expect(chatNames(key, sessions, 'Mia')).toMatchObject({ title, kind, agentName });
});

it('names a chat the list has no row for by its agent', () => {
  expect(chatNames('agent:bo:main', [], 'Mia', { bo: 'Bo' })).toMatchObject({ title: 'Bo', kind: 'Main chat', agentName: 'Bo' });
  expect(chatNames('agent:bo:subagent:2', [], 'Mia')).toMatchObject({ title: 'Bo', kind: 'Bo, subagent' });
});
