/**
 * `subagents` over HTTP against the sidecar and the fake: the child sessions made through the
 * sidecar under the calling session, with runs the sidecar started in them, as Nerve's Kanban
 * poller tracks them. HS-01's session methods are a stand-in here (tools-helpers.ts).
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { SendRecord } from '../../src/state/store.js';
import { compactDuration, entryFor, newestSends } from '../../src/tools/subagents.js';
import { sleep, startHarness, type GatewayClient, type Harness } from '../helpers/harness.js';
import { detailsOf, invokeTool, MAIN, sessionsStandIn, until, withGroups } from './tools-helpers.js';

let h: Harness;
afterEach(async () => {
  await h?.close();
});

type Entry = Record<string, unknown> & { sessionKey: string; status: string };
type Listing = Record<string, unknown> & { active: Entry[]; recent: Entry[]; total: number; text: string };

async function setup(): Promise<GatewayClient> {
  const standIn = sessionsStandIn();
  h = await startHarness({ sidecar: { groups: withGroups(standIn.group) } });
  return h.client();
}

async function list(args: Record<string, unknown> = { action: 'list', recentMinutes: 120 }): Promise<Listing> {
  return detailsOf(await invokeTool(h.sidecar.port, { tool: 'subagents', args, sessionKey: 'main' })) as Listing;
}

/** A child of the main conversation, made as Nerve's Kanban makes one, with a run in it. */
async function launch(c: GatewayClient, child: string, label: string, runId: string): Promise<void> {
  await c.request('sessions.create', { key: child, parentSessionKey: MAIN, label });
  await c.request('sessions.send', { key: child, message: `Task: ${label}`, idempotencyKey: runId });
}

describe('subagents', () => {
  it('lists a child\'s run while it goes, then as done, with the run id Nerve launched it with', async () => {
    const c = await setup();
    const child = 'agent:hermes:subagent:0d9d8c1e-1111-4a4a-9a9a-000000000001';
    h.fake.store.scripts.push([{ gate: 'finish' }, { delta: 'Finished: 42' }, { complete: 'Finished: 42' }]);
    await launch(c, child, 'kanban task one', 'kanban-subagent-1');

    const going = await until(() => list(), (l) => l.active.length === 1, 5_000, 'the run in the active list');
    expect(going).toMatchObject({ status: 'ok', action: 'list', requesterSessionKey: MAIN, callerSessionKey: MAIN, callerIsSubagent: false, total: 1, recent: [] });
    expect(going.active[0]).toMatchObject({ index: 1, runId: 'kanban-subagent-1', sessionKey: child, label: 'kanban task one', status: 'running' });
    expect(typeof going.active[0].startedAt).toBe('number');
    expect(going.active[0].endedAt).toBeUndefined();
    expect(going.text).toContain('1. kanban task one');

    h.fake.store.openGate('finish');
    await c.waitForRunEnd('kanban-subagent-1');
    const over = await until(() => list(), (l) => l.recent.length === 1, 5_000, 'the run in the recent list');
    expect(over.active).toEqual([]);
    expect(over.recent[0]).toMatchObject({ runId: 'kanban-subagent-1', sessionKey: child, status: 'done' });
    expect(over.recent[0].endedAt as number).toBeGreaterThanOrEqual(over.recent[0].startedAt as number);
    expect(over.recent[0].runtimeMs).toBe((over.recent[0].endedAt as number) - (over.recent[0].startedAt as number));
    expect(over.recent[0].error).toBeUndefined();
    expect(over.text).toMatch(/recent \(last 120m\):\n1\. kanban task one \(\d+s\) done$/);

    // Its result is what sessions_history reads for it
    const history = detailsOf(await invokeTool(h.sidecar.port, { tool: 'sessions_history', args: { sessionKey: child, limit: 3 } }));
    const last = (history.messages as Array<Record<string, unknown>>).at(-1)!;
    expect(last).toMatchObject({ role: 'assistant', __openclaw: { runId: 'kanban-subagent-1', runTerminal: true } });
  });

  it('reports a failed run with its error, and a stopped one as killed', async () => {
    const c = await setup();
    const failing = 'agent:hermes:subagent:0d9d8c1e-2222-4a4a-9a9a-000000000002';
    const stopped = 'agent:hermes:subagent:0d9d8c1e-3333-4a4a-9a9a-000000000003';
    h.fake.store.scripts.push([{ fail: 'Unknown provider: nowhere' }]);
    await launch(c, failing, 'fails', 'kanban-fail');
    await c.waitForRunEnd('kanban-fail');
    h.fake.store.scripts.push([{ hang: true }]);
    await launch(c, stopped, 'stopped', 'kanban-stop');
    await until(() => list(), (l) => l.active.some((e) => e.sessionKey === stopped), 5_000, 'the second run going');
    await c.request('chat.abort', { sessionKey: stopped });
    await c.waitForRunEnd('kanban-stop');

    const listing = await until(() => list(), (l) => l.recent.length === 2, 5_000, 'both runs over');
    const byKey = new Map(listing.recent.map((e) => [e.sessionKey, e]));
    expect(byKey.get(failing)).toMatchObject({ runId: 'kanban-fail', status: 'failed', error: 'Unknown provider: nowhere' });
    expect(byKey.get(stopped)).toMatchObject({ runId: 'kanban-stop', status: 'killed' });
    expect(byKey.get(stopped)!.error).toBeUndefined();
    // Newest first, numbered on from the active list
    expect(listing.recent.map((e) => e.index)).toEqual([1, 2]);
    expect(listing.recent[0].sessionKey).toBe(stopped);
  });

  it('leaves out runs that ended before the window, children of other sessions, and children without a run', async () => {
    const c = await setup();
    const child = 'agent:hermes:subagent:0d9d8c1e-4444-4a4a-9a9a-000000000004';
    await launch(c, child, 'quick', 'kanban-quick');
    await c.waitForRunEnd('kanban-quick');
    await until(() => list(), (l) => l.recent.length === 1, 5_000, 'the run over');
    // Made, never sent to: no run to report
    await c.request('sessions.create', { key: 'agent:hermes:subagent:idle', parentSessionKey: MAIN, label: 'idle' });
    // A child of another session
    await c.request('sessions.create', { key: 'agent:hermes:subagent:grandchild', parentSessionKey: child, label: 'grandchild' });
    await c.request('sessions.send', { key: 'agent:hermes:subagent:grandchild', message: 'go', idempotencyKey: 'grandchild-run' });
    await c.waitForRunEnd('grandchild-run');

    const listing = await list();
    expect(listing.total).toBe(1);
    expect(listing.recent.map((e) => e.sessionKey)).toEqual([child]);
    // Its own children are listed when the call runs as it
    const asChild = detailsOf(await invokeTool(h.sidecar.port, { tool: 'subagents', args: {}, sessionKey: child })) as Listing;
    expect(asChild.requesterSessionKey).toBe(child);
    expect(asChild.recent.map((e) => e.sessionKey)).toEqual(['agent:hermes:subagent:grandchild']);

    // Ended more than a minute ago: outside a one-minute window, still counted
    await sleep(5);
    const narrow = await list({ recentMinutes: 1 });
    expect(narrow.recent).toHaveLength(1);
    const send = h.sidecar.ctx.state.send('kanban-quick')!;
    h.sidecar.ctx.state.putSend({ ...send, endedAt: Date.now() - 2 * 60_000 });
    const stale = await list({ recentMinutes: 1 });
    expect(stale.recent).toEqual([]);
    expect(stale.total).toBe(1);
    expect(stale.text).toBe('active subagents:\n(none)\n\nrecent (last 1m):\n(none)');
  });

  it('answers an empty list on a sidecar whose sessions.list knows no parents (the chat core alone)', async () => {
    h = await startHarness();
    expect(await list()).toEqual({
      status: 'ok', action: 'list', requesterSessionKey: MAIN, callerSessionKey: MAIN, callerIsSubagent: false,
      total: 0, active: [], recent: [], text: 'active subagents:\n(none)\n\nrecent (last 120m):\n(none)',
    });
  });

  it('refuses wait and cancel, and a window that is not a number', async () => {
    h = await startHarness();
    for (const args of [{ action: 'wait', runIds: ['x'] }, { action: 'cancel', runId: 'x' }, { action: 'steer' }]) {
      const answer = await invokeTool(h.sidecar.port, { tool: 'subagents', args });
      expect(answer.status).toBe(400);
      expect(answer.body.error).toEqual({ type: 'tool_error', message: 'subagents: the Hermes sidecar supports action "list" only' });
    }
    expect((await invokeTool(h.sidecar.port, { tool: 'subagents', args: { recentMinutes: 'soon' } })).status).toBe(400);
    expect((await invokeTool(h.sidecar.port, { tool: 'subagents', args: { recentMinutes: 0 } })).status).toBe(400);
    // Past OpenClaw's 1440 minutes, the window is 1440
    expect((await list({ recentMinutes: 100_000 })).text).toContain('recent (last 1440m)');
  });
});

describe('subagents pieces', () => {
  const send = (key: string, sessionKey: string, createdAt: number, extra: Partial<SendRecord> = {}): SendRecord => ({
    key, sessionKey, sessionId: 's', hermesRunId: 'r', textDigest: 'd', pendingText: null, status: 'completed',
    createdAt, endedAt: createdAt + 1_000, userRowId: null, lastRowId: null, terminalRowId: null, ...extra,
  });

  it('takes the newest send of each session asked for', () => {
    const sends = [send('a1', 'A', 1), send('a2', 'A', 3), send('b1', 'B', 2), send('c1', 'C', 9)];
    const newest = newestSends(sends, new Set(['A', 'B']));
    expect([...newest].map(([k, s]) => [k, s.key])).toEqual([['A', 'a2'], ['B', 'b1']]);
  });

  it('builds an entry from the row\'s status only, with times from the send', () => {
    const now = 100_000;
    expect(entryFor({ key: 'k' }, send('r', 'k', 1), now)).toBeNull();
    expect(entryFor({ key: 'k', status: 'weird' }, null, now)).toBeNull();
    expect(entryFor({ key: 'k', hasActiveRun: true, label: 'x'.repeat(60) }, send('r', 'k', 40_000, { status: 'running', endedAt: null }), now)).toEqual({
      runId: 'r', sessionKey: 'k', label: 'x'.repeat(48), status: 'running', startedAt: 40_000, runtime: '1m', runtimeMs: 60_000,
    });
    expect(entryFor({ key: 'k', status: 'failed', endedAt: 50_000, error: 'boom', model: 'glm-5.3', modelProvider: 'opencode-go' }, null, now)).toEqual({
      sessionKey: 'k', label: 'k', status: 'failed', endedAt: 50_000, model: 'opencode-go/glm-5.3', error: 'boom',
    });
    expect(entryFor({ key: 'k', status: 'done', error: 'old' }, send('r', 'k', 1), now)).toMatchObject({ status: 'done', endedAt: 1_001 });
    expect(entryFor({ key: 'k', status: 'done', error: 'old' }, send('r', 'k', 1), now)!.error).toBeUndefined();
  });

  it('writes durations as OpenClaw\'s compact form does', () => {
    expect([0, 45_000, 60_000, 192_000, 3_600_000, 7_500_000].map(compactDuration)).toEqual(['0s', '45s', '1m', '3m12s', '1h', '2h5m']);
  });
});
