/**
 * `sessions_list` over HTTP against the sidecar and the fake: OpenClaw's tool rows from the
 * sidecar's `sessions.list`, with the fields Nerve's session-info route picks out, its filters,
 * paging and the 64 KiB bound.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { defineGroup } from '../../src/methods/context.js';
import { LIST_MAX_BYTES } from '../../src/tools/sessionsList.js';
import { startHarness, type Harness } from '../helpers/harness.js';
import { detailsOf, invokeTool, MAIN, sessionsStandIn, withGroups, type SessionsStandIn } from './tools-helpers.js';

let h: Harness;
let standIn: SessionsStandIn;
afterEach(async () => {
  await h?.close();
});

type Listing = { count: number; sessions: Array<Record<string, unknown>>; hasMore: boolean; nextOffset?: number; limitApplied: number; truncationReason?: string };

async function list(args: Record<string, unknown> = {}): Promise<Listing> {
  return detailsOf(await invokeTool(h.sidecar.port, { tool: 'sessions_list', args, sessionKey: 'main' })) as unknown as Listing;
}

async function setup(): Promise<void> {
  standIn = sessionsStandIn();
  const minute = 60;
  const now = Date.now() / 1000;
  h = await startHarness({
    sidecar: { groups: withGroups(standIn.group) },
    seed: (fake) => {
      fake.store.createSession({ id: 'api_one', title: 'Recent API chat', model: 'deepseek-v4.1-flash', lastActive: now - 5 * minute });
      fake.store.createSession({ id: 'cron_run', title: 'Nightly report', source: 'cron', lastActive: now - 10 * minute });
      fake.store.createSession({ id: 'local-abc', title: 'From the CLI', source: 'local', model: 'opencode-go/deepseek-v4.1-flash', lastActive: now - 3 * 24 * 60 * minute });
    },
  });
}

describe('sessions_list', () => {
  it('lists every session as OpenClaw\'s tool rows, with what Nerve reads from them', async () => {
    await setup();
    standIn.prefs.set(MAIN, { model: 'opencode-go/glm-5.3', thinkingLevel: 'medium' });
    // What Nerve's session-info route asks for (server/routes/gateway.ts)
    const listing = await list({ activeMinutes: 1440, limit: 200 });
    expect(listing).toMatchObject({ count: 3, hasMore: false, limitApplied: 200 });
    expect(listing.nextOffset).toBeUndefined();
    const byKey = new Map(listing.sessions.map((row) => [row.key, row]));
    expect(byKey.get(MAIN)).toEqual({
      key: MAIN, agentId: 'hermes', kind: 'main', channel: 'unknown', archived: false, pinned: false, sidebarRoot: false,
      label: 'Hermes', displayName: 'Hermes', updatedAt: expect.any(Number),
      model: 'glm-5.3', modelProvider: 'opencode-go', thinkingLevel: 'medium',
    });
    expect(byKey.get('agent:hermes:direct:api_one')).toMatchObject({
      sessionId: 'api_one', kind: 'other', channel: 'api_server', label: 'Recent API chat', model: 'deepseek-v4.1-flash',
    });
    expect(byKey.get('agent:hermes:direct:api_one')!.modelProvider).toBeUndefined();
    expect(byKey.get('agent:hermes:direct:cron_run')).toMatchObject({ kind: 'cron', channel: 'internal' });
    // Older than a day: not in Nerve's window
    expect(byKey.has('agent:hermes:direct:local-abc')).toBe(false);

    const everything = await list();
    expect(everything.count).toBe(4);
    expect(everything.limitApplied).toBe(100);
    expect(everything.sessions.find((row) => row.key === 'agent:hermes:direct:local-abc')).toMatchObject({ model: 'deepseek-v4.1-flash', modelProvider: 'opencode-go', channel: 'local' });
  });

  it('filters by kind, label, search, parent and run state, and pages', async () => {
    await setup();
    const c = await h.client();
    await c.request('sessions.create', { key: 'agent:hermes:subagent:kid', parentSessionKey: MAIN, label: 'kid' });
    h.fake.store.scripts.push([{ hang: true }]);
    await c.request('sessions.send', { key: 'agent:hermes:subagent:kid', message: 'go', idempotencyKey: 'kid-run' });

    const keys = (l: Listing) => l.sessions.map((row) => row.key);
    expect(keys(await list({ kinds: ['cron'] }))).toEqual(['agent:hermes:direct:cron_run']);
    expect(keys(await list({ kinds: 'main' }))).toEqual([MAIN]);
    expect(keys(await list({ label: 'Nightly report' }))).toEqual(['agent:hermes:direct:cron_run']);
    expect(keys(await list({ search: 'NIGHTLY' }))).toEqual(['agent:hermes:direct:cron_run']);
    expect(keys(await list({ search: 'api_one' }))).toEqual(['agent:hermes:direct:api_one']);
    expect(keys(await list({ excludeSubagents: true }))).not.toContain('agent:hermes:subagent:kid');
    const active = await list({ activeOnly: true });
    expect(keys(active)).toEqual(['agent:hermes:subagent:kid']);
    expect(active.sessions[0]).toMatchObject({ status: 'running', parentSessionKey: MAIN, label: 'kid' });
    expect(await list({ agentId: 'main' })).toMatchObject({ count: 0, sessions: [], hasMore: false });

    const first = await list({ limit: 2 });
    expect(first).toMatchObject({ count: 2, hasMore: true, nextOffset: 2 });
    const rest = await list({ limit: 2, offset: first.nextOffset });
    expect(rest).toMatchObject({ count: 2, hasMore: true, nextOffset: 4 });
    const last = await list({ limit: 2, offset: rest.nextOffset });
    expect(last).toMatchObject({ count: 1, hasMore: false });
    expect(new Set([...keys(first), ...keys(rest), ...keys(last)]).size).toBe(5);
    await c.request('chat.abort', { sessionKey: 'agent:hermes:subagent:kid' });
    await c.waitForRunEnd('kid-run');
  });

  it('keeps the result within 64 KiB, and pages on from the first row left out', async () => {
    const big = Array.from({ length: 150 }, (_, i) => ({
      key: `agent:hermes:direct:s${i}`, agentId: 'hermes', label: `session ${i}`, displayName: `${i} `.padEnd(1_000, 'z'), updatedAt: 1,
    }));
    const sessions = defineGroup({ name: 'sessions', handlers: { 'sessions.list': async () => ({ ts: 1, count: big.length, sessions: big }) } });
    h = await startHarness({ sidecar: { groups: withGroups(sessions) } });
    const answer = await invokeTool(h.sidecar.port, { tool: 'sessions_list', args: { limit: 200 } });
    const listing = detailsOf(answer) as unknown as Listing;
    expect(Buffer.byteLength(JSON.stringify(listing), 'utf8')).toBeLessThanOrEqual(LIST_MAX_BYTES);
    expect(listing.count).toBeGreaterThan(10);
    expect(listing.count).toBeLessThan(150);
    expect(listing).toMatchObject({ hasMore: true, nextOffset: listing.count, truncationReason: 'byte-limit' });
    const next = detailsOf(await invokeTool(h.sidecar.port, { tool: 'sessions_list', args: { limit: 200, offset: listing.nextOffset } })) as unknown as Listing;
    expect(next.sessions[0].key).toBe(`agent:hermes:direct:s${listing.count}`);
  });

  it('reads the answer of sessions.list as data: rows without a key and odd fields are dropped', async () => {
    const sessions = defineGroup({
      name: 'sessions',
      handlers: {
        'sessions.list': async () => ({
          sessions: [null, 'x', [], { label: 'no key' }, { key: MAIN, model: 7, status: 'exploded', archived: 'yes', totalTokens: Number.NaN, hasActiveRun: true }],
        }),
      },
    });
    h = await startHarness({ sidecar: { groups: withGroups(sessions) } });
    expect((await list()).sessions).toEqual([{
      key: MAIN, agentId: 'hermes', kind: 'main', channel: 'unknown', archived: false, pinned: false, sidebarRoot: false, status: 'running',
    }]);
  });

  it('refuses what it cannot list, by name', async () => {
    h = await startHarness();
    const refused = async (args: Record<string, unknown>) => {
      const answer = await invokeTool(h.sidecar.port, { tool: 'sessions_list', args });
      expect(answer.status, JSON.stringify(args)).toBe(400);
      return answer.body.error?.message;
    };
    expect(await refused({ archived: true })).toBe('sessions_list: the Hermes sidecar does not support archived');
    expect(await refused({ archived: 'all', pinned: true })).toBe('sessions_list: the Hermes sidecar does not support pinned, archived');
    expect(await refused({ messageLimit: 3 })).toBe('sessions_list: the Hermes sidecar does not support messageLimit');
    expect(await refused({ includeLastMessage: true, ownerId: 'u1' })).toBe('sessions_list: the Hermes sidecar does not support ownerId, includeLastMessage');
    expect(await refused({ kinds: ['main', 'robots'] })).toBe('kinds must be a list of main, group, cron, hook, node, other');
    expect(await refused({ limit: 0 })).toMatch(/^limit must be an integer from 1 to/);
    expect(await refused({ offset: -1 })).toMatch(/^offset must be an integer from 0 to/);
    // The defaults ask for nothing
    expect((await invokeTool(h.sidecar.port, { tool: 'sessions_list', args: { archived: false, messageLimit: 0, includeDerivedTitles: false } })).status).toBe(200);
  });
});
