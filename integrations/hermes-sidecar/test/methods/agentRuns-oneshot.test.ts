/**
 * One-shot runs (the `agent` method's runner): the params, the answer as Nerve's own reader takes
 * it, what counts as tool use, and the runner's sweep and bounds against the fake Hermes.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readAgentOutput } from '../../../../server/lib/attention-summaries.js';
import { createHermesClient, type HermesClient } from '../../src/hermes/client.js';
import { silentLogger, type Logger } from '../../src/log.js';
import type { HermesRunStatus } from '../../src/hermes/types.js';
import {
  agentAnswer,
  MAX_TRACKED,
  MAX_WAITING,
  ONE_SHOT_PREFACE,
  OneShotRunner,
  parseAgentParams,
  parseThrowawayRecord,
  statusToolSign,
  THROWAWAY_PREFIX,
  THROWAWAY_TABLE,
  toolSign,
  withoutPreface,
  withPreface,
  MAX_REFUSED,
  parseRefusedRecord,
  REFUSED_TABLE,
  REFUSED_TTL_MS,
  type OneShotDeps,
  type RefusedRecord,
  type ThrowawayRecord,
} from '../../src/methods/oneShotRuns.js';
import { SidecarState, type ExtensionTable } from '../../src/state/store.js';
import { FAKE_API_KEY, startFakeHermes, type FakeHermes } from '../fake-hermes/index.js';
import { makeTempDir, removeDir } from '../helpers/harness.js';

describe('parseAgentParams', () => {
  const base = { message: 'Summarise.', idempotencyKey: 'k1' };

  it('takes what Nerve sends, with the deadline of the setting', () => {
    expect(parseAgentParams({ ...base, agentId: 'hermes', sessionKey: 'agent:hermes:explicit:model-run-1', modelRun: true, promptMode: 'none', cleanupBundleMcpOnRunEnd: true, sessionId: 'model-run-1' }, 'hermes', 90_000))
      .toEqual({ runId: 'k1', message: 'Summarise.', timeoutMs: 90_000 });
  });

  it('splits a model at the first slash, from either form', () => {
    expect(parseAgentParams({ ...base, provider: 'openrouter', model: 'anthropic/claude-x' }, 'hermes', 90_000)).toMatchObject({ provider: 'openrouter', model: 'anthropic/claude-x' });
    expect(parseAgentParams({ ...base, model: 'openrouter/anthropic/claude-x' }, 'hermes', 90_000)).toMatchObject({ provider: 'openrouter', model: 'anthropic/claude-x' });
  });

  it('takes `timeout` in seconds, never past the setting', () => {
    expect(parseAgentParams({ ...base, timeout: 30 }, 'hermes', 90_000).timeoutMs).toBe(30_000);
    expect(parseAgentParams({ ...base, timeout: 600 }, 'hermes', 90_000).timeoutMs).toBe(90_000);
    expect(parseAgentParams({ ...base, timeout: 0 }, 'hermes', 90_000).timeoutMs).toBe(90_000);
  });

  it('takes the sidecar\'s agent id and Nerve\'s default one, nothing else', () => {
    expect(() => parseAgentParams({ ...base, agentId: 'main', sessionKey: 'agent:main:explicit:x' }, 'hermes', 1_000)).not.toThrow();
    expect(() => parseAgentParams({ ...base, agentId: 'other' }, 'hermes', 1_000)).toThrow('unknown agent id: other');
    expect(() => parseAgentParams({ ...base, sessionKey: 'agent:hermes:direct:abc' }, 'hermes', 1_000)).toThrow(/one-shot/);
    expect(() => parseAgentParams({ ...base, sessionKey: 'agent:hermes:explicit:has space' }, 'hermes', 1_000)).toThrow(/one-shot/);
  });
});

describe('agentAnswer, as Nerve reads it (server/lib/attention-summaries.ts readAgentOutput)', () => {
  it('gives the reply', () => {
    expect(readAgentOutput(agentAnswer('k', { status: 'ok', text: 'SUMMARY: Done.', durationMs: 5 }))).toBe('SUMMARY: Done.');
    expect(readAgentOutput(agentAnswer('k', { status: 'ok', text: '', durationMs: 5 }))).toBe('');
  });

  it('throws the reason of a failed or timed-out run', () => {
    expect(() => readAgentOutput(agentAnswer('k', { status: 'error', error: 'Unknown provider', durationMs: 5 }))).toThrow('Unknown provider');
    expect(() => readAgentOutput(agentAnswer('k', { status: 'timeout', error: 'The model run timed out after 90 s', durationMs: 5 }))).toThrow('timed out after 90 s');
  });
});

describe('what counts as going beyond text', () => {
  it('reads tool, subagent and prompt events, and nothing else', () => {
    expect(toolSign('tool.started', 'terminal')).toBe('terminal');
    expect(toolSign('tool.completed', 'web_fetch')).toBe('web_fetch');
    expect(toolSign('tool.started', 'name with spaces\nand a line')).toBe('a tool');
    expect(toolSign('subagent.start')).toBe('a subagent');
    expect(toolSign('approval.request')).toBe('a command that needs an approval');
    expect(toolSign('clarify.request')).toBe('a question to the operator');
    expect(toolSign('something.request')).toBe('a prompt to the operator');
    for (const event of ['message.delta', 'message.interim', 'reasoning.available', 'run.completed', 'run.steered', 'replay.truncated']) {
      expect(toolSign(event), event).toBeNull();
    }
  });

  it('reads a run status: waiting on a prompt, a prompt pending, or a tool as its last event', () => {
    const status = (fields: Partial<HermesRunStatus>): HermesRunStatus => ({ run_id: 'r', status: 'running', ...fields });
    expect(statusToolSign(status({ status: 'waiting_for_approval' }))).toBe('a command that needs an approval');
    expect(statusToolSign(status({ pending_controls: [{ kind: 'clarify', prompt_id: 'p', execution_generation: 1 }] }))).toBe('a question to the operator');
    expect(statusToolSign(status({ last_event: 'tool.started' }))).toBe('a tool');
    expect(statusToolSign(status({ last_event: 'message.delta' }))).toBeNull();
    expect(statusToolSign(status({ status: 'completed', last_event: 'run.completed', pending_controls: [] }))).toBeNull();
  });

  it('puts the preface first, and takes it out of a reply that repeats it', () => {
    expect(withPreface('Text.').startsWith(`${ONE_SHOT_PREFACE}\n\n---\n\n`)).toBe(true);
    expect(withoutPreface(`Echo: ${withPreface('Text.')}`)).toBe('Echo: Text.');
    expect(withoutPreface(`${ONE_SHOT_PREFACE} SUMMARY: ok`)).toBe('SUMMARY: ok');
    expect(withoutPreface('SUMMARY: untouched  ')).toBe('SUMMARY: untouched  ');
  });
});

describe('parseThrowawayRecord', () => {
  it('keeps only records of the sidecar\'s own sessions', () => {
    const ok = { sessionId: `${THROWAWAY_PREFIX}a`, runId: null, createdAt: 1 };
    expect(parseThrowawayRecord(ok)).toEqual(ok);
    expect(parseThrowawayRecord({ ...ok, runId: 'run_1' })).toEqual({ ...ok, runId: 'run_1' });
    for (const bad of [null, 'x', { ...ok, sessionId: 'some-other-session' }, { ...ok, runId: 5 }, { ...ok, createdAt: 'now' }, { ...ok, sessionId: `${THROWAWAY_PREFIX}${'x'.repeat(200)}` }]) {
      expect(parseThrowawayRecord(bad)).toBeNull();
    }
  });
});

describe('OneShotRunner', () => {
  let fake: FakeHermes;
  let hermes: HermesClient;
  let dir: string;
  let state: SidecarState;
  let table: ExtensionTable<ThrowawayRecord>;
  let runner: OneShotRunner | null = null;
  const warnings: string[] = [];
  const log: Logger = { ...silentLogger, warn: (message) => { warnings.push(message); } };

  beforeEach(async () => {
    fake = await startFakeHermes();
    fake.store.stepGapMs = 1;
    hermes = createHermesClient({ baseUrl: new URL(fake.url), apiKey: FAKE_API_KEY, timeoutMs: 2_000 });
    dir = await makeTempDir('oneshot');
    state = await SidecarState.open(dir, { log: silentLogger });
    table = state.extension<ThrowawayRecord>(THROWAWAY_TABLE, { maxEntries: MAX_TRACKED + 16, parse: parseThrowawayRecord });
    warnings.length = 0;
  });

  afterEach(async () => {
    await runner?.close();
    runner = null;
    await state.close();
    hermes.close();
    await fake.close();
    await removeDir(dir);
  });

  const make = (timing: Record<string, number> = {}, concurrency = 2, extra: Partial<OneShotDeps> = {}) => {
    runner = new OneShotRunner({ hermes, table, flush: () => state.flush(), log, scrub: (t) => t, concurrency, timing, ...extra });
    return runner;
  };
  const writes = () => fake.requests.filter((r) => r.method !== 'GET');

  async function waitUntil(test: () => boolean, what: string): Promise<void> {
    const until = Date.now() + 5_000;
    while (!test()) {
      if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  it('sweeps again later what a cleanup could not delete', async () => {
    const r = make({ sweepMs: 50, deleteAttempts: 1 });
    fake.failNext('DELETE', '/api/sessions/:id', 503, { times: 1 });
    const outcome = await r.run({ runId: 'a', message: 'hello', timeoutMs: 5_000 });
    expect(outcome).toMatchObject({ status: 'ok', text: 'Echo: hello' });
    // The first delete failed; the record stays until a sweep gets it
    r.start();
    await waitUntil(() => table.size === 0, 'the sweep');
    expect([...fake.store.sessions.keys()].some((id) => id.startsWith(THROWAWAY_PREFIX))).toBe(false);
  });

  it('gives a session up after giveUpMs, and says so', async () => {
    const sessionId = `${THROWAWAY_PREFIX}old`;
    fake.store.createSession({ id: sessionId }).hidden = true;
    table.set(sessionId, { sessionId, runId: null, createdAt: Date.now() - 10_000 });
    fake.failNext('DELETE', '/api/sessions/:id', 409, { code: 'session_active_turn', times: 100 });
    const r = make({ giveUpMs: 1_000, deleteAttempts: 2, deleteRetryMs: 1 });
    await r.sweep();
    expect(table.size).toBe(0);
    expect(warnings).toEqual(['giving up on deleting a one-shot Hermes session; it stays hidden in Hermes']);
  });

  it('refuses a run while too many sessions wait to be deleted, and too many runs wait for a slot', async () => {
    for (let i = 0; i < MAX_TRACKED; i++) table.set(`${THROWAWAY_PREFIX}${i}`, { sessionId: `${THROWAWAY_PREFIX}${i}`, runId: null, createdAt: Date.now() });
    const r = make();
    await expect(r.run({ runId: 'x', message: 'm', timeoutMs: 1_000 })).rejects.toMatchObject({ code: 'UNAVAILABLE', retryable: true });
    table.clear();
    fake.store.script = () => [{ gate: 'all' }, { complete: 'ok' }];
    const runs = Array.from({ length: 2 + 16 }, (_, i) => r.run({ runId: `k${i}`, message: 'm', timeoutMs: 5_000 }));
    await expect(r.run({ runId: 'one-more', message: 'm', timeoutMs: 5_000 })).rejects.toMatchObject({ code: 'UNAVAILABLE', message: 'too many one-shot runs at once' });
    await waitUntil(() => fake.store.runs.size === 2, 'two runs');
    fake.store.openGate('all');
    const outcomes = await Promise.all(runs);
    expect(outcomes.every((o) => o.status === 'ok')).toBe(true);
    expect(fake.store.runs.size).toBe(18);
    expect(table.size).toBe(0);
  });

  it('answers timeout for a run that waited past its deadline for a slot', async () => {
    const r = make({}, 1);
    fake.store.scripts.push([{ gate: 'slow' }, { complete: 'first' }]);
    const first = r.run({ runId: 'first', message: 'm', timeoutMs: 5_000 });
    await waitUntil(() => fake.store.runs.size === 1, 'the first run');
    const second = await r.run({ runId: 'second', message: 'm', timeoutMs: 100 });
    expect(second).toMatchObject({ status: 'timeout' });
    expect(fake.store.runs.size).toBe(1);
    fake.store.openGate('slow');
    expect(await first).toMatchObject({ status: 'ok', text: 'first' });
  });

  it('refuses runs once closed, and refuses the ones waiting', async () => {
    const r = make({}, 1);
    fake.store.script = () => [{ hang: true }];
    const going = r.run({ runId: 'a', message: 'm', timeoutMs: 5_000 });
    await waitUntil(() => fake.store.runs.size === 1, 'the run');
    const waiting = r.run({ runId: 'b', message: 'm', timeoutMs: 5_000 });
    await r.close();
    await expect(going).rejects.toMatchObject({ code: 'UNAVAILABLE', message: 'the sidecar is stopping' });
    await expect(waiting).rejects.toMatchObject({ code: 'UNAVAILABLE', message: 'the sidecar is stopping' });
    await expect(r.run({ runId: 'c', message: 'm', timeoutMs: 5_000 })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect([...fake.store.runs.values()][0].status).toBe('cancelled');
    expect(table.size).toBe(0);
  });

  it('admits no more runs than the records it may still have to keep', async () => {
    for (let i = 0; i < MAX_TRACKED - 1; i++) table.set(`${THROWAWAY_PREFIX}${i}`, { sessionId: `${THROWAWAY_PREFIX}${i}`, runId: null, createdAt: Date.now() });
    const r = make();
    fake.store.scripts.push([{ gate: 'one' }, { complete: 'ok' }]);
    // One record of room: the first run takes it at once, before it has written its record
    const first = r.run({ runId: 'a', message: 'one', timeoutMs: 5_000 });
    await expect(r.run({ runId: 'b', message: 'two', timeoutMs: 5_000 })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    fake.store.openGate('one');
    expect(await first).toMatchObject({ status: 'ok' });
    expect(table.size).toBe(MAX_TRACKED - 1);
  });

  it('answers by its deadline while the state write stalls, and then makes nothing in Hermes', async () => {
    let release = () => {};
    const stalled = new Promise<void>((resolve) => { release = resolve; });
    const r = make({ answerWaitMs: 50 }, 1, { flush: () => stalled });
    const started = Date.now();
    const outcome = await r.run({ runId: 'a', message: 'm', timeoutMs: 150 });
    expect(outcome).toMatchObject({ status: 'timeout' });
    expect(Date.now() - started).toBeLessThan(1_000);
    // The slot is free again; the write settles later, and the record goes without a Hermes session
    release();
    await waitUntil(() => table.size === 0, 'the cleanup');
    expect(writes().filter((w) => w.path === '/api/sessions' || w.path === '/v1/runs')).toEqual([]);
  });

  it('keeps the wait for a stopped tool within the deadline, and stops and deletes in the background', async () => {
    const r = make({ answerWaitMs: 100 });
    fake.store.scripts.push([{ tool: 'terminal', preview: 'x', ms: 5_000 }, { complete: 'never' }]);
    fake.delayNext('POST', '/v1/runs/:runId/stop', 1_500);
    const started = Date.now();
    const outcome = await r.run({ runId: 'a', message: 'm', timeoutMs: 300 });
    // The tool-use answer, not a timeout, and not after the slow stop
    expect(outcome).toMatchObject({ status: 'error', toolUse: ['terminal'] });
    expect(Date.now() - started).toBeLessThan(1_200);
    await waitUntil(() => table.size === 0, 'the cleanup');
    const [run] = [...fake.store.runs.values()];
    expect(run.status).toBe('cancelled');
    expect(fake.store.fenced.has(run.sessionId)).toBe(true);
  });

  it('remembers prompts whose run used a tool for a day, the newest few hundred, by digest', async () => {
    let now = 1_000_000;
    const refused = state.extension<RefusedRecord>(REFUSED_TABLE, { maxEntries: MAX_REFUSED, parse: parseRefusedRecord });
    const r = make({}, 2, { refused, now: () => now });
    fake.store.scripts.push([{ tool: 'web_search', preview: 'q' }, { hang: true }]);
    expect(await r.run({ runId: 'a', message: 'bad', timeoutMs: 5_000 })).toMatchObject({ toolUse: ['web_search'] });
    expect(refused.size).toBe(1);
    expect(await r.run({ runId: 'b', message: 'bad', timeoutMs: 5_000 })).toMatchObject({ status: 'error', error: expect.stringMatching(/^Refused without a run/) });
    // Another model for the same text is another prompt
    expect(await r.run({ runId: 'c', message: 'bad', provider: 'p', model: 'm', timeoutMs: 5_000 })).toMatchObject({ status: 'ok' });
    expect(fake.store.runs.size).toBe(2);
    now += REFUSED_TTL_MS + 1;
    expect(await r.run({ runId: 'd', message: 'bad', timeoutMs: 5_000 })).toMatchObject({ status: 'ok' });
    expect(refused.size).toBe(0);
    for (let i = 0; i < MAX_REFUSED + 10; i++) refused.set(`k${i}`, { at: now, tools: ['t'] });
    expect(refused.size).toBe(MAX_REFUSED);
    expect(parseRefusedRecord({ at: 1, tools: ['a', 5, ''] })).toEqual({ at: 1, tools: ['a'] });
    expect(parseRefusedRecord({ at: 'x', tools: [] })).toBeNull();
  });

  it('re-checks a prompt\'s refusal when its slot comes, and starts no second turn', async () => {
    const refused = state.extension<RefusedRecord>(REFUSED_TABLE, { maxEntries: MAX_REFUSED, parse: parseRefusedRecord });
    const r = make({}, 1, { refused });
    fake.store.scripts.push([{ gate: 'go' }, { tool: 'terminal', preview: 'x', ms: 5_000 }, { complete: 'never' }]);
    const first = r.run({ runId: 'a', message: 'same', timeoutMs: 5_000 });
    await waitUntil(() => fake.store.runs.size === 1, 'the first run');
    // Admitted while nothing is remembered yet; waits for the slot
    const second = r.run({ runId: 'b', message: 'same', timeoutMs: 5_000 });
    fake.store.openGate('go');
    expect(await first).toMatchObject({ toolUse: ['terminal'] });
    expect(await second).toMatchObject({ status: 'error', error: expect.stringMatching(/^Refused without a run/) });
    expect(fake.store.runs.size).toBe(1);
  });

  it('keeps the slot until Hermes confirms a stopped turn is over, not only until its answer', async () => {
    const r = make({ answerWaitMs: 50 }, 1);
    fake.store.scripts.push([{ hang: true }]);
    const stop = fake.holdNext('POST', '/v1/runs/:runId/stop');
    expect(await r.run({ runId: 'a', message: 'one', timeoutMs: 200 })).toMatchObject({ status: 'timeout' });
    await stop.reached;
    // The first turn is still going in Hermes: the next request waits instead of starting a second
    const second = r.run({ runId: 'b', message: 'two', timeoutMs: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(fake.store.runs.size).toBe(1);
    stop.release();
    expect(await second).toMatchObject({ status: 'ok', text: 'Echo: two' });
    expect(fake.store.runs.size).toBe(2);
    expect([...fake.store.runs.values()][0].status).toBe('cancelled');
  });

  it('keeps the slot of a run whose start answer was lost until Hermes deletes its session', async () => {
    // Hermes takes the first run, but its answer never reaches the sidecar, so the run id is unknown
    const runs = hermes.runs;
    let starts = 0;
    const lost = { ...runs, start: async (body: Parameters<typeof runs.start>[0]) => {
      const started = await runs.start(body);
      if (starts++ === 0) throw new Error('the answer was lost');
      return started;
    } };
    runner = new OneShotRunner({ hermes: { ...hermes, runs: lost } as HermesClient, table, flush: () => state.flush(), log, scrub: (t) => t, concurrency: 1, timing: { answerWaitMs: 50, deleteRetryMs: 20, deleteAttempts: 1_000 } });
    fake.store.scripts.push([{ hang: true }]);
    await expect(runner.run({ runId: 'a', message: 'one', timeoutMs: 5_000 })).rejects.toThrow();
    expect(fake.store.runs.size).toBe(1);
    // The turn still goes in Hermes: the next request waits instead of starting a second
    const second = runner.run({ runId: 'b', message: 'two', timeoutMs: 5_000 }).catch((err: unknown) => err);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(fake.store.runs.size).toBe(1);
    const [first] = [...fake.store.runs.keys()];
    await runs.stop(first);
    await waitUntil(() => fake.store.runs.size === 2, 'the second run');
    expect(await second).toMatchObject({ status: 'ok', text: 'Echo: two' });
  });

  it('frees the slot at once after a run that ended, without waiting for a slow delete', async () => {
    const r = make({ answerWaitMs: 50 }, 1);
    const del = fake.holdNext('DELETE', '/api/sessions/:id');
    expect(await r.run({ runId: 'a', message: 'one', timeoutMs: 5_000 })).toMatchObject({ status: 'ok' });
    await del.reached;
    expect(await r.run({ runId: 'b', message: 'two', timeoutMs: 5_000 })).toMatchObject({ status: 'ok' });
    del.release();
    await waitUntil(() => table.size === 0, 'the deletes');
  });

  it('starts nothing once the deadline has passed, though its timer has not fired yet', async () => {
    let calls = 0;
    const base = Date.now();
    // The clock reads the start once, then a time past the deadline
    const now = () => (calls++ === 0 ? base : base + 10_000);
    let flushes = 0;
    const r = make({}, 1, { now, flush: async () => { flushes += 1; } });
    expect(await r.run({ runId: 'a', message: 'm', timeoutMs: 1_000 })).toMatchObject({ status: 'timeout' });
    expect(flushes).toBe(0);
    expect(writes()).toEqual([]);
  });

  it('remembers a tool use before the stop is confirmed, so a shutdown then does not forget it', async () => {
    const refused = state.extension<RefusedRecord>(REFUSED_TABLE, { maxEntries: MAX_REFUSED, parse: parseRefusedRecord });
    const r = make({}, 1, { refused });
    fake.store.scripts.push([{ tool: 'web_search', preview: 'q', ms: 5_000 }, { complete: 'never' }]);
    const stop = fake.holdNext('POST', '/v1/runs/:runId/stop');
    const run = r.run({ runId: 'a', message: 'bad', timeoutMs: 5_000 });
    await stop.reached;
    await r.close();
    await expect(run).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(refused.size).toBe(1);
    stop.release();
  });

  it('withholds a reply when a transcript row could not be read, though the rows it read show no tool', async () => {
    const r = make();
    // Nothing may watch the run while it goes: its event stream is held until it is over, and is
    // gone by then (as Hermes sweeps one nobody reads), so the runner learns only its end
    fake.store.scripts.push([{ forgetStream: true }, { tool: 'web_search', preview: 'q' }, { complete: 'SUMMARY: fine.' }]);
    const events = fake.holdNext('GET', '/v1/runs/:runId/events');
    // The transcript read is held before Hermes answers it, so the rows are changed first
    const transcript = fake.holdNext('GET', '/api/sessions/:id/messages');
    const run = r.run({ runId: 'a', message: 'm', timeoutMs: 5_000 });
    await events.reached;
    const [hermesRun] = [...fake.store.runs.values()];
    await hermesRun.done;
    expect(hermesRun.status).toBe('completed');
    events.release();
    await transcript.reached;
    // Rows Hermes sent without a usable id: the shared reader would drop them silently
    for (const rows of fake.store.rows.values()) for (const row of rows) if (row.role === 'tool' || row.tool_calls) (row as { id: unknown }).id = null;
    transcript.release();
    expect(await run).toMatchObject({ status: 'error', error: expect.stringMatching(/could not be read whole/) });
    expect((await run).toolUse).toBeUndefined();
  });

  it('keeps a record whose delete Hermes did not confirm, for the sweep', async () => {
    const sessionId = `${THROWAWAY_PREFIX}unconfirmed`;
    table.set(sessionId, { sessionId, runId: null, createdAt: Date.now() });
    const stub = { runs: hermes.runs, sessions: { delete: async () => false }, models: hermes.models } as unknown as HermesClient;
    runner = new OneShotRunner({ hermes: stub, table, flush: () => state.flush(), log, scrub: (t) => t, concurrency: 1, timing: { deleteAttempts: 1 } });
    await runner.sweep();
    expect(table.get(sessionId)).not.toBeNull();
  });

  it('counts a slot a stopped run still holds when it bounds the requests that wait', async () => {
    const r = make({ answerWaitMs: 50 }, 1);
    fake.store.scripts.push([{ hang: true }]);
    const stop = fake.holdNext('POST', '/v1/runs/:runId/stop');
    expect(await r.run({ runId: 'held', message: 'one', timeoutMs: 200 })).toMatchObject({ status: 'timeout' });
    await stop.reached;
    // Its answer is out, but its slot is taken: 16 may wait, the 17th is refused
    const waiting = Array.from({ length: MAX_WAITING }, (_, i) => r.run({ runId: `w${i}`, message: `m${i}`, timeoutMs: 10_000 }));
    await expect(r.run({ runId: 'over', message: 'over', timeoutMs: 10_000 })).rejects.toMatchObject({ code: 'UNAVAILABLE', message: 'too many one-shot runs at once' });
    stop.release();
    expect((await Promise.all(waiting)).every((o) => o.status === 'ok')).toBe(true);
  });
});
