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
    // A Hermes session's key depends on the groups in the build (a cron run gets one of its own):
    // find those rows by their Hermes session id
    const byId = (rows: Listing['sessions'], id: string) => rows.find((row) => row.sessionId === id);
    // A label is passed on only when the session list has one (the sessions group decides whether
    // the main conversation has a default one)
    const c = await h.client();
    const listed = (await c.request('sessions.list', {}) as { sessions: Array<Record<string, unknown>> }).sessions.find((row) => row.key === MAIN)!;
    expect(byKey.get(MAIN)).toEqual({
      key: MAIN, agentId: 'hermes', kind: 'main', channel: 'unknown', archived: false, pinned: false, sidebarRoot: false,
      ...(typeof listed.label === 'string' ? { label: listed.label } : {}),
      displayName: listed.displayName, updatedAt: expect.any(Number),
      model: 'glm-5.3', modelProvider: 'opencode-go', thinkingLevel: 'medium',
    });
    expect(byId(listing.sessions, 'api_one')).toMatchObject({
      key: 'agent:hermes:direct:api_one', kind: 'other', channel: 'api_server', label: 'Recent API chat', model: 'deepseek-v4.1-flash',
    });
    expect(byId(listing.sessions, 'api_one')!.modelProvider).toBeUndefined();
    // A cron run's session is listed, as OpenClaw lists its cron sessions
    expect(byId(listing.sessions, 'cron_run')).toMatchObject({ kind: 'cron', channel: 'internal', label: 'Nightly report' });
    // Older than a day: not in Nerve's window
    expect(byId(listing.sessions, 'local-abc')).toBeUndefined();

    const everything = await list();
    expect(everything.count).toBe(4);
    expect(everything.limitApplied).toBe(100);
    expect(byId(everything.sessions, 'local-abc')).toMatchObject({ model: 'deepseek-v4.1-flash', modelProvider: 'opencode-go', channel: 'local' });
  });

  it('filters by kind, label, search, parent and run state, and pages', async () => {
    await setup();
    const c = await h.client();
    await c.request('sessions.create', { key: 'agent:hermes:subagent:kid', parentSessionKey: MAIN, label: 'kid' });
    h.fake.store.scripts.push([{ hang: true }]);
    await c.request('sessions.send', { key: 'agent:hermes:subagent:kid', message: 'go', idempotencyKey: 'kid-run' });

    const keys = (l: Listing) => l.sessions.map((row) => row.key);
    // Hermes session ids, or the key for a session with none yet; a key depends on the groups in the build
    const ids = (l: Listing) => l.sessions.map((row) => row.sessionId ?? row.key);
    expect(ids(await list({ kinds: ['cron'] }))).toEqual(['cron_run']);
    expect(keys(await list({ kinds: 'main' }))).toEqual([MAIN]);
    expect(ids(await list({ kinds: ['other'] }))).not.toContain('cron_run');
    expect(ids(await list({ label: 'Nightly report' }))).toEqual(['cron_run']);
    expect(ids(await list({ search: 'NIGHTLY' }))).toEqual(['cron_run']);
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

  it('takes a session under a cron key as a cron run, whatever its source says', async () => {
    // The key a cron group gives a cron run's session (`agent:<agent>:cron:…`, as OpenClaw's own
    // cron sessions are named), on a row that does not say its source
    const rows = [
      { key: 'agent:hermes:cron:jobs:run:20261209_213725_9f63d6', sessionId: '20261209_213725_9f63d6', label: 'Nightly report' },
      { key: 'agent:hermes:cron:c84500f49eb2:run:cron_c84500f49eb2_1', sessionId: 'cron_c84500f49eb2_1', channel: 'cron' },
      { key: 'agent:hermes:direct:cronish', sessionId: 'cronish', label: 'agent:hermes:cron: in a title is not a cron run' },
      { key: 'agent:other:cron:jobs:run:x', sessionId: 'x' },
    ];
    const sessions = defineGroup({ name: 'sessions', handlers: { 'sessions.list': async () => ({ ts: 1, count: rows.length, sessions: rows }) } });
    h = await startHarness({ sidecar: { groups: withGroups(sessions) } });
    const listing = await list();
    expect(listing.sessions.map((row) => [row.sessionId, row.kind, row.channel])).toEqual([
      ['20261209_213725_9f63d6', 'cron', 'internal'],
      ['cron_c84500f49eb2_1', 'cron', 'internal'],
      ['cronish', 'other', 'unknown'],
      ['x', 'other', 'unknown'],
    ]);
    expect((await list({ kinds: ['cron'] })).count).toBe(2);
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
