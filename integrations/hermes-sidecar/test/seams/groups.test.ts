/**
 * The seams a method group uses without editing shared files: its settings, `enabled`, `attach`,
 * `ctx.invoke`, the connection a call came on, hub hooks, history hooks, session key rules, and
 * `ctx.runs.activeRuns()`.
 */
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { METHOD_GROUPS } from '../../src/methods/index.js';
import { defineGroup, type Group } from '../../src/methods/context.js';
import { defineSettings } from '../../src/settings.js';
import type { Connection } from '../../src/protocol/connection.js';
import { sleep, startHarness, type Harness, type HarnessOptions } from '../helpers/harness.js';

const MAIN = 'agent:hermes:main';
let h: Harness;
afterEach(async () => {
  await h?.close();
});

/**
 * The real groups plus test groups. A test group never takes a name a group can own: its group,
 * setting, state, event and key-rule names start with `seam-test`, and its methods are ones v1
 * leaves out (manifest `v1-out`), the only methods with a scope that no group implements.
 */
function withGroups(...extra: Group[]): readonly Group[] {
  return [...METHOD_GROUPS, ...extra];
}

async function start(groups: readonly Group[], options: HarnessOptions = {}) {
  h = await startHarness({ ...options, sidecar: { ...options.sidecar, groups } });
  return h.client();
}

describe('a group\'s own settings', () => {
  it('are parsed from the harness env and read with ctx.settings.get', async () => {
    const settings = defineSettings('seam-test', (read) => ({ pollMs: read.integer('HERMES_SIDECAR_SEAMTEST_POLL_MS', { default: 5_000, min: 100, max: 60_000 }) }));
    const group = defineGroup({ name: 'seam-test', settings, handlers: { 'agents.files.list': (_p, ctx) => ctx.settings.get(settings) } });
    const c = await start(withGroups(group), { env: { HERMES_SIDECAR_SEAMTEST_POLL_MS: '250' } });
    expect(await c.request('agents.files.list')).toEqual({ pollMs: 250 });
  });

  it('stop startup with the problem, naming the variable', async () => {
    const settings = defineSettings('seam-test', (read) => read.integer('HERMES_SIDECAR_SEAMTEST_POLL_MS', { default: 5_000, min: 100, max: 60_000 }));
    const group = defineGroup({ name: 'seam-test', settings, handlers: {} });
    await expect(startHarness({ env: { HERMES_SIDECAR_SEAMTEST_POLL_MS: 'soon' }, sidecar: { groups: withGroups(group) } }))
      .rejects.toThrow(/HERMES_SIDECAR_SEAMTEST_POLL_MS must be an integer from 100 to 60000/);
  });
});

describe('enabled and attach', () => {
  it('advertises a group only when it is on, and attaches only then', async () => {
    const attached: string[] = [];
    const off = defineGroup({
      name: 'seam-test-off',
      handlers: { 'agents.files.get': () => ({ file: null }) },
      events: ['seam-test.requested'],
      enabled: async () => false,
      attach: () => { attached.push('off'); },
    });
    const on = defineGroup({
      name: 'seam-test-on',
      handlers: { 'artifacts.download': () => ({ ok: true }) },
      enabled: () => Promise.resolve(true),
      attach: () => {
        attached.push('on');
        return () => { attached.push('on detached'); };
      },
    });
    const c = await start(withGroups(off, on));
    const methods = (c.hello!.features as { methods: string[]; events: string[] }).methods;
    expect(methods).toContain('artifacts.download');
    expect(methods).not.toContain('agents.files.get');
    expect((c.hello!.features as { events: string[] }).events).not.toContain('seam-test.requested');
    await expect(c.request('agents.files.get')).rejects.toMatchObject({ message: 'unknown method: agents.files.get' });
    expect(attached).toEqual(['on']);
    await h.sidecar.close();
    expect(attached).toEqual(['on', 'on detached']);
  });

  it('closes what startup opened when a group cannot attach: the listener, and the groups attached before it', async () => {
    // A port that was free a moment ago, so the test can tell whether the sidecar let it go
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const detached: string[] = [];
    const first = defineGroup({ name: 'seam-test-first', handlers: {}, attach: () => () => { detached.push('first'); } });
    const broken = defineGroup({ name: 'seam-test-broken', handlers: {}, attach: () => { throw new Error('cannot attach'); } });
    await expect(startHarness({ env: { HERMES_SIDECAR_PORT: String(port) }, sidecar: { groups: withGroups(first, broken) } }))
      .rejects.toThrow('cannot attach');
    expect(detached).toEqual(['first']);
    const again = net.createServer();
    await new Promise<void>((resolve, reject) => {
      again.once('error', reject);
      again.listen(port, '127.0.0.1', () => resolve());
    });
    await new Promise<void>((resolve) => again.close(() => resolve()));
  });

  it('takes a group whose `enabled` does not answer in time as off', async () => {
    const slow = defineGroup({ name: 'seam-test-slow', handlers: { 'agents.files.get': () => ({}) }, enabled: () => new Promise<boolean>(() => {}) });
    const c = await start(withGroups(slow), { sidecar: { enableTimeoutMs: 50 } });
    expect((c.hello!.features as { methods: string[] }).methods).not.toContain('agents.files.get');
  });
});

describe('ctx.invoke', () => {
  it('calls a registered method with every scope, and refuses one that is not', async () => {
    let fromTool: unknown = null;
    const group = defineGroup({
      name: 'seam-test',
      handlers: {
        'agents.files.list': async (_p, ctx) => {
          fromTool = await ctx.invoke('agents.list');
          await expect(ctx.invoke('agents.create')).rejects.toMatchObject({ message: 'unknown method: agents.create' });
          // afterResponse work runs: a send through invoke starts its run
          return ctx.invoke('chat.send', { sessionKey: MAIN, message: 'from inside', idempotencyKey: 'inside-1' });
        },
      },
    });
    const c = await start(withGroups(group), {});
    expect(await c.request('agents.files.list')).toEqual({ runId: 'inside-1', status: 'started' });
    expect(fromTool).toMatchObject({ defaultId: 'hermes' });
    await c.waitForRunEnd('inside-1');
  });
});

describe('connections', () => {
  it('give a handler its connection, keep per-connection state, and tell hooks of ready and closed connections', async () => {
    const events: string[] = [];
    const subscribe = defineGroup({
      name: 'seam-test',
      handlers: {
        'agents.files.list': (params, ctx, call) => {
          const subs = call.connection!.data('seam-test', () => new Set<string>());
          subs.add(String(params.key));
          return { subscribed: true, count: subs.size, live: ctx.hub.readyCount };
        },
      },
      attach: (ctx) => {
        const offReady = ctx.hub.onReady((conn) => events.push(`ready ${conn.id}`));
        const offClose = ctx.hub.onClose((conn) => events.push(`closed ${conn.id}`));
        return () => { offReady(); offClose(); };
      },
    });
    const a = await start(withGroups(subscribe));
    const b = await h.client();
    expect(await a.request('agents.files.list', { key: MAIN })).toEqual({ subscribed: true, count: 1, live: 2 });
    expect(await a.request('agents.files.list', { key: 'agent:hermes:direct:x' })).toMatchObject({ count: 2 });
    const hub = h.sidecar.ctx.hub;
    const subscribed = (conn: Connection) => conn.data('seam-test', () => new Set<string>()).has(MAIN);
    expect(hub.broadcast('seam-test.message', { sessionKey: MAIN }, subscribed)).toBe(1);
    await a.waitFor(() => a.events.some((e) => e.event === 'seam-test.message'));
    expect(b.events.some((e) => e.event === 'seam-test.message')).toBe(false);
    const bConn = hub.ready().find((conn) => !subscribed(conn))!;
    expect(hub.sendTo(bConn.id, 'seam-test.message', { only: 'b' })).toBe(true);
    await b.waitFor(() => b.events.some((e) => e.event === 'seam-test.message'));
    expect(hub.sendTo('nope', 'x', {})).toBe(false);
    b.close();
    await sleep(50);
    expect(hub.readyCount).toBe(1);
    expect(events.filter((e) => e.startsWith('ready'))).toHaveLength(2);
    expect(events.filter((e) => e.startsWith('closed'))).toEqual([`closed ${bConn.id}`]);
  });
});

describe('hooks and rules a group adds from attach', () => {
  it('lets a history hook add to every chat.history answer', async () => {
    const history = defineGroup({
      name: 'seam-test',
      handlers: {},
      attach: (ctx) => {
        const hook = (answer: Record<string, unknown>, info: { sessionKey: string; cursorRead: boolean }) => ({ ...answer, seen: info.sessionKey });
        ctx.hooks.history.add(hook);
        return () => { ctx.hooks.history.delete(hook); };
      },
    });
    const c = await start(withGroups(history));
    expect(await c.request('chat.history', { sessionKey: MAIN })).toMatchObject({ messages: [], seen: MAIN });
  });

  it('lets a key rule name sessions of its kind, and find them again by that key', async () => {
    // A kind of session no group names (cron names `source: "cron"` sessions with its own rule)
    const rule = defineGroup({
      name: 'seam-test',
      handlers: {},
      attach: (ctx) => ctx.directory.addKeyRule({
        keyFor: (session) => (session.source === 'seam-test' ? `agent:hermes:seam-test:job-1:run:${session.id}` : null),
        sessionIdFor: (key) => /^agent:hermes:seam-test:job-1:run:(.+)$/.exec(key)?.[1] ?? null,
      }),
    });
    const c = await start(withGroups(rule), {
      seed: (fake) => fake.store.seedTurn(fake.store.createSession({ id: 'seam_run_1', source: 'seam-test' }).id, 'scheduled', 'done'),
    });
    const list = await c.request('sessions.list', {}) as { sessions: Array<{ key: string }> };
    expect(list.sessions.map((s) => s.key)).toContain('agent:hermes:seam-test:job-1:run:seam_run_1');
    // A fresh sidecar state: the key is found again through the rule
    h.sidecar.ctx.state.deleteSession('agent:hermes:seam-test:job-1:run:seam_run_1');
    const read = await c.request('chat.history', { sessionKey: 'agent:hermes:seam-test:job-1:run:seam_run_1' }) as { sessionId: string; messages: unknown[] };
    expect(read).toMatchObject({ sessionId: 'seam_run_1' });
    expect(read.messages).toHaveLength(2);
  });

  it('keeps the sessions a group excludes out of the session list, and only while that group is on', async () => {
    const seed = (fake: Parameters<NonNullable<HarnessOptions['seed']>>[0]) => {
      fake.store.createSession({ id: 'seam-test-throwaway-1' });
      fake.store.createSession({ id: 'kept_1' });
    };
    const excluding = (enabled: boolean) => defineGroup({
      name: 'seam-test',
      handlers: {},
      enabled: () => enabled,
      excludeSession: (id) => id.startsWith('seam-test-throwaway-'),
    });
    let c = await start(withGroups(excluding(true)), { seed });
    let listed = (await c.request('sessions.list', {}) as { sessions: Array<{ key: string }> }).sessions.map((s) => s.key);
    expect(listed).toContain('agent:hermes:direct:kept_1');
    expect(listed.some((key) => key.includes('seam-test-throwaway'))).toBe(false);
    await h.close();
    c = await start(withGroups(excluding(false)), { seed });
    listed = (await c.request('sessions.list', {}) as { sessions: Array<{ key: string }> }).sessions.map((s) => s.key);
    expect(listed).toContain('agent:hermes:direct:seam-test-throwaway-1');
  });

  it('applies a group\'s exclusion to a list read from the cache too', async () => {
    const throwaway = new Set<string>();
    const group = defineGroup({ name: 'seam-test', handlers: {}, excludeSession: (id) => throwaway.has(id) });
    await start(withGroups(group), { seed: (fake) => { fake.store.createSession({ id: 'made_then_hidden' }); } });
    const { directory } = h.sidecar.ctx;
    expect((await directory.listHermes()).map((s) => s.id)).toContain('made_then_hidden');
    // Excluded after the list was read and cached: the next read, from the cache, leaves it out
    throwaway.add('made_then_hidden');
    expect((await directory.listHermes()).map((s) => s.id)).not.toContain('made_then_hidden');
    throwaway.delete('made_then_hidden');
    expect((await directory.listHermes()).map((s) => s.id)).toContain('made_then_hidden');
  });

  it('says whether Hermes cut the session list short', async () => {
    await start(METHOD_GROUPS, { seed: (fake) => { for (let i = 0; i < 205; i++) fake.store.createSession({ id: `many_${i}` }); } });
    const page = await h.sidecar.ctx.directory.listHermesPage();
    expect(page.truncated).toBe(true);
    expect(page.sessions).toHaveLength(200);
    await h.close();
    await start(METHOD_GROUPS, { seed: (fake) => { fake.store.createSession({ id: 'few_1' }); } });
    expect(await h.sidecar.ctx.directory.listHermesPage()).toMatchObject({ truncated: false, sessions: [expect.objectContaining({ id: 'few_1' })] });
  });

  it('fills a full list again when a group\'s exclusions take sessions out of it, and says where Hermes\' list stopped', async () => {
    const excluded = new Set<string>();
    const group = defineGroup({ name: 'seam-test', handlers: {}, excludeSession: (id) => excluded.has(id) });
    await start(withGroups(group), {
      seed: (fake) => {
        // 205 sessions, the newest most active; ten of the newest are a group's own
        for (let i = 0; i < 205; i++) fake.store.createSession({ id: `s_${String(i).padStart(3, '0')}`, lastActive: 2_000_000 - i });
        for (let i = 0; i < 10; i++) excluded.add(`s_${String(i).padStart(3, '0')}`);
      },
    });
    const page = await h.sidecar.ctx.directory.listHermesPage();
    expect(page.sessions).toHaveLength(195);
    expect(page.sessions.some((s) => excluded.has(s.id))).toBe(false);
    // Two reads are two queries: a list put together from them is never taken as complete
    expect(page.truncated).toBe(true);
    expect(page.oldestActive).toBe(2_000_000 - 204);
  });

  it('takes oldestActive from the sessions in Hermes\' activity window, not the pinned ones it adds after it', async () => {
    await start(METHOD_GROUPS, {
      seed: (fake) => {
        for (let i = 0; i < 5; i++) fake.store.createSession({ id: `w_${i}`, lastActive: 4_000_000 - i });
        // Hermes lists pinned sessions after its window, whatever their activity
        fake.store.createSession({ id: 'pinned_old', lastActive: 1_000 }).extra.pinned = true;
      },
    });
    const page = await h.sidecar.ctx.directory.listHermesPage();
    expect(page.sessions.map((s) => s.id)).toContain('pinned_old');
    expect(page).toMatchObject({ truncated: false, oldestActive: 4_000_000 - 4 });
  });

  it('says where Hermes\' list stopped when it cut it short', async () => {
    await start(METHOD_GROUPS, { seed: (fake) => { for (let i = 0; i < 300; i++) fake.store.createSession({ id: `t_${i}`, lastActive: 3_000_000 - i }); } });
    const page = await h.sidecar.ctx.directory.listHermesPage();
    expect(page).toMatchObject({ truncated: true });
    expect(page.sessions).toHaveLength(200);
    expect(page.oldestActive).toBe(3_000_000 - 199);
  });

  it('keeps the pinned sessions Hermes adds after its 200-session window, and still leaves out the ones a group excludes', async () => {
    const excluded = new Set<string>(['pinned_hidden_by_group']);
    const group = defineGroup({ name: 'seam-test', handlers: {}, excludeSession: (id) => excluded.has(id) });
    await start(withGroups(group), {
      seed: (fake) => {
        for (const id of ['pinned_old', 'pinned_hidden_by_group']) fake.store.createSession({ id, lastActive: 1_000 }).extra.pinned = true;
        for (let i = 0; i < 205; i++) fake.store.createSession({ id: `newer_${i}`, lastActive: 5_000_000 - i });
      },
    });
    // Hermes answers its activity window, then the pinned sessions not in it (sessions.py:1436-1461)
    const { hermes } = h.sidecar.ctx;
    const windowOnly = hermes.sessions.list.bind(hermes.sessions);
    hermes.sessions.list = async (options = {}) => {
      const page = await windowOnly(options);
      if ((options.offset ?? 0) !== 0) return page;
      const shown = new Set(page.sessions.map((s) => s.id));
      const pins = [...h.fake.store.sessions.values()].filter((s) => s.extra.pinned === true && !shown.has(s.id));
      return { ...page, sessions: [...page.sessions, ...await Promise.all(pins.map((s) => hermes.sessions.get(s.id)))] };
    };
    h.sidecar.ctx.directory.invalidate();
    const c = await h.client();
    const listed = await c.request('sessions.list', { limit: 500 }) as { sessions: Array<{ key: string }> };
    const keys = listed.sessions.map((s) => s.key);
    expect(keys).toContain('agent:hermes:direct:pinned_old');
    expect(keys).not.toContain('agent:hermes:direct:pinned_hidden_by_group');
    expect(keys.filter((k) => k.includes(':direct:newer_'))).toHaveLength(200);
    const page = await h.sidecar.ctx.directory.listHermesPage();
    expect(page.truncated).toBe(true);
    expect(page.oldestActive).toBe(5_000_000 - 199);
  });

  /**
   * The client's list made to answer as Hermes does (sessions.py:1411-1461): an activity window of
   * `limit` rows at `offset`, `has_more` from the count of unpinned rows only, then the pinned sessions
   * outside the window (on the first page).
   */
  function hermesLikeList(): void {
    const { hermes } = h.sidecar.ctx;
    const all = () => [...h.fake.store.sessions.values()].filter((s) => s.rotatedTo === null).sort((a, b) => b.lastActive - a.lastActive);
    hermes.sessions.list = async (options = {}) => {
      const limit = options.limit ?? 50;
      const offset = options.offset ?? 0;
      const rows = all();
      const window = rows.slice(offset, offset + limit);
      const unpinned = rows.filter((s) => s.extra.pinned !== true);
      const inWindow = new Set(window.map((s) => s.id));
      const pins = offset === 0 ? rows.filter((s) => s.extra.pinned === true && !inWindow.has(s.id)) : [];
      const sessions = await Promise.all([...window, ...pins].map((s) => hermes.sessions.get(s.id)));
      return { sessions, hasMore: unpinned.length > offset + limit };
    };
    h.sidecar.ctx.directory.invalidate();
  }

  it('backfills from the end of Hermes\' activity window, not from the end of its answer with pins appended', async () => {
    const excluded = new Set<string>(['newer_000']);
    const group = defineGroup({ name: 'seam-test', handlers: {}, excludeSession: (id) => excluded.has(id) });
    await start(withGroups(group), {
      seed: (fake) => {
        fake.store.createSession({ id: 'pinned_old', lastActive: 1_000 }).extra.pinned = true;
        for (let i = 0; i < 205; i++) fake.store.createSession({ id: `newer_${String(i).padStart(3, '0')}`, lastActive: 5_000_000 - i });
      },
    });
    hermesLikeList();
    const page = await h.sidecar.ctx.directory.listHermesPage();
    const ids = page.sessions.map((s) => s.id);
    // newer_200 is the first session past the window: the one to fill in for the excluded newer_000
    expect(ids).toContain('newer_200');
    expect(ids).toContain('pinned_old');
    expect(ids.filter((id) => id.startsWith('newer_'))).toHaveLength(200);
  });

  it('does not take a full window holding a pin for a complete list', async () => {
    await start(METHOD_GROUPS, {
      seed: (fake) => {
        fake.store.createSession({ id: 'pinned_recent', lastActive: 9_000_000 }).extra.pinned = true;
        for (let i = 0; i < 200; i++) fake.store.createSession({ id: `u_${String(i).padStart(3, '0')}`, lastActive: 5_000_000 - i });
      },
    });
    hermesLikeList();
    const page = await h.sidecar.ctx.directory.listHermesPage();
    expect(page.sessions.map((s) => s.id)).toContain('u_199');
    expect(page.truncated).toBe(true);
  });

  it('leaves a session a group deleted out of a list Hermes answered before the delete, by id or by lineage', async () => {
    let tip = '';
    const c = await start(METHOD_GROUPS, {
      seed: (fake) => {
        fake.store.createSession({ id: 'deleted_root' });
        // Compressed since the group last read it: the list holds the tip, under the root it knows
        tip = fake.store.rotate('deleted_root').id;
        fake.store.createSession({ id: 'deleted_plain' });
        fake.store.createSession({ id: 'still_here' });
      },
    });
    const { directory, hermes } = h.sidecar.ctx;
    // Hermes answers the list with all three, and the answer is held on its way back
    const listing = h.fake.holdNext('GET', '/api/sessions', { mode: 'after' });
    const reading = c.request('sessions.list', { limit: 200 }) as Promise<{ sessions: Array<{ key: string; sessionId?: string }> }>;
    await listing.reached;
    // A group deletes two of them meanwhile, knowing one only by the id and root it mapped before the rotation
    expect(await hermes.sessions.delete('deleted_root')).toBe(true);
    directory.noteDeleted('deleted_root', 'deleted_root');
    expect(await hermes.sessions.delete('deleted_plain')).toBe(true);
    directory.noteDeleted('deleted_plain');
    listing.release();
    const listed = (await reading).sessions.map((s) => s.key);
    expect(listed).toContain('agent:hermes:direct:still_here');
    expect(listed.some((key) => key.includes('deleted_') || key.includes(tip))).toBe(false);
    // Nor did the late answer map them to keys
    expect(h.sidecar.ctx.state.sessionByHermesId(tip)).toBeNull();
    expect(h.sidecar.ctx.state.sessionByHermesId('deleted_plain')).toBeNull();
  });

  it('lists the runs Hermes holds', async () => {
    const c = await start(METHOD_GROUPS);
    h.fake.store.scripts.push([{ hang: true }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'long', idempotencyKey: 'active-1' });
    await c.waitFor(() => c.runKinds('active-1').includes('chat:status'));
    expect(h.sidecar.ctx.runs.activeRuns()).toEqual([{ runId: 'active-1', sessionKey: MAIN, hermesRunId: expect.stringMatching(/^run_/), createdAt: h.sidecar.ctx.state.send('active-1')!.createdAt }]);
    await c.request('chat.abort', { sessionKey: MAIN });
    await c.waitForRunEnd('active-1');
    expect(h.sidecar.ctx.runs.activeRuns()).toEqual([]);
  });
});
