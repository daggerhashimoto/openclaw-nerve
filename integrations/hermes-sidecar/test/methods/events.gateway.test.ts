/**
 * Session events through the real sidecar and the fake Hermes: subscriptions, rows of a turn sent from
 * another client and of turns made "by someone else" in Hermes (its CLI, its cron), the session
 * list's changes, reconnects, and no requests to Hermes while nobody is connected.
 *
 * Turns outside the sidecar are made in the fake with `store.startRun` and `appendRow`, on sessions
 * shaped like the captures in test/fixtures/events-*.json (captured from Hermes v1.0.0 at commit
 * 2e0157dd on 2026-12-09): a CLI session `local-<64 hex>` with `source: "local"`, a cron session
 * with `source: "cron"`.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { asMessagesPage, asSessionList } from '../../src/hermes/types.js';
import { sessionEventsOf } from '../../src/methods/events.js';
import { sleep, startHarness, type Frame, type GatewayClient, type Harness, type HarnessOptions } from '../helpers/harness.js';
import { expectValidPayload, readFrameLog, validateFrames } from '../helpers/schema.js';

const MAIN = 'agent:hermes:main';
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures');
const captured = (name: string) => (JSON.parse(readFileSync(path.join(FIXTURES, name), 'utf8')) as { response: { body: unknown } }).response.body;

const CLI_PAGE = asMessagesPage(captured('events-cli-session-messages.json'), 'requested');
const CLI_ID = CLI_PAGE.sessionId;
const CLI_KEY = `agent:hermes:direct:${CLI_ID}`;
const CRON = asSessionList(captured('events-sessions-source-cron.json')).sessions[0];

interface Entry { role: string; content: Array<{ type: string; text?: string }>; __openclaw: { id: string; runId?: string }; idempotencyKey?: string }
interface Committed { sessionKey: string; agentId: string; message: Entry; messageId: string; runId?: string }

const committed = (c: GatewayClient, key?: string): Committed[] => c.events
  .filter((e) => e.event === 'session.message')
  .map((e) => e.payload as Committed)
  .filter((p) => !key || p.sessionKey === key);
const ids = (c: GatewayClient, key?: string) => committed(c, key).map((p) => p.messageId);
const changes = (c: GatewayClient) => c.events.filter((e) => e.event === 'sessions.changed').map((e) => e.payload as Record<string, unknown>);
const idNumber = (id: string) => Number(id.slice(1));

/** A CLI session as the capture shows it, with its two rows. */
function seedCli(fake: Harness['fake']): void {
  const session = fake.store.createSession({ id: CLI_ID, title: 'hsr0-cli-seed', source: 'local', lastActive: 1_796_851_881 });
  for (const row of CLI_PAGE.rows) fake.store.appendRow(session.id, { role: row.role, content: row.content, finish_reason: row.finish_reason ?? null, display_kind: row.display_kind ?? null });
}

let h: Harness;
afterEach(async () => {
  await h?.close();
});

async function start(env: Record<string, string> = {}, options: HarnessOptions = {}): Promise<Harness> {
  h = await startHarness({ ...options, env: { HERMES_SIDECAR_EVENTS_POLL_MS: '250', HERMES_SIDECAR_EVENTS_LIST_POLL_MS: '1000', ...env } });
  return h;
}

/** Wait until the session events have the list's first read in: changes are told against it. */
async function listStarted(): Promise<void> {
  const service = sessionEventsOf(h.sidecar.ctx)!;
  for (let waited = 0; waited < 5_000 && !service.listStarted; waited += 20) await sleep(20);
  expect(service.listStarted).toBe(true);
}

async function history(c: GatewayClient, sessionKey: string): Promise<Entry[]> {
  return ((await c.request('chat.history', { sessionKey, limit: 200 })) as { messages: Entry[] }).messages;
}

describe('sessions.messages.subscribe and unsubscribe', () => {
  it('are advertised with session.message, take the published params, and answer as a gateway does', async () => {
    await start();
    const c = await h.client();
    const features = c.hello!.features as { methods: string[]; events: string[] };
    expect(features.methods).toEqual(expect.arrayContaining(['sessions.messages.subscribe', 'sessions.messages.unsubscribe']));
    expect(features.events).toEqual(expect.arrayContaining(['session.message', 'sessions.changed']));
    const params = { key: MAIN };
    expectValidPayload('events', 'SessionsMessagesSubscribeParams', params);
    expectValidPayload('events', 'SessionsMessagesUnsubscribeParams', params);
    expect(await c.request('sessions.messages.subscribe', params)).toEqual({ subscribed: true, key: MAIN, agentId: 'hermes' });
    expect(await c.request('sessions.messages.subscribe', { key: MAIN, agentId: 'hermes', subscriptionId: 'tab-1' })).toEqual({ subscribed: true, key: MAIN, agentId: 'hermes' });
    expect(await c.request('sessions.messages.unsubscribe', params)).toEqual({ unsubscribed: true, key: MAIN });
    expect(await c.request('sessions.messages.unsubscribe', params)).toEqual({ unsubscribed: false, key: MAIN });
  });

  it('refuse a bad key and what Hermes cannot give, answer subscribed:false for another agent, and need the read scope', async () => {
    await start();
    const c = await h.client();
    await expect(c.request('sessions.messages.subscribe', {})).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: 'key is required' });
    await expect(c.request('sessions.messages.subscribe', { key: 'main' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(c.request('sessions.messages.subscribe', { key: `agent:hermes:${'x'.repeat(300)}` })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    for (const field of [{ initialHistory: { limit: 5 } }, { includeLiveToolOutput: true }, { includeApprovals: true }, { mode: 'narration' }]) {
      await expect(c.request('sessions.messages.subscribe', { key: MAIN, ...field })).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringMatching(/not supported/) });
    }
    expect(await c.request('sessions.messages.subscribe', { key: 'agent:main:main' })).toEqual({ subscribed: false, key: 'agent:main:main' });
    expect(await c.request('sessions.messages.subscribe', { key: MAIN, agentId: 'main' })).toEqual({ subscribed: false, key: MAIN });
    const blind = await h.client({ scopes: ['operator.approvals'] });
    await expect(blind.request('sessions.messages.subscribe', { key: MAIN })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const reader = await h.client({ scopes: ['operator.read'] });
    expect(await reader.request('sessions.messages.subscribe', { key: MAIN })).toMatchObject({ subscribed: true });
  });

  it('are off, and not advertised, with HERMES_SIDECAR_EVENTS=0', async () => {
    await start({ HERMES_SIDECAR_EVENTS: '0' });
    const c = await h.client();
    expect((c.hello!.features as { methods: string[] }).methods).not.toContain('sessions.messages.subscribe');
    expect((c.hello!.features as { events: string[] }).events).not.toContain('session.message');
    await expect(c.request('sessions.messages.subscribe', { key: MAIN })).rejects.toMatchObject({ message: 'unknown method: sessions.messages.subscribe' });
  });
});

describe('a turn sent from one client, in a second client on the same session', () => {
  it('shows live: the prompt (with its idempotency key), the tool rows while the tool runs, then the answer; in order, once each', async () => {
    // A slow clock: what reaches the second tab here comes from the run's own events
    await start({ HERMES_SIDECAR_EVENTS_POLL_MS: '60000' });
    const a = await h.client();
    const b = await h.client();
    await a.request('sessions.messages.subscribe', { key: MAIN });
    await b.request('sessions.messages.subscribe', { key: MAIN });
    h.fake.store.scripts.push([
      // The tool starts once tab 2 has the prompt: the order checked below does not hang on timing
      { gate: 'tool' },
      { tool: 'terminal', preview: 'sleep 6', args: { command: 'sleep 6' }, result: 'slept', ms: 400 },
      { gate: 'answer' },
      { delta: 'Done.' },
      { complete: 'Done.' },
    ]);
    await a.request('chat.send', { sessionKey: MAIN, message: 'Run sleep 6, then say done.', idempotencyKey: 'two-tabs' });

    // The prompt reaches the second tab before the tool has ended
    await b.waitFor(() => committed(b).some((p) => p.message.role === 'user'), 3_000, 'the prompt in tab 2');
    const toolResultAt = () => b.events.findIndex((e) => e.event === 'agent' && (e.payload as { stream?: string; data?: { phase?: string } }).stream === 'tool'
      && (e.payload as { data: { phase?: string } }).data.phase === 'result');
    const promptAt = b.events.findIndex((e) => e.event === 'session.message');
    expect(toolResultAt() === -1 || promptAt < toolResultAt()).toBe(true);
    const prompt = committed(b)[0];
    h.fake.store.openGate('tool');
    expect(prompt).toMatchObject({ sessionKey: MAIN, agentId: 'hermes', runId: 'two-tabs', message: { role: 'user', idempotencyKey: 'two-tabs:user', content: [{ type: 'text', text: 'Run sleep 6, then say done.' }] } });

    // The tool call and its result, while the run is still going
    await b.waitFor(() => committed(b).some((p) => p.message.role === 'toolResult'), 3_000, 'the tool rows in tab 2');
    expect(committed(b).map((p) => p.message.role)).toEqual(['user', 'assistant', 'toolResult']);
    expect(b.runKinds('two-tabs')).not.toContain('chat:final');

    h.fake.store.openGate('answer');
    await b.waitForRunEnd('two-tabs');
    await b.waitFor(() => committed(b).length === 4, 3_000, 'the answer in tab 2');
    expect(committed(b).map((p) => p.message.role)).toEqual(['user', 'assistant', 'toolResult', 'assistant']);
    expect(committed(b)[3].message.content).toEqual([{ type: 'text', text: 'Done.' }]);

    // Each row once, in order, and the same rows a reload shows; the sender gets them too
    await sleep(400);
    const seen = ids(b);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.map(idNumber)).toEqual([...seen.map(idNumber)].sort((x, y) => x - y));
    expect((await history(b, MAIN)).map((m) => m.__openclaw.id)).toEqual(seen);
    expect(ids(a)).toEqual(seen);
    // The run's end nudge is the core's (it names the run); this group sends no second one
    expect(changes(b).filter((c) => c.runId === undefined && c.phase === 'message')).toEqual([]);
  });
});

describe('a turn made by someone else in Hermes', () => {
  it('appears in a subscribed client within the poll interval, in order, without duplicates', async () => {
    await start({}, { seed: seedCli });
    const c = await h.client();
    expect(await c.request('sessions.messages.subscribe', { key: CLI_KEY })).toMatchObject({ subscribed: true });
    // What was there before the subscription is the history read's, not an event's
    await sleep(600);
    expect(committed(c)).toEqual([]);

    h.fake.store.scripts.push([
      { tool: 'terminal', preview: 'uname -sr', args: { command: 'uname -sr' }, result: 'Linux 6.8', ms: 100 },
      { complete: 'Linux 6.8' },
    ]);
    const run = h.fake.store.startRun(CLI_ID, 'Reply with the kernel version.');
    await run.done;
    await c.waitFor(() => committed(c).length === 4, 3_000, 'the CLI turn');
    expect(committed(c).map((p) => p.message.role)).toEqual(['user', 'assistant', 'toolResult', 'assistant']);
    for (const p of committed(c)) {
      expect(p.sessionKey).toBe(CLI_KEY);
      expect(p.runId).toBeUndefined();
      expect(p.message.idempotencyKey).toBeUndefined();
    }
    // A second turn, rows appended one at a time
    h.fake.store.appendRow(CLI_ID, { role: 'user', content: 'Reply with the single word: cli-two' });
    await sleep(300);
    h.fake.store.appendRow(CLI_ID, { role: 'assistant', content: 'cli-two', finish_reason: 'stop' });
    await c.waitFor(() => committed(c).length === 6, 3_000, 'the second turn');
    await sleep(800);
    const seen = ids(c);
    expect(seen).toHaveLength(6);
    expect(new Set(seen).size).toBe(6);
    const all = (await history(c, CLI_KEY)).map((m) => m.__openclaw.id);
    expect(all.slice(-6)).toEqual(seen);
    expect(all.slice(0, 2)).toEqual(CLI_PAGE.rows.map(() => expect.any(String)));
  });

  it('survives reconnects: a client that comes back and subscribes again gets the rows after, not the ones before', async () => {
    await start({}, { seed: seedCli });
    const first = await h.client();
    await first.request('sessions.messages.subscribe', { key: CLI_KEY });
    h.fake.store.appendRow(CLI_ID, { role: 'user', content: 'one' });
    await first.waitFor(() => committed(first).length === 1, 3_000, 'row one');
    first.close();
    await sleep(100);
    // Stored while the client was away: the history read after subscribing brings it
    const missed = h.fake.store.appendRow(CLI_ID, { role: 'assistant', content: 'two', finish_reason: 'stop' });
    const again = await h.client();
    await again.request('sessions.messages.subscribe', { key: CLI_KEY });
    expect((await history(again, CLI_KEY)).map((m) => m.__openclaw.id)).toContain(`h${missed.id}`);
    const later = h.fake.store.appendRow(CLI_ID, { role: 'user', content: 'three' });
    await again.waitFor(() => committed(again).length === 1, 3_000, 'row three');
    await sleep(600);
    expect(ids(again)).toEqual([`h${later.id}`]);
  });

  it('a compaction under the subscription is a "read again" notice, not the rewritten copies', async () => {
    await start({}, { seed: seedCli });
    const c = await h.client();
    await c.request('sessions.messages.subscribe', { key: CLI_KEY });
    h.fake.store.compactInPlace(CLI_ID);
    await c.waitFor(() => changes(c).some((p) => p.sessionKey === CLI_KEY && p.phase === 'message'), 3_000, 'the notice');
    await sleep(600);
    expect(committed(c)).toEqual([]);
    const next = h.fake.store.appendRow(CLI_ID, { role: 'user', content: 'after the compaction' });
    await c.waitFor(() => committed(c).length === 1, 3_000, 'the next row');
    expect(ids(c)).toEqual([`h${next.id}`]);
  });

  it('a session deleted in Hermes is reported to its subscribers and to the list', async () => {
    await start({}, { seed: seedCli });
    const c = await h.client();
    await c.request('sessions.messages.subscribe', { key: CLI_KEY });
    await listStarted();
    h.fake.store.deleteSession(CLI_ID);
    await c.waitFor(() => changes(c).some((p) => p.sessionKey === CLI_KEY && p.phase === 'message'), 3_000, 'the notice');
    await c.waitFor(() => changes(c).some((p) => p.sessionKey === CLI_KEY && p.reason === 'delete'), 6_000, 'the list change');
  });
});

describe('a session deleted in Hermes while a tab shows it (live checklist step 5)', () => {
  it('is told to the tab at once after another read found it gone, once, and then read no more', async () => {
    // Slow clocks: whatever the tab hears here comes from the 404 another read got, not from polling
    await start({ HERMES_SIDECAR_EVENTS_POLL_MS: '60000', HERMES_SIDECAR_EVENTS_LIST_POLL_MS: '60000' }, { seed: seedCli });
    const tab = await h.client();
    await tab.request('sessions.messages.subscribe', { key: CLI_KEY });
    const other = await h.client();
    h.fake.store.deleteSession(CLI_ID);
    // Another client's history read gets Hermes' 404 first, and the key loses its mapping
    expect(await history(other, CLI_KEY)).toEqual([]);
    const t0 = Date.now();
    await tab.waitFor(() => changes(tab).some((p) => p.sessionKey === CLI_KEY && p.phase === 'message'), 2_000, 'the notice');
    expect(Date.now() - t0).toBeLessThan(1_000);
    // The tab reads history once on the notice; after that nothing asks Hermes about the session
    expect(await history(tab, CLI_KEY)).toEqual([]);
    const reads = () => h.fake.requests.filter((r) => r.path.includes(CLI_ID)).length;
    const after = reads();
    await sleep(1_500);
    expect(reads()).toBe(after);
    expect(changes(tab).filter((p) => p.sessionKey === CLI_KEY && p.phase === 'message')).toHaveLength(1);
  });
});

describe('the session tree', () => {
  it('hears of created, renamed and deleted sessions, a cron run\'s among them; sessions.list shows the same', async () => {
    await start();
    const c = await h.client();
    await c.request('sessions.messages.subscribe', { key: MAIN });
    await listStarted();
    const keys = async () => ((await c.request('sessions.list', {})) as { sessions: Array<{ key: string; displayName: string }> }).sessions;

    h.fake.store.createSession({ id: 'made_in_hermes', title: 'Made in Hermes' });
    await c.waitFor(() => changes(c).some((p) => p.reason === 'create' && p.sessionKey === 'agent:hermes:direct:made_in_hermes'), 4_000, 'create');
    expect((await keys()).map((s) => s.key)).toContain('agent:hermes:direct:made_in_hermes');

    h.fake.store.sessions.get('made_in_hermes')!.title = 'Renamed in Hermes';
    await c.waitFor(() => changes(c).some((p) => p.reason === 'patch' && p.sessionKey === 'agent:hermes:direct:made_in_hermes'), 4_000, 'rename');
    expect((await keys()).find((s) => s.key === 'agent:hermes:direct:made_in_hermes')?.displayName).toBe('Renamed in Hermes');

    const cron = h.fake.store.createSession({ id: CRON.id, title: CRON.title, source: 'cron' });
    h.fake.store.appendRow(cron.id, { role: 'user', content: 'scheduled prompt' });
    await c.waitFor(() => changes(c).some((p) => p.reason === 'create' && String(p.sessionKey).endsWith(CRON.id)), 4_000, 'the cron session');

    h.fake.store.deleteSession('made_in_hermes');
    await c.waitFor(() => changes(c).some((p) => p.reason === 'delete' && p.sessionKey === 'agent:hermes:direct:made_in_hermes'), 4_000, 'delete');
    expect((await keys()).map((s) => s.key)).not.toContain('agent:hermes:direct:made_in_hermes');
    for (const p of changes(c).filter((x) => x.reason)) expect(Object.keys(p).sort()).toEqual(['agentId', 'reason', 'sessionKey', 'ts']);
  });
});

describe('a deletion the session events found', () => {
  it('is recorded for the key, so the history read the notice brings asks Hermes nothing', async () => {
    // A slow list, so the head read's 404 finds the deletion, not the list
    await start({ HERMES_SIDECAR_EVENTS_LIST_POLL_MS: '600000' }, { seed: seedCli });
    const tab = await h.client();
    await tab.request('sessions.messages.subscribe', { key: CLI_KEY });
    h.fake.store.deleteSession(CLI_ID);
    await tab.waitFor(() => changes(tab).some((p) => p.sessionKey === CLI_KEY && p.phase === 'message'), 4_000, 'the notice');
    // The deletion is recorded for the key before the history read the notice brings
    for (let waited = 0; waited < 2_000 && h.sidecar.ctx.state.session(CLI_KEY)?.goneSessionId !== CLI_ID; waited += 20) await sleep(20);
    expect(h.sidecar.ctx.state.session(CLI_KEY)).toMatchObject({ sessionId: null, goneSessionId: CLI_ID });
    const reads = () => h.fake.requests.filter((r) => r.path.includes(CLI_ID)).length;
    const after = reads();
    expect(await history(tab, CLI_KEY)).toEqual([]);
    expect(reads()).toBe(after);
  });
});

describe('sessions the sidecar keeps out of the list', () => {
  it('a session a group excludes (its own throwaway session) is never told as created, nor given a key', async () => {
    await start();
    const c = await h.client();
    await c.request('sessions.messages.subscribe', { key: MAIN });
    const off = h.sidecar.ctx.directory.excludeSessions((id) => id === 'throwaway_run');
    try {
      await listStarted();
      h.fake.store.createSession({ id: 'throwaway_run', title: 'A one-shot run' });
      h.fake.store.createSession({ id: 'listed_one', title: 'Listed' });
      await c.waitFor(() => changes(c).some((p) => p.reason === 'create' && p.sessionKey === 'agent:hermes:direct:listed_one'), 4_000, 'the listed one');
      await sleep(1_200);
      expect(changes(c).filter((p) => String(p.sessionKey).includes('throwaway_run'))).toEqual([]);
      expect(h.sidecar.ctx.state.sessionByHermesId('throwaway_run')).toBeNull();
    } finally {
      off();
    }
  });
});

describe('cost', () => {
  it('asks Hermes nothing while no connection is subscribed, a connection that never subscribes included', async () => {
    await start({}, { seed: seedCli });
    // Nerve's server keeps a connection of its own open and never subscribes
    const server = await h.client({ scopes: ['operator.read', 'operator.write', 'operator.admin'] });
    const quiet = h.fake.requests.length;
    await sleep(1_500);
    expect(h.fake.requests.length).toBe(quiet);
    const c = await h.client();
    await c.request('sessions.messages.subscribe', { key: CLI_KEY });
    // Polling starts once the subscribe is answered: a head or list read comes after it
    const answered = h.fake.requests.length;
    const polled = () => h.fake.requests.slice(answered).some((r) => r.method === 'GET'
      && (r.path === '/api/sessions' || r.path === `/api/sessions/${CLI_ID}/messages`));
    for (let waited = 0; waited < 3_000 && !polled(); waited += 50) await sleep(50);
    expect(polled()).toBe(true);
    c.close();
    await sleep(200);
    const service = sessionEventsOf(h.sidecar.ctx)!;
    expect(service.watched()).toEqual([]);
    expect(service.listPolling).toBe(false);
    expect(h.sidecar.ctx.hub.readyCount).toBe(1);
    const before = h.fake.requests.length;
    await sleep(2_500);
    expect(h.fake.requests.length).toBe(before);
    void server;
  });
});

describe('frames', () => {
  it('are valid protocol frames, and session.message carries what chat.history shows for the row', async () => {
    const dir = await import('node:os').then((os) => os.tmpdir());
    const log = path.join(dir, `events-frames-${process.pid}-${Date.now()}.jsonl`);
    try {
      // Inside the try: the sidecar makes the log before it listens, so a failed start leaves one too
      await start({ HERMES_SIDECAR_FRAME_LOG: log }, { seed: seedCli });
      const c = await h.client();
      await c.request('sessions.messages.subscribe', { key: CLI_KEY });
      h.fake.store.appendRow(CLI_ID, { role: 'user', content: 'frame check' });
      await c.waitFor(() => committed(c).length === 1, 3_000, 'a row');
      const fromHistory = (await history(c, CLI_KEY)).find((m) => m.__openclaw.id === committed(c)[0].messageId);
      expect(committed(c)[0].message).toEqual(fromHistory);
      await h.sidecar.close();
      const report = validateFrames(readFrameLog(log));
      expect(report.failures).toEqual([]);
      const out = report.tally['frame:out'];
      expect(out.ok).toBeGreaterThan(3);
      const frames = readFrameLog(log).map((f) => f.frame as unknown as Frame);
      expect(frames.some((f) => f.type === 'event' && f.event === 'session.message')).toBe(true);
    } finally {
      await import('node:fs/promises').then((fs) => fs.rm(log, { force: true }));
    }
  });
});
