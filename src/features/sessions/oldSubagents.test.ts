import { describe, expect, it } from 'vitest';
import type { Session } from '@/types';
import { getSessionKey } from '@/types';
import { oldSubagents, stayWords, type OldSubagentRules } from './oldSubagents';
import { buildAgentSidebarTree } from './sessionTree';

const NOW = Date.UTC(2030, 0, 10, 12);
const HOUR = 3_600_000;
const used = (sessionKey: string, hoursAgo: number, more: Partial<Session> = {}): Session => ({ sessionKey, updatedAt: NOW - hoursAgo * HOUR, ...more });
const MAINS = [used('agent:ada:main', 100), used('agent:bo:main', 100)];
const find = (sessions: Session[], rules: Partial<OldSubagentRules> = {}) => {
  const { go, stay } = oldSubagents(buildAgentSidebarTree([...MAINS, ...sessions]), {
    agentId: null, age: 'day', now: NOW, open: 'agent:ada:main', pinned: new Set(), working: new Set(), waiting: new Set(), ...rules,
  });
  return { go: go.map(getSessionKey), stay: Object.fromEntries(stay), words: stayWords(stay) };
};

describe('which subagents are old', () => {
  it('takes those not used for as long as was asked, of one agent or of all', () => {
    const chats = [used('agent:ada:subagent:a', 2), used('agent:ada:subagent:b', 30), used('agent:bo:subagent:c', 200)];
    expect(find(chats).go.sort()).toEqual(['agent:ada:subagent:b', 'agent:bo:subagent:c']);
    expect(find(chats, { age: 'hour', agentId: 'ada' }).go.sort()).toEqual(['agent:ada:subagent:a', 'agent:ada:subagent:b']);
    expect(find(chats, { age: 'week' }).go).toEqual(['agent:bo:subagent:c']);
  });

  it('goes by the last sign of life, and leaves one without any date alone', () => {
    expect(find([used('agent:ada:subagent:a', 50, { endedAt: NOW - HOUR }), { sessionKey: 'agent:ada:subagent:b' }])).toMatchObject({ go: [], stay: {} });
  });

  it('never takes agents, crons or other chats, however old', () => {
    expect(find([used('agent:ada:cron:x', 900), used('agent:ada:telegram:direct:1', 900), used('agent:ada:dashboard:y', 900)]).go).toEqual([]);
  });

  it('keeps what is open, pinned, at work or waiting for the operator, and says so', () => {
    const chats = ['a', 'b', 'c', 'd', 'e'].map((id) => used(`agent:ada:subagent:${id}`, 40));
    const found = find(chats, { open: 'agent:ada:subagent:a', pinned: new Set(['agent:ada:subagent:b']), working: new Set(['agent:ada:subagent:c']), waiting: new Set(['agent:ada:subagent:d']) });
    expect(found.go).toEqual(['agent:ada:subagent:e']);
    expect(found.words).toBe('4 old ones stay: the one that is open, 1 pinned, 1 at work and 1 that waits for you.');
  });

  it('takes what is inside before the chat it is in, and keeps a chat with something inside that stays', () => {
    const parent = 'agent:ada:subagent:p';
    const inside = [used(parent, 40), used('agent:ada:subagent:q', 40, { parentId: parent, spawnedBy: parent })];
    expect(find(inside).go).toEqual(['agent:ada:subagent:q', parent]);
    expect(find(inside, { pinned: new Set(['agent:ada:subagent:q']) })).toMatchObject({ go: [], stay: { pinned: 1, inside: 1 } });
    // One inside that is still young keeps it as well
    expect(find([used(parent, 40), used('agent:ada:subagent:q', 2, { parentId: parent, spawnedBy: parent })])).toMatchObject({ go: [], stay: { inside: 1 } });
  });
});
