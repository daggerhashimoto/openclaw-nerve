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

/** The real groups, with test groups standing in for the named seam groups (their methods are in the manifest). */
function withGroups(...replacements: Group[]): readonly Group[] {
  const names = new Set(replacements.map((g) => g.name));
  return [...METHOD_GROUPS.filter((g) => !names.has(g.name)), ...replacements];
}

async function start(groups: readonly Group[], options: HarnessOptions = {}) {
  h = await startHarness({ ...options, sidecar: { ...options.sidecar, groups } });
  return h.client();
}

describe('a group\'s own settings', () => {
  it('are parsed from the harness env and read with ctx.settings.get', async () => {
    const settings = defineSettings('status', (read) => ({ pollMs: read.integer('HERMES_SIDECAR_STATUS_POLL_MS', { default: 5_000, min: 100, max: 60_000 }) }));
    const status = defineGroup({ name: 'status', settings, handlers: { status: (_p, ctx) => ctx.settings.get(settings) } });
    const c = await start(withGroups(status), { env: { HERMES_SIDECAR_STATUS_POLL_MS: '250' } });
    expect(await c.request('status')).toEqual({ pollMs: 250 });
  });

  it('stop startup with the problem, naming the variable', async () => {
    const settings = defineSettings('status', (read) => read.integer('HERMES_SIDECAR_STATUS_POLL_MS', { default: 5_000, min: 100, max: 60_000 }));
    const status = defineGroup({ name: 'status', settings, handlers: {} });
    await expect(startHarness({ env: { HERMES_SIDECAR_STATUS_POLL_MS: 'soon' }, sidecar: { groups: withGroups(status) } }))
      .rejects.toThrow(/HERMES_SIDECAR_STATUS_POLL_MS must be an integer from 100 to 60000/);
  });
});

describe('enabled and attach', () => {
  it('advertises a group only when it is on, and attaches only then', async () => {
    const attached: string[] = [];
    const questions = defineGroup({
      name: 'questions',
      handlers: { 'question.list': () => ({ questions: [] }) },
      events: ['question.requested'],
      enabled: async () => false,
      attach: () => { attached.push('questions'); },
    });
    const usage = defineGroup({
      name: 'usage',
      handlers: { 'usage.status': () => ({ ok: true }) },
      enabled: () => Promise.resolve(true),
      attach: () => {
        attached.push('usage');
        return () => { attached.push('usage detached'); };
      },
    });
    const c = await start(withGroups(questions, usage));
    const methods = (c.hello!.features as { methods: string[]; events: string[] }).methods;
    expect(methods).toContain('usage.status');
    expect(methods).not.toContain('question.list');
    expect((c.hello!.features as { events: string[] }).events).not.toContain('question.requested');
    await expect(c.request('question.list')).rejects.toMatchObject({ message: 'unknown method: question.list' });
    expect(attached).toEqual(['usage']);
    await h.sidecar.close();
    expect(attached).toEqual(['usage', 'usage detached']);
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
    await expect(startHarness({ env: { HERMES_SIDECAR_PORT: String(port) }, sidecar: { groups: [...METHOD_GROUPS, first, broken] } }))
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
    const questions = defineGroup({ name: 'questions', handlers: { 'question.list': () => ({}) }, enabled: () => new Promise<boolean>(() => {}) });
    const c = await start(withGroups(questions), { sidecar: { enableTimeoutMs: 50 } });
    expect((c.hello!.features as { methods: string[] }).methods).not.toContain('question.list');
  });
});

describe('ctx.invoke', () => {
  it('calls a registered method with every scope, and refuses one that is not', async () => {
    let fromTool: unknown = null;
    const status = defineGroup({
      name: 'status',
      handlers: {
        status: async (_p, ctx) => {
          fromTool = await ctx.invoke('agents.list');
          await expect(ctx.invoke('agents.create')).rejects.toMatchObject({ message: 'unknown method: agents.create' });
          // afterResponse work runs: a send through invoke starts its run
          return ctx.invoke('chat.send', { sessionKey: MAIN, message: 'from inside', idempotencyKey: 'inside-1' });
        },
      },
    });
    const c = await start(withGroups(status), {});
    expect(await c.request('status')).toEqual({ runId: 'inside-1', status: 'started' });
    expect(fromTool).toMatchObject({ defaultId: 'hermes' });
    await c.waitForRunEnd('inside-1');
  });
});

describe('connections', () => {
  it('give a handler its connection, keep per-connection state, and tell hooks of ready and closed connections', async () => {
    const events: string[] = [];
    const subscribe = defineGroup({
      name: 'events',
      handlers: {
        'sessions.messages.subscribe': (params, ctx, call) => {
          const subs = call.connection!.data('events', () => new Set<string>());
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
    expect(await a.request('sessions.messages.subscribe', { key: MAIN })).toEqual({ subscribed: true, count: 1, live: 2 });
    expect(await a.request('sessions.messages.subscribe', { key: 'agent:hermes:direct:x' })).toMatchObject({ count: 2 });
    const hub = h.sidecar.ctx.hub;
    const subscribed = (conn: Connection) => conn.data('events', () => new Set<string>()).has(MAIN);
    expect(hub.broadcast('session.message', { sessionKey: MAIN }, subscribed)).toBe(1);
    await a.waitFor(() => a.events.some((e) => e.event === 'session.message'));
    expect(b.events.some((e) => e.event === 'session.message')).toBe(false);
    const bConn = hub.ready().find((conn) => !subscribed(conn))!;
    expect(hub.sendTo(bConn.id, 'session.message', { only: 'b' })).toBe(true);
    await b.waitFor(() => b.events.some((e) => e.event === 'session.message'));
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
    const sessions = defineGroup({
      ...METHOD_GROUPS.find((g) => g.name === 'sessions')!,
      attach: (ctx) => {
        const hook = (answer: Record<string, unknown>, info: { sessionKey: string; cursorRead: boolean }) => ({ ...answer, seen: info.sessionKey });
        ctx.hooks.history.add(hook);
        return () => { ctx.hooks.history.delete(hook); };
      },
    });
    const c = await start(withGroups(sessions));
    expect(await c.request('chat.history', { sessionKey: MAIN })).toMatchObject({ messages: [], seen: MAIN });
  });

  it('lets a key rule name sessions of its kind, and find them again by that key', async () => {
    const cron = defineGroup({
      name: 'cron',
      handlers: {},
      attach: (ctx) => ctx.directory.addKeyRule({
        keyFor: (session) => (session.source === 'cron' ? `agent:hermes:cron:job-1:run:${session.id}` : null),
        sessionIdFor: (key) => /^agent:hermes:cron:job-1:run:(.+)$/.exec(key)?.[1] ?? null,
      }),
    });
    const c = await start(withGroups(cron), {
      seed: (fake) => fake.store.seedTurn(fake.store.createSession({ id: 'cron_run_1', source: 'cron' }).id, 'scheduled', 'done'),
    });
    const list = await c.request('sessions.list', {}) as { sessions: Array<{ key: string }> };
    expect(list.sessions.map((s) => s.key)).toContain('agent:hermes:cron:job-1:run:cron_run_1');
    // A fresh sidecar state: the key is found again through the rule
    h.sidecar.ctx.state.deleteSession('agent:hermes:cron:job-1:run:cron_run_1');
    const read = await c.request('chat.history', { sessionKey: 'agent:hermes:cron:job-1:run:cron_run_1' }) as { sessionId: string; messages: unknown[] };
    expect(read).toMatchObject({ sessionId: 'cron_run_1' });
    expect(read.messages).toHaveLength(2);
  });

  it('lists the runs Hermes holds', async () => {
    const c = await start(METHOD_GROUPS);
    h.fake.store.scripts.push([{ hang: true }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'long', idempotencyKey: 'active-1' });
    await c.waitFor(() => c.runKinds('active-1').includes('chat:status'));
    expect(h.sidecar.ctx.runs.activeRuns()).toEqual([{ runId: 'active-1', sessionKey: MAIN, hermesRunId: expect.stringMatching(/^run_/) }]);
    await c.request('chat.abort', { sessionKey: MAIN });
    await c.waitForRunEnd('active-1');
    expect(h.sidecar.ctx.runs.activeRuns()).toEqual([]);
  });
});
