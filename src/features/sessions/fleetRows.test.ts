import { describe, expect, it } from 'vitest';
import type { FleetThing } from '@/features/attention/boardFleet';
import type { Session } from '@/types';
import { fleetRows } from './fleetRows';
import { buildAgentSidebarTree } from './sessionTree';

const session = (sessionKey: string): Session => ({ sessionKey });
const tree = buildAgentSidebarTree([
  session('agent:atlas:main'), session('agent:atlas:cron:triage'), session('agent:atlas:subagent:x'),
  session('agent:forge:main'), session('agent:forge:cron:backup'),
]);
const cron = (id: string, agentId: string): FleetThing => ({ key: `crons:${id}`, title: id, agentId, cronId: id, open: { type: 'cron', id } });
const task = (id: string, agentId?: string): FleetThing => ({ key: `tasks:${id}`, title: id, agentId, open: { type: 'task', id } });
const all = () => true;

describe('fleetRows', () => {
  it('shows a failed cron as its chat, under its agent, and no other row', () => {
    const shown = fleetRows(tree, [cron('triage', 'atlas')], all);
    expect(shown.rows.map(({ key }) => key)).toEqual(['agent:atlas:main', 'agent:atlas:cron:triage']);
    expect(shown.after.size + shown.rest.length).toBe(0);
  });

  it('gives what has no chat a row of its own under its agent, or at the end without one', () => {
    const shown = fleetRows(tree, [cron('triage', 'atlas'), task('retry', 'atlas'), task('nobody'), task('gone', 'mira')], all);
    expect([...shown.after].map(([key, things]) => [key, things.map(({ title }) => title)])).toEqual([['agent:atlas:cron:triage', ['retry']]]);
    expect(shown.rest.map(({ title }) => title)).toEqual(['nobody', 'gone']);
  });

  it('always shows as many as are counted, also when two are of one chat or its row says something else', () => {
    const things: FleetThing[] = [
      cron('backup', 'forge'),
      { key: 'a', title: 'Run', agentId: 'atlas', sessionKey: 'agent:atlas:subagent:x', open: { type: 'session', key: 'agent:atlas:subagent:x' } },
      { key: 'b', title: 'Same run', agentId: 'atlas', sessionKey: 'agent:atlas:subagent:x', open: { type: 'session', key: 'agent:atlas:subagent:x' } },
    ];
    const says = (key: string) => key !== 'agent:forge:cron:backup';
    const { rows, after, rest, matches } = fleetRows(tree, things, says);
    const chats = rows.filter(({ key }) => key === 'agent:atlas:subagent:x').length;
    expect(chats + [...after.values()].flat().length + rest.length).toBe(things.length);
    expect(matches).toBe(things.length);
  });
});
