/**
 * HS-09: the README's table "What each awkward case does" is true. One test per row, named by the
 * row's first cell, checking every claim its second cell makes; and a guard that fails when the
 * table gains, loses or renames a row, so the table and these tests move together.
 *
 * Several rows are tested in more depth by the chat core's own tests (test/gateway/); here each
 * row is checked as the README words it, end to end, in one place.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_TIMING } from '../../src/core/runManager.js';
import { RpcError, sleep, startHarness, TestStateWriter, type GatewayClient, type Harness, type HarnessOptions } from '../helpers/harness.js';

const MAIN = 'agent:hermes:main';
const README = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../README.md');

let h: Harness | null = null;

afterEach(async () => {
  await h?.close();
  h = null;
});

async function setup(options: HarnessOptions = {}): Promise<GatewayClient> {
  h = await startHarness(options);
  const c = await h.client();
  // The main conversation exists in Hermes before the case starts
  await c.request('chat.send', { sessionKey: MAIN, message: 'warm', idempotencyKey: 'warm' });
  await c.waitForRunEnd('warm');
  return c;
}

const runPosts = () => h!.fake.requests.filter((r) => r.method === 'POST' && r.path === '/v1/runs');
const stateOf = (state: string) => (f: { event?: string; payload?: unknown }) => f.event === 'chat' && (f.payload as { state?: string }).state === state;
const textOf = (f: { payload?: unknown }) => ((f.payload as { message?: { content?: Array<{ text?: string }> } }).message?.content ?? []).map((b) => b.text ?? '').join('');

/** The rows of the README table, by their first cell (backticks kept). */
function tableRows(): string[] {
  const text = readFileSync(README, 'utf8');
  const start = text.indexOf('What each awkward case does:');
  const lines = text.slice(start).split('\n').slice(1);
  const rows: string[] = [];
  for (const line of lines.slice(lines.findIndex((l) => l.startsWith('|')))) {
    if (!line.startsWith('|')) break;
    const cell = line.split('|')[1].trim();
    if (cell !== 'Case' && !/^-+$/.test(cell)) rows.push(cell);
  }
  return rows;
}

const CASES: Record<string, () => Promise<void>> = {
  'A send while a run is going in the same session': async () => {
    expect(DEFAULT_TIMING.maxQueuedPerSession).toBe(8);
    const writes = new TestStateWriter();
    const c = await setup({ sidecar: { stateWriter: writes.write } });
    h!.fake.store.scripts.push([{ gate: 'busy' }, { complete: 'first' }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'first', idempotencyKey: 'b0' });
    for (let i = 1; i <= 8; i++) {
      const written = writes.written.length;
      expect(await c.request('chat.send', { sessionKey: MAIN, message: `queued ${i}`, idempotencyKey: `b${i}` })).toEqual({ runId: `b${i}`, status: 'started' });
      // On disk before the answer
      expect(writes.written.slice(written).some((data) => data.includes(`"b${i}"`))).toBe(true);
    }
    expect(runPosts().filter((r) => r.headers['idempotency-key']?.startsWith('b'))).toHaveLength(1);
    await expect(c.request('chat.send', { sessionKey: MAIN, message: 'a ninth', idempotencyKey: 'b9' })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(h!.sidecar.ctx.state.send('b9')).toBeNull();
    // One that cannot be written
    await c.request('chat.abort', { sessionKey: MAIN, runId: 'b8' });
    writes.failNext({ match: (data) => data.includes('"b10"') });
    await expect(c.request('chat.send', { sessionKey: MAIN, message: 'unwritable', idempotencyKey: 'b10' })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(h!.sidecar.ctx.state.send('b10')).toBeNull();
    // It starts when the run before it ends
    h!.fake.store.openGate('busy');
    await c.waitForRunEnd('b1');
    const order = c.events.map((e) => `${(e.payload as { runId?: string }).runId}:${e.event}:${(e.payload as { state?: string }).state ?? (e.payload as { data?: { phase?: string } }).data?.phase}`);
    expect(order.indexOf('b1:agent:start')).toBeGreaterThan(order.indexOf('b0:chat:final'));
    await c.request('chat.abort', { sessionKey: MAIN });
  },

  'Several sends at once to an idle session': async () => {
    const c = await setup();
    const keys = ['s1', 's2', 's3', 's4'];
    const acks = await Promise.all(keys.map((key) => c.request('chat.send', { sessionKey: MAIN, message: key, idempotencyKey: key })));
    expect(acks).toEqual(keys.map((runId) => ({ runId, status: 'started' })));
    await c.waitForRunEnd('s4', 8_000);
    expect(runPosts().map((r) => r.headers['idempotency-key']).filter((k) => keys.includes(k!))).toEqual(keys);
    const starts = c.events.filter((e) => e.event === 'agent' && (e.payload as { data?: { phase?: string } }).data?.phase === 'start').map((e) => (e.payload as { runId: string }).runId);
    expect(starts.filter((k) => keys.includes(k))).toEqual(keys);
  },

  'A duplicate idempotency key': async () => {
    const c = await setup();
    h!.fake.store.scripts.push([{ gate: 'dup' }, { complete: 'once' }]);
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'dup', idempotencyKey: 'd1' })).toEqual({ runId: 'd1', status: 'started' });
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'dup', idempotencyKey: 'd1' })).toEqual({ runId: 'd1', status: 'in_flight' });
    // Queued behind it, a duplicate is in flight too
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'next', idempotencyKey: 'd2' })).toEqual({ runId: 'd2', status: 'started' });
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'next', idempotencyKey: 'd2' })).toEqual({ runId: 'd2', status: 'in_flight' });
    await expect(c.request('chat.send', { sessionKey: 'agent:hermes:direct:other', message: 'dup', idempotencyKey: 'd1' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    h!.fake.store.openGate('dup');
    await c.waitForRunEnd('d2');
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'dup', idempotencyKey: 'd1' })).toEqual({ runId: 'd1', status: 'ok' });
    expect(runPosts().filter((r) => r.headers['idempotency-key'] === 'd1')).toHaveLength(1);
  },

  '`chat.abort`': async () => {
    const c = await setup();
    h!.fake.store.scripts.push([{ hang: true }], [{ hang: true }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'long', idempotencyKey: 'x0' });
    for (const key of ['x1', 'x2', 'x3']) await c.request('chat.send', { sessionKey: MAIN, message: key, idempotencyKey: key });
    await c.waitFor(() => c.runKinds('x0').includes('chat:status'));
    // With runId: that queued send only
    expect(await c.request('chat.abort', { sessionKey: MAIN, runId: 'x2' })).toEqual({ ok: true, aborted: true, runIds: ['x2'] });
    expect(c.streamKinds('x2')).toContain('chat:aborted');
    expect(c.streamKinds('x2')).not.toContain('agent:lifecycle:start');
    expect(c.runKinds('x0')).not.toContain('chat:aborted');
    // Without: the run going and everything queued, each ending aborted
    const all = await c.request('chat.abort', { sessionKey: MAIN }) as { ok: boolean; aborted: boolean; runIds: string[] };
    expect(all).toMatchObject({ ok: true, aborted: true });
    expect([...all.runIds].sort()).toEqual(['x0', 'x1', 'x3']);
    for (const key of ['x0', 'x1', 'x3']) await c.waitFor(() => c.runKinds(key).includes('chat:aborted'), 5_000, key);
    expect(runPosts().filter((r) => ['x1', 'x2', 'x3'].includes(r.headers['idempotency-key']!))).toHaveLength(0);
    expect(await c.request('chat.abort', { sessionKey: MAIN })).toEqual({ ok: true, aborted: false, runIds: [] });
  },

  'A tab that disconnects mid-run and reconnects': async () => {
    const c = await setup();
    h!.fake.store.scripts.push([{ tool: 'terminal', preview: 'sleep', args: { command: 'sleep' }, result: 'ok' }, { delta: 'so far ' }, { gate: 'tab' }, { delta: 'and the rest' }, { complete: 'so far and the rest' }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'tab', idempotencyKey: 't1' });
    await c.waitFor(() => c.runKinds('t1').includes('chat:delta'));
    c.close();
    const back = await h!.client();
    const read = await back.request('chat.history', { sessionKey: MAIN, limit: 20 }) as { sessionInfo: { hasActiveRun: boolean }; inFlightRun?: { runId: string; text?: string; toolCalls?: unknown[] } };
    expect(read.sessionInfo.hasActiveRun).toBe(true);
    expect(read.inFlightRun).toMatchObject({ runId: 't1' });
    expect(JSON.stringify(read.inFlightRun)).toContain('so far');
    expect(JSON.stringify(read.inFlightRun)).toContain('terminal');
    h!.fake.store.openGate('tab');
    await back.waitForRunEnd('t1');
    expect(back.streamKinds('t1')).toEqual(expect.arrayContaining(['chat:delta', 'agent:lifecycle:end', 'chat:final']));
  },

  'Two tabs on one session': async () => {
    const a = await setup();
    const b = await h!.client();
    h!.fake.store.scripts.push([{ delta: 'one ' }, { delta: 'two' }, { gate: 'tabs' }, { complete: 'one two' }], [{ hang: true }]);
    await a.request('chat.send', { sessionKey: MAIN, message: 'tabs', idempotencyKey: 'w1' });
    h!.fake.store.openGate('tabs');
    await a.waitForRunEnd('w1');
    await b.waitForRunEnd('w1');
    expect(b.streamKinds('w1')).toEqual(a.streamKinds('w1'));
    for (const c of [a, b]) {
      const seqs = c.events.map((e) => e.seq!);
      expect(seqs).toEqual(seqs.map((_, i) => seqs[0] + i));
    }
    // Either can stop it
    await a.request('chat.send', { sessionKey: MAIN, message: 'stop me', idempotencyKey: 'w2' });
    await b.waitFor(() => b.runKinds('w2').includes('chat:status'));
    expect(await b.request('chat.abort', { sessionKey: MAIN })).toMatchObject({ aborted: true, runIds: ['w2'] });
    await a.waitFor(() => a.runKinds('w2').includes('chat:aborted'));
  },

  'The Hermes event stream drops': async () => {
    const c = await setup();
    h!.fake.store.scripts.push([{ delta: 'a' }, { dropStream: true }, { delay: 150 }, { delta: 'b' }, { dropStream: true }, { delay: 150 }, { delta: 'c' }, { complete: 'abc' }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'drops', idempotencyKey: 'e1' });
    await c.waitForRunEnd('e1');
    const deltas = c.streamEvents('e1').filter(stateOf('delta')).map((f) => (f.payload as { deltaText?: string }).deltaText);
    expect(deltas).toEqual(['a', 'b', 'c']);
    const reopened = h!.fake.requests.filter((r) => r.path.endsWith('/events') && r.headers['last-event-id'] !== undefined);
    expect(reopened.length).toBeGreaterThanOrEqual(2);
    // A stream Hermes no longer has: the status is polled until the run ends
    h!.fake.store.scripts.push([{ delta: 'x' }, { forgetStream: true }, { delay: 60 }, { complete: 'polled' }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'forgotten', idempotencyKey: 'e2' });
    await c.waitForRunEnd('e2');
    expect(c.streamEvents('e2').filter(stateOf('final')).map(textOf)).toEqual(['polled']);
  },

  'Hermes unreachable mid-run': async () => {
    expect(DEFAULT_TIMING.statusGiveUpMs).toBe(2 * 60_000);
    const c = await setup();
    h!.fake.store.scripts.push([{ delta: 'x' }, { hang: true }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'gone', idempotencyKey: 'u1' });
    await c.waitFor(() => c.runKinds('u1').includes('chat:delta'));
    await h!.fake.down();
    await c.waitForRunEnd('u1', 8_000);
    const end = c.streamEvents('u1').find(stateOf('error'))!;
    expect((end.payload as { errorMessage?: string }).errorMessage).toContain('Lost contact with Hermes; the run may still be going.');
    await h!.fake.up();
  },

  'A send that fails before its POST (Hermes unreachable, the state cannot be written)': async () => {
    const writes = new TestStateWriter();
    const c = await setup({ sidecar: { stateWriter: writes.write } });
    await h!.fake.down();
    await expect(c.request('chat.send', { sessionKey: MAIN, message: 'later', idempotencyKey: 'f1' })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(h!.sidecar.ctx.state.send('f1')).toBeNull();
    await h!.fake.up();
    // Every write that would hold it fails (the reservation's own write, and the one before the POST).
    // It fails; the code it fails with is a defect of its own (below)
    writes.failNext({ times: 10, match: (data) => data.includes('"f2"') });
    await expect(c.request('chat.send', { sessionKey: MAIN, message: 'unwritable', idempotencyKey: 'f2' })).rejects.toBeInstanceOf(RpcError);
    expect(h!.sidecar.ctx.state.send('f2')).toBeNull();
    expect(runPosts().filter((r) => r.headers['idempotency-key'] === 'f2')).toHaveLength(0);
    writes.clear();
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'later', idempotencyKey: 'f1' })).toEqual({ runId: 'f1', status: 'started' });
    await c.waitForRunEnd('f1');
    // Queued, then failing before its POST: an error frame
    h!.fake.store.scripts.push([{ gate: 'q' }, { complete: 'first' }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'first', idempotencyKey: 'f3' });
    await c.request('chat.send', { sessionKey: MAIN, message: 'queued', idempotencyKey: 'f4' });
    h!.fake.failNext('GET', '/api/sessions/:id/messages', 503, { times: 20 });
    h!.fake.failNext('POST', '/v1/runs', 503, { times: 5 });
    h!.fake.store.openGate('q');
    await c.waitForRunEnd('f4', 8_000);
    expect(c.streamKinds('f4')).toContain('chat:error');
  },

  'Hermes refuses a send (4xx/5xx)': async () => {
    const c = await setup();
    for (const [status, code] of [[400, 'INVALID_REQUEST'], [409, 'INVALID_REQUEST'], [500, 'UNAVAILABLE'], [503, 'UNAVAILABLE']] as const) {
      h!.fake.failNext('POST', '/v1/runs', status);
      const err = await c.request('chat.send', { sessionKey: MAIN, message: 'refused', idempotencyKey: `r${status}` }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RpcError);
      expect(err, String(status)).toMatchObject({ code });
      expect((err as RpcError).message).toContain(String(status));
      expect(h!.sidecar.ctx.state.send(`r${status}`)).toBeNull();
    }
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'refused', idempotencyKey: 'r500' })).toEqual({ runId: 'r500', status: 'started' });
    await c.waitForRunEnd('r500');
  },

  'A send whose POST got no answer (network, timeout)': async () => {
    const c = await setup({ env: { HERMES_SIDECAR_HERMES_TIMEOUT_MS: '300' } });
    h!.fake.delayNext('POST', '/v1/runs', 600, { mode: 'after' });
    await expect(c.request('chat.send', { sessionKey: MAIN, message: 'lost answer', idempotencyKey: 'n1' })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(h!.sidecar.ctx.state.send('n1')).toMatchObject({ status: 'lost', pendingText: 'lost answer' });
    await sleep(700);
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'lost answer', idempotencyKey: 'n1' })).toEqual({ runId: 'n1', status: 'started' });
    await c.waitForRunEnd('n1');
    expect([...h!.fake.store.runs.values()].filter((r) => r.input === 'lost answer')).toHaveLength(1);
  },

  'A sidecar restart mid-run': async () => {
    const c = await setup();
    h!.fake.store.scripts.push([{ delta: 'before ' }, { tool: 'terminal', preview: 'ls', args: { command: 'ls' }, result: 'x' }, { gate: 'restart' }, { delta: 'after' }, { complete: 'before after' }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'restart', idempotencyKey: 'm1' });
    await c.request('chat.send', { sessionKey: MAIN, message: 'queued over the restart', idempotencyKey: 'm2' });
    await c.waitFor(() => c.runKinds('m1').includes('agent:tool:result'));
    const lastSeq = Math.max(...c.streamEvents('m1').map((f) => (f.payload as { seq: number }).seq));
    await h!.restart();
    const back = await h!.client();
    const read = await back.request('chat.history', { sessionKey: MAIN, limit: 20 }) as { inFlightRun?: unknown };
    expect(JSON.stringify(read.inFlightRun)).toContain('before');
    h!.fake.store.openGate('restart');
    await back.waitForRunEnd('m1');
    // Nothing streamed before the restart came again; the next frame went on above it
    const seqs = back.streamEvents('m1').map((f) => (f.payload as { seq: number }).seq);
    expect(Math.min(...seqs)).toBeGreaterThan(lastSeq);
    expect(back.streamKinds('m1')).not.toContain('agent:lifecycle:start');
    await back.waitForRunEnd('m2');
    expect(runPosts().filter((r) => r.headers['idempotency-key'] === 'm1')).toHaveLength(1);
  },

  'Hermes no longer holds every event since the stream\'s cursor (`replay.truncated`)': async () => {
    const c = await setup();
    h!.fake.store.backlogLimit = 2;
    h!.fake.store.scripts.push([{ delta: 'early ' }, { dropStream: true }, { delta: 'x' }, { delta: 'y' }, { delta: 'z' }, { delta: 'late' }, { complete: 'stored reply' }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'truncated', idempotencyKey: 'v1' });
    await c.waitForRunEnd('v1');
    const after = c.streamEvents('v1').filter(stateOf('delta')).slice(1);
    expect(after.some((f) => (f.payload as { replace?: boolean }).replace === true)).toBe(true);
    expect(c.streamEvents('v1').filter(stateOf('final')).map(textOf)).toEqual(['stored reply']);
  },

  'Attachments on `chat.send`': async () => {
    const c = await setup();
    await expect(c.request('chat.send', { sessionKey: MAIN, message: 'see this', idempotencyKey: 'att', attachments: [{ mimeType: 'image/png', content: 'AAAA' }] }))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect((c.hello as { policy?: Record<string, unknown> }).policy?.attachments).toBeUndefined();
  },
};

describe('the error a send gets when the state cannot be written', () => {
  it('is UNAVAILABLE, retryable, for a send queued behind a run', async () => {
    const writes = new TestStateWriter();
    const c = await setup({ sidecar: { stateWriter: writes.write } });
    h!.fake.store.scripts.push([{ hang: true }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'busy', idempotencyKey: 'g0' });
    writes.failNext({ times: 10, match: (data) => data.includes('"g1"') });
    await expect(c.request('chat.send', { sessionKey: MAIN, message: 'queued', idempotencyKey: 'g1' })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    writes.clear();
    await c.request('chat.abort', { sessionKey: MAIN });
  });

  // DEFECT (foundation, src/core/runManager.ts `post`): when the state write before the POST of
  // a send to an idle session fails, the write's own error is thrown as it is, so the endpoint
  // answers `INTERNAL: internal error` (and logs "method failed"), where a queued send that
  // cannot be written gets `UNAVAILABLE` "the message could not be saved; try again", retryable.
  // Nerve shows the first as a hard failure. Expected to fail until `post` maps a failed write to
  // the same retryable error.
  it.fails('is UNAVAILABLE, retryable, for a send to an idle session too [defect: INTERNAL]', async () => {
    const writes = new TestStateWriter();
    const c = await setup({ sidecar: { stateWriter: writes.write } });
    writes.failNext({ times: 10, match: (data) => data.includes('"g2"') });
    await expect(c.request('chat.send', { sessionKey: MAIN, message: 'idle', idempotencyKey: 'g2' })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });
});

describe('the README\'s "What each awkward case does"', () => {
  it('has a test for every row, and a row for every test', () => {
    expect(tableRows()).toEqual(Object.keys(CASES));
  });

  for (const [row, test] of Object.entries(CASES)) {
    it(row, test, 20_000);
  }
});
