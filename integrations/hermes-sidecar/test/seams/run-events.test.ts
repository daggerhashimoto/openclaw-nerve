/**
 * `ctx.runs.onEvent`: every run a listener can see ends with exactly one end-of-run event, whatever
 * ended it. Hermes' own when it came on the stream; otherwise one the sidecar makes from the outcome
 * it learned (the run's status after the stream was swept, a run Hermes forgot, a restart), marked
 * `synthesized`. One the previous process already delivered comes again marked `replayed`.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { defineGroup } from '../../src/methods/context.js';
import { METHOD_GROUPS } from '../../src/methods/index.js';
import { sleep, startHarness, TestStateWriter, waitUntil, type GatewayClient, type Harness, type HarnessOptions } from '../helpers/harness.js';

const MAIN = 'agent:hermes:main';
const ENDS = new Set(['run.completed', 'run.failed', 'run.cancelled', 'run.interrupted']);

interface Seen {
  process: number;
  runId: string;
  hermesRunId: string;
  createdAt: number | undefined;
  event: string;
  replayed: boolean;
  synthesized: boolean;
  resendable: boolean;
  error?: unknown;
  output?: unknown;
}

let h: Harness;
afterEach(async () => {
  await h?.close();
});

/** A sidecar with a test group that records what its run listener is told, in each process it runs in. */
async function setup(options: { throwFirst?: boolean; env?: Record<string, string>; sidecar?: HarnessOptions['sidecar'] } = {}): Promise<{ c: GatewayClient; seen: Seen[] }> {
  const seen: Seen[] = [];
  let processes = 0;
  const recorder = defineGroup({
    name: 'seam-test-runs',
    handlers: {},
    attach: (ctx) => {
      processes += 1;
      const process = processes;
      const offs = [
        ...(options.throwFirst ? [ctx.runs.onEvent(() => { throw new Error('a listener that throws'); })] : []),
        ctx.runs.onEvent((run, event, info) => {
          seen.push({
            process, runId: run.runId, hermesRunId: run.hermesRunId, createdAt: run.createdAt, event: event.event, replayed: info.replayed, synthesized: info.synthesized === true, resendable: info.resendable === true,
            ...(event.error !== undefined ? { error: event.error } : {}),
            ...(event.output !== undefined ? { output: event.output } : {}),
          });
        }),
      ];
      return () => { for (const off of offs) off(); };
    },
  });
  h = await startHarness({ ...(options.env ? { env: options.env } : {}), sidecar: { ...options.sidecar, groups: [...METHOD_GROUPS, recorder] } });
  return { c: await h.client(), seen };
}

const runPosts = () => h.fake.requests.filter((r) => r.method === 'POST' && r.path === '/v1/runs');
const endsOf = (seen: Seen[], runId: string) => seen.filter((s) => s.runId === runId && ENDS.has(s.event));

async function settled(c: GatewayClient, runId: string): Promise<void> {
  await c.waitForRunEnd(runId);
  await sleep(30);
}

describe('the end of a run, for run listeners', () => {
  it('is Hermes\' own terminal event when it came on the stream, once, not synthesized', async () => {
    const { c, seen } = await setup();
    h.fake.store.scripts.push([{ delta: 'hi' }, { complete: 'hi' }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'say hi', idempotencyKey: 'own-end' });
    await settled(c, 'own-end');
    expect(endsOf(seen, 'own-end')).toEqual([expect.objectContaining({ event: 'run.completed', replayed: false, synthesized: false })]);
  });

  it('is made from the run\'s status when Hermes swept its stream', async () => {
    const { c, seen } = await setup();
    h.fake.store.scripts.push([{ delta: 'x' }, { forgetStream: true }, { delay: 60 }, { complete: 'from status' }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'sweep it', idempotencyKey: 'swept-end' });
    await settled(c, 'swept-end');
    expect(endsOf(seen, 'swept-end')).toEqual([expect.objectContaining({ event: 'run.completed', output: 'from status', replayed: false, synthesized: true })]);
  });

  it('is run.failed with the error when the status says the run failed', async () => {
    const { c, seen } = await setup();
    h.fake.store.scripts.push([{ delta: 'x' }, { forgetStream: true }, { delay: 60 }, { fail: 'model said no' }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'fail it', idempotencyKey: 'failed-end' });
    await settled(c, 'failed-end');
    expect(endsOf(seen, 'failed-end')).toEqual([expect.objectContaining({ event: 'run.failed', error: 'model said no', synthesized: true })]);
  });

  it('is run.cancelled when a run whose stream was swept is stopped', async () => {
    const { c, seen } = await setup();
    h.fake.store.scripts.push([{ delta: 'x' }, { forgetStream: true }, { hang: true }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'stop it', idempotencyKey: 'stopped-end' });
    // The sidecar is polling the run's status now
    await waitUntil(() => h.fake.requests.some((r) => r.method === 'GET' && /^\/v1\/runs\/[^/]+$/.test(r.path)), 5_000, 'a status poll');
    await c.request('chat.abort', { sessionKey: MAIN });
    await settled(c, 'stopped-end');
    expect(endsOf(seen, 'stopped-end')).toEqual([expect.objectContaining({ event: 'run.cancelled', synthesized: true })]);
  });

  it('is run.failed for a run Hermes no longer knows', async () => {
    const { c, seen } = await setup();
    h.fake.store.scripts.push([{ delta: 'x' }, { gate: 'never' }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'forget it', idempotencyKey: 'lost-end' });
    await c.waitFor(() => c.runKinds('lost-end').includes('chat:delta'));
    const run = [...h.fake.store.runs.values()].find((r) => r.input === 'forget it')!;
    h.fake.store.runs.delete(run.id);
    h.fake.dropConnections();
    await settled(c, 'lost-end');
    expect(endsOf(seen, 'lost-end')).toEqual([expect.objectContaining({ event: 'run.failed', error: expect.stringMatching(/no longer knows this run/), synthesized: true })]);
  });

  it('comes once, in the process that saw the run end, when the sidecar restarted during the run', async () => {
    const { c, seen } = await setup();
    h.fake.store.scripts.push([{ delta: 'before ' }, { gate: 'restart-1' }, { delta: 'after' }, { complete: 'before after' }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'one', idempotencyKey: 'restart-own' });
    await c.waitFor(() => c.runKinds('restart-own').includes('chat:delta'));
    await h.restart();
    const again = await h.client();
    // What the first process saw comes again, replayed, in the second
    const replayedDeltas = seen.filter((s) => s.runId === 'restart-own' && s.process === 2 && s.event === 'message.delta');
    expect(replayedDeltas.map((s) => s.replayed)).toEqual([true]);
    h.fake.store.openGate('restart-1');
    await settled(again, 'restart-own');
    expect(endsOf(seen, 'restart-own')).toEqual([expect.objectContaining({ process: 2, event: 'run.completed', replayed: false, synthesized: false })]);
  });

  it('is made once after a restart when the run ends while its stream is gone', async () => {
    const { c, seen } = await setup();
    h.fake.store.scripts.push([{ delta: 'x' }, { gate: 'restart-3' }, { forgetStream: true }, { delay: 60 }, { complete: 'from status' }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'three', idempotencyKey: 'restart-poll' });
    await c.waitFor(() => c.runKinds('restart-poll').includes('chat:delta'));
    await h.restart();
    const again = await h.client();
    h.fake.store.openGate('restart-3');
    await settled(again, 'restart-poll');
    expect(endsOf(seen, 'restart-poll')).toEqual([expect.objectContaining({ process: 2, event: 'run.completed', replayed: false, synthesized: true })]);
  });

  it('comes again marked replayed when the process before had delivered it', async () => {
    const { c, seen } = await setup();
    h.fake.store.scripts.push([{ delta: 'x' }, { gate: 'restart-4' }, { complete: 'done' }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'four', idempotencyKey: 'restart-told' });
    await c.waitFor(() => c.runKinds('restart-told').includes('chat:delta'));
    // As if the first process had told its listeners the run ended, and stopped before settling it
    const { state } = h.sidecar.ctx;
    state.putRun({ ...state.run('restart-told')!, endNotified: true });
    await h.restart();
    const again = await h.client();
    h.fake.store.openGate('restart-4');
    await settled(again, 'restart-told');
    expect(endsOf(seen, 'restart-told')).toEqual([expect.objectContaining({ process: 2, event: 'run.completed', replayed: true, synthesized: false })]);
  });

  it('is run.failed, with no Hermes run id, for an acknowledged queued send that failed before Hermes took it', async () => {
    const writes = new TestStateWriter();
    const { c, seen } = await setup({ sidecar: { stateWriter: writes.write } });
    h.fake.store.scripts.push([{ hang: true }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'long', idempotencyKey: 'q-first' });
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'next', idempotencyKey: 'q-failed' })).toEqual({ runId: 'q-failed', status: 'started' });
    writes.failNext({ times: 5, match: (data) => /"q-failed":\{[^}]*"status":"posting"/.test(data) });
    await c.request('chat.abort', { sessionKey: MAIN, runId: 'q-first' });
    await settled(c, 'q-failed');
    expect(endsOf(seen, 'q-failed')).toEqual([expect.objectContaining({ hermesRunId: '', event: 'run.failed', error: 'the message could not be saved; try again', replayed: false, synthesized: true, resendable: false })]);
  });

  it('is run.failed, resendable, for an acknowledged queued send whose POST got no answer, and a resend is a run of its own', async () => {
    const { c, seen } = await setup({ env: { HERMES_SIDECAR_HERMES_TIMEOUT_MS: '300' }, sidecar: { stateLimits: { maxSends: 1 } } });
    h.fake.store.scripts.push([{ hang: true }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'long', idempotencyKey: 'u-first' });
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'next', idempotencyKey: 'u-lost' })).toEqual({ runId: 'u-lost', status: 'started' });
    // Its POST, when its turn comes, reaches Hermes only after the sidecar stopped waiting
    h.fake.delayNext('POST', '/v1/runs', 900);
    h.fake.store.scripts.push([{ complete: 'answered late' }]);
    await c.request('chat.abort', { sessionKey: MAIN, runId: 'u-first' });
    await waitUntil(() => endsOf(seen, 'u-lost').length > 0, 5_000, 'the lost send to end');
    expect(h.sidecar.ctx.state.send('u-lost')).toMatchObject({ status: 'lost' });
    const [lost] = endsOf(seen, 'u-lost');
    expect(lost).toMatchObject({ hermesRunId: '', event: 'run.failed', replayed: false, synthesized: true, resendable: true });
    // Hermes took it after all; a resend under the same key posts it again and Hermes replays it
    await waitUntil(() => [...h.fake.store.runs.values()].some((r) => r.status === 'completed'), 5_000, 'Hermes to run it');
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'next', idempotencyKey: 'u-lost' })).toEqual({ runId: 'u-lost', status: 'started' });
    await waitUntil(() => endsOf(seen, 'u-lost').length > 1, 5_000, 'the resend to end');
    await sleep(30);
    const ends = endsOf(seen, 'u-lost');
    expect(ends).toHaveLength(2);
    expect(ends[1]).toMatchObject({ event: 'run.completed', synthesized: false, resendable: false });
    expect(ends[1]!.hermesRunId).not.toBe('');
    expect(ends[1]!.createdAt!).toBeGreaterThan(lost!.createdAt!);
  });

  it('is run.failed for such a send even when the send map prunes it at once', async () => {
    const writes = new TestStateWriter();
    const { c, seen } = await setup({ sidecar: { stateWriter: writes.write, stateLimits: { maxSends: 1 } } });
    h.fake.store.scripts.push([{ hang: true }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'long', idempotencyKey: 'p-first' });
    await c.request('chat.send', { sessionKey: MAIN, message: 'next', idempotencyKey: 'p-failed' });
    await c.request('chat.send', { sessionKey: MAIN, message: 'after', idempotencyKey: 'p-after' });
    writes.failNext({ times: 5, match: (data) => /"p-failed":\{[^}]*"status":"posting"/.test(data) });
    await c.request('chat.abort', { sessionKey: MAIN, runId: 'p-first' });
    await settled(c, 'p-failed');
    expect(endsOf(seen, 'p-failed')).toEqual([expect.objectContaining({ hermesRunId: '', event: 'run.failed', synthesized: true })]);
    await c.request('chat.abort', { sessionKey: MAIN });
  });

  it('is run.failed for such a send whatever was thrown, a string included', async () => {
    const { c, seen } = await setup();
    h.fake.store.scripts.push([{ hang: true }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'long', idempotencyKey: 's-first' });
    await c.request('chat.send', { sessionKey: MAIN, message: 'next', idempotencyKey: 's-failed' });
    // A run-options source that throws something other than an Error
    h.sidecar.ctx.runs.setRunOptions(() => { throw 'no options for this one'; });
    await c.request('chat.abort', { sessionKey: MAIN, runId: 's-first' });
    await settled(c, 's-failed');
    expect(endsOf(seen, 's-failed')).toEqual([expect.objectContaining({ hermesRunId: '', event: 'run.failed', synthesized: true })]);
  });

  it('is run.cancelled, final, for an acknowledged queued send dropped by chat.abort, so the run before it cannot stand for it', async () => {
    const { c, seen } = await setup({ sidecar: { stateLimits: { maxSends: 1 } } });
    h.fake.store.scripts.push([{ gate: 'ab' }, { complete: 'a done' }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'first', idempotencyKey: 'ab-a' });
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'second', idempotencyKey: 'ab-b' })).toEqual({ runId: 'ab-b', status: 'started' });
    await c.request('chat.abort', { sessionKey: MAIN, runId: 'ab-b' });
    h.fake.store.openGate('ab');
    await settled(c, 'ab-a');
    expect(endsOf(seen, 'ab-b')).toEqual([expect.objectContaining({ hermesRunId: '', event: 'run.cancelled', replayed: false, synthesized: true, resendable: false })]);
    // A listener that keeps a conversation's newest end by reservation order (as a row's outcome
    // does) keeps B's, though A ended later and the send map has pruned B by now
    const [a] = endsOf(seen, 'ab-a');
    const [b] = endsOf(seen, 'ab-b');
    expect(a).toMatchObject({ event: 'run.completed' });
    expect(b!.createdAt!).toBeGreaterThan(a!.createdAt!);
    expect(h.sidecar.ctx.state.send('ab-b')).toBeNull();
  });

  it('is final, not resendable, when a resend of a lost send queued behind a run finds the conversation reset', async () => {
    const { c, seen } = await setup();
    // The POST is cut before Hermes reads it: kept as lost
    const held = h.fake.holdNext('POST', '/v1/runs');
    const lost = c.request('chat.send', { sessionKey: MAIN, message: 'never arrived', idempotencyKey: 'rs-lost' });
    await held.reached;
    h.fake.dropConnections();
    await expect(lost).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    h.fake.store.scripts.push([{ gate: 'rs' }, { complete: 'a done' }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'busy', idempotencyKey: 'rs-a' });
    // Queued behind the run in the same conversation: acknowledged
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'never arrived', idempotencyKey: 'rs-lost' })).toEqual({ runId: 'rs-lost', status: 'started' });
    // The conversation is reset before its turn comes
    h.sidecar.ctx.directory.forget(MAIN);
    h.fake.store.openGate('rs');
    await waitUntil(() => endsOf(seen, 'rs-lost').length > 0, 5_000, 'the resend to end');
    expect(endsOf(seen, 'rs-lost')).toEqual([expect.objectContaining({ hermesRunId: '', event: 'run.failed', synthesized: true, resendable: false })]);
    expect(runPosts().filter((r) => (r.body as { input?: string }).input === 'never arrived')).toHaveLength(1);
    // Sent again, it is refused at once, as the end said
    await expect(c.request('chat.send', { sessionKey: MAIN, message: 'never arrived', idempotencyKey: 'rs-lost' })).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringContaining('reset') });
  });

  it('refuses a resend of a lost send at once, not after queueing it, when the conversation was reset and the new one is busy', async () => {
    const { c } = await setup();
    const held = h.fake.holdNext('POST', '/v1/runs');
    const lost = c.request('chat.send', { sessionKey: MAIN, message: 'never arrived', idempotencyKey: 'rq-lost' });
    await held.reached;
    h.fake.dropConnections();
    await expect(lost).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    h.sidecar.ctx.directory.forget(MAIN);
    h.fake.store.scripts.push([{ hang: true }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'new conversation', idempotencyKey: 'rq-new' });
    await expect(c.request('chat.send', { sessionKey: MAIN, message: 'never arrived', idempotencyKey: 'rq-lost' })).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringContaining('reset') });
    expect(h.sidecar.ctx.state.send('rq-lost')).toMatchObject({ status: 'lost' });
    await c.request('chat.abort', { sessionKey: MAIN });
  });

  it('is told for an acknowledged queued send whose POST loses its answer while the sidecar closes', async () => {
    const { c, seen } = await setup();
    h.fake.store.scripts.push([{ gate: 'cl' }, { complete: 'a done' }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'first', idempotencyKey: 'cl-a' });
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'second', idempotencyKey: 'cl-b' })).toEqual({ runId: 'cl-b', status: 'started' });
    const post = h.fake.holdNext('POST', '/v1/runs');
    h.fake.store.openGate('cl');
    await post.reached;
    const closing = h.sidecar.close();
    // The answer is lost once the run manager is closing (it waits for the POST before the groups detach)
    await waitUntil(() => (h.sidecar.ctx.runs as unknown as { closing: boolean }).closing, 5_000, 'the run manager to close');
    h.fake.dropConnections();
    await closing;
    expect(endsOf(seen, 'cl-b')).toEqual([expect.objectContaining({ hermesRunId: '', event: 'run.failed', synthesized: true, resendable: true })]);
  });

  it('names the send\'s reservation order, also when the send map pruned the record during the read after the run', async () => {
    const { c, seen } = await setup({ sidecar: { stateLimits: { maxSends: 1 } } });
    h.fake.store.scripts.push([{ delta: 'x' }, { forgetStream: true }, { delay: 60 }, { complete: 'from status' }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'polled', idempotencyKey: 'order-a' });
    const createdAt = h.sidecar.ctx.state.send('order-a')!.createdAt;
    // While the run's end is read back, another send reserves a key and the map prunes the first
    const readBack = h.fake.holdNext('GET', '/api/sessions/:id/messages', { match: (q) => q.get('limit') === '100' });
    await readBack.reached;
    h.fake.store.scripts.push([{ hang: true }]);
    await c.request('chat.send', { sessionKey: 'agent:hermes:direct:other', message: 'other', idempotencyKey: 'order-b' }).catch(() => null);
    readBack.release();
    await settled(c, 'order-a');
    const [end] = endsOf(seen, 'order-a');
    expect(end).toMatchObject({ event: 'run.completed', createdAt });
    expect(seen.filter((e) => e.runId === 'order-a').every((e) => e.createdAt === createdAt)).toBe(true);
  });

  it('reaches every listener and settles the run when a listener throws', async () => {
    const { c, seen } = await setup({ throwFirst: true });
    h.fake.store.scripts.push([{ delta: 'x' }, { forgetStream: true }, { delay: 60 }, { complete: 'from status' }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'throw', idempotencyKey: 'throwing' });
    await settled(c, 'throwing');
    expect(c.streamKinds('throwing').at(-1)).toBe('chat:final');
    expect(endsOf(seen, 'throwing')).toEqual([expect.objectContaining({ event: 'run.completed', synthesized: true })]);
    expect(h.sidecar.ctx.runs.activeRuns()).toEqual([]);
  });
});
