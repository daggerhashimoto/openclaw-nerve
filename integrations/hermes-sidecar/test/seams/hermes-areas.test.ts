/**
 * The Hermes client calls the method groups use (approval and clarify answers, pending_controls, session
 * delete and list filters, a run without a session, detailed health) against the fake, and the
 * fake's generic hooks (control prompts, one-shot failures, area state, extra session fields).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHermesClient, type HermesClient } from '../../src/hermes/client.js';
import { HermesError } from '../../src/hermes/http.js';
import type { HermesRunEvent } from '../../src/hermes/types.js';
import { FAKE_API_KEY, startFakeHermes, type FakeHermes } from '../fake-hermes/index.js';
import { fakeToolsets } from '../fake-hermes/skills.js';

let fake: FakeHermes;
let client: HermesClient;

beforeEach(async () => {
  fake = await startFakeHermes();
  fake.store.stepGapMs = 1;
  client = createHermesClient({ baseUrl: new URL(fake.url), apiKey: FAKE_API_KEY, timeoutMs: 2_000 });
});

afterEach(async () => {
  client.close();
  await fake.close();
});

async function collect(runId: string): Promise<HermesRunEvent[]> {
  const out: HermesRunEvent[] = [];
  for await (const event of await client.runs.events(runId)) out.push(event);
  return out;
}

async function waitFor<T>(read: () => Promise<T>, test: (value: T) => boolean): Promise<T> {
  for (let i = 0; i < 200; i++) {
    const value = await read();
    if (test(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('condition not reached');
}

const approvalStep = {
  tool: 'terminal', preview: 'rm -r test-scratch', result: '',
  control: { kind: 'approval' as const, fields: { command: 'rm -r test-scratch', description: 'recursive delete', choices: ['once', 'deny', 'session', 'always'] } },
};

describe('approval answers', () => {
  it('waits on an approval, lists it in pending_controls, and goes on once answered', async () => {
    fake.store.scripts.push([approvalStep, { gate: 'appr-1-done' }, { complete: 'deleted' }]);
    const session = fake.store.createSession();
    const run = await client.runs.start({ input: 'clean up', sessionId: session.id, idempotencyKey: 'appr-1' });
    const waiting = await waitFor(() => client.runs.status(run.runId), (s) => (s.pending_controls ?? []).length > 0);
    expect(waiting.status).toBe('waiting_for_approval');
    const [prompt] = waiting.pending_controls!;
    expect(prompt).toMatchObject({ kind: 'approval', execution_generation: 1, command: 'rm -r test-scratch', choices: ['once', 'deny', 'session', 'always'] });
    // Hermes' refusals, as captured
    await expect(client.runs.approval('run_nope', { promptId: prompt.prompt_id, executionGeneration: 1, choice: 'once' })).rejects.toMatchObject({ status: 404, code: 'run_not_found' });
    await expect(client.runs.approval(run.runId, { promptId: prompt.prompt_id, executionGeneration: 7, choice: 'once' })).rejects.toMatchObject({ status: 409, code: 'stale_generation' });
    await expect(client.runs.clarify(run.runId, { promptId: prompt.prompt_id, executionGeneration: 1, answer: 'x' })).rejects.toMatchObject({ status: 409, code: 'approval_not_pending' });
    expect(await client.runs.approval(run.runId, { promptId: prompt.prompt_id, executionGeneration: 1, choice: 'once' }))
      .toEqual({ run_id: run.runId, status: 'resolved', prompt_id: prompt.prompt_id });
    // Answered already, the run still going: not pending; once it ended, any answer is stale
    await expect(client.runs.approval(run.runId, { promptId: prompt.prompt_id, executionGeneration: 1, choice: 'once' })).rejects.toMatchObject({ code: 'approval_not_pending' });
    fake.store.openGate('appr-1-done');
    const events = await collect(run.runId);
    await expect(client.runs.approval(run.runId, { promptId: prompt.prompt_id, executionGeneration: 1, choice: 'once' })).rejects.toMatchObject({ code: 'stale_generation' });
    expect(events.map((e) => e.event)).toEqual(['tool.started', 'approval.request', 'approval.settled', 'tool.completed', 'run.completed']);
    expect(events[3]).toMatchObject({ error: false });
    expect(fake.store.runs.get(run.runId)!.answers).toEqual([{ kind: 'approval', prompt_id: prompt.prompt_id, value: 'once' }]);
  });

  it('refuses a body with other keys, as Hermes does', async () => {
    fake.store.scripts.push([approvalStep, { complete: 'x' }]);
    const run = await client.runs.start({ input: 'x', sessionId: fake.store.createSession().id, idempotencyKey: 'appr-2' });
    await waitFor(() => client.runs.status(run.runId), (s) => (s.pending_controls ?? []).length > 0);
    const res = fake.store.answerControl(run.runId, 'approval', { choice: 'once' });
    expect(res).toEqual({ status: 400, body: { error: { message: 'invalid_params', type: 'invalid_request_error', param: null, code: 'invalid_params' } } });
    fake.store.stop(fake.store.runs.get(run.runId)!);
  });

  it('settles a pending approval when the run is stopped, after the tool fails', async () => {
    fake.store.scripts.push([approvalStep, { complete: 'never' }]);
    const run = await client.runs.start({ input: 'x', sessionId: fake.store.createSession().id, idempotencyKey: 'appr-3' });
    await waitFor(() => client.runs.status(run.runId), (s) => s.status === 'waiting_for_approval');
    await client.runs.stop(run.runId);
    const events = await collect(run.runId);
    expect(events.map((e) => e.event)).toEqual(['tool.started', 'approval.request', 'tool.completed', 'approval.settled', 'run.cancelled']);
    expect(events[2]).toMatchObject({ error: true });
  });

  it('fails a tool whose approval was denied or never answered', async () => {
    fake.store.scripts.push([{ ...approvalStep, control: { ...approvalStep.control, timeoutMs: 30 } }, { complete: 'blocked' }]);
    const run = await client.runs.start({ input: 'x', sessionId: fake.store.createSession().id, idempotencyKey: 'appr-4' });
    const events = await collect(run.runId);
    // Fails closed; the settled event comes only at the end of the run, as in Hermes
    expect(events.map((e) => e.event)).toEqual(['tool.started', 'approval.request', 'tool.completed', 'approval.settled', 'run.completed']);
    expect(events[2]).toMatchObject({ error: true });
  });
});

describe('clarify answers', () => {
  it('answers a question, and lets an unanswered one go on', async () => {
    const clarify = { tool: 'clarify', preview: 'Which colour?', control: { kind: 'clarify' as const, fields: { question: 'Which colour?\nReply "skip" to skip this question.', choices: ['red (Recommended)', 'green'], multi_select: false } } };
    fake.store.scripts.push([clarify, { complete: 'green' }]);
    const run = await client.runs.start({ input: 'pick', sessionId: fake.store.createSession().id, idempotencyKey: 'clar-1' });
    const waiting = await waitFor(() => client.runs.status(run.runId), (s) => (s.pending_controls ?? []).length > 0);
    expect(waiting.status).toBe('running');
    const [prompt] = waiting.pending_controls!;
    expect(prompt).toMatchObject({ kind: 'clarify', multi_select: false, choices: ['red (Recommended)', 'green'] });
    await expect(client.runs.clarify(run.runId, { promptId: prompt.prompt_id, executionGeneration: 1, answer: 'green' })).resolves.toMatchObject({ status: 'resolved' });
    expect((await collect(run.runId)).map((e) => e.event)).toEqual(['tool.started', 'clarify.request', 'clarify.settled', 'tool.completed', 'run.completed']);

    fake.store.scripts.push([{ ...clarify, control: { ...clarify.control, timeoutMs: 30 } }, { complete: 'no answer' }]);
    const quiet = await client.runs.start({ input: 'pick', sessionId: fake.store.createSession().id, idempotencyKey: 'clar-2' });
    const events = await collect(quiet.runId);
    expect(events.map((e) => e.event)).toEqual(['tool.started', 'clarify.request', 'clarify.settled', 'tool.completed', 'run.completed']);
    expect(events[3]).toMatchObject({ error: false });
  });
});

describe('sessions, runs and health calls', () => {
  it('deletes a session, which stays fenced', async () => {
    const session = fake.store.createSession({ id: 'to_delete' });
    expect(await client.sessions.delete(session.id)).toBe(true);
    await expect(client.sessions.delete(session.id)).rejects.toMatchObject({ status: 404, code: 'session_not_found' });
    await expect(client.runs.start({ input: 'x', sessionId: 'to_delete', idempotencyKey: 'fenced' })).rejects.toMatchObject({ status: 409, code: 'not_found' });
  });

  it('lists by source, and delegate children only when asked', async () => {
    fake.store.createSession({ id: 'cron_1', source: 'cron' });
    fake.store.createSession({ id: 'api_1' });
    fake.store.createSession({ id: 'child_1' }).extra.parent_session_id = 'api_1';
    expect((await client.sessions.list({ source: 'cron' })).sessions.map((s) => s.id)).toEqual(['cron_1']);
    expect((await client.sessions.list()).sessions.map((s) => s.id).sort()).toEqual(['api_1', 'cron_1']);
    expect((await client.sessions.list({ includeChildren: true })).sessions.map((s) => s.id)).toContain('child_1');
  });

  it('runs without a session, in one named after the run', async () => {
    const run = await client.runs.start({ input: 'summarise', idempotencyKey: 'throwaway' });
    await collect(run.runId);
    expect((await client.runs.status(run.runId)).session_id).toBe(run.runId);
    expect(await client.sessions.delete(run.runId)).toBe(true);
  });

  it('reads the toolsets, and a test can switch clarify on', async () => {
    const before = await client.skills.toolsets();
    expect(before.find((t) => t.name === 'terminal')).toMatchObject({ enabled: true, tools: ['process_manage', 'terminal'] });
    expect(before.some((t) => t.enabled && t.tools.includes('clarify'))).toBe(false);
    fakeToolsets(fake).push({ name: 'clarify', enabled: true, configured: true, tools: ['clarify'] });
    expect((await client.skills.toolsets()).some((t) => t.enabled && t.tools.includes('clarify'))).toBe(true);
  });

  it('reads the detailed health document', async () => {
    const detailed = await client.capabilities.healthDetailed();
    expect(detailed).toMatchObject({ status: 'ok', version: '1.0.0', gateway_state: 'running', readiness: { status: 'ok' } });
  });
});

describe('error envelopes', () => {
  it('reads the jobs routes\' plain-text error as the message', async () => {
    fake.route('GET', '/api/jobs/:id/envelope', (_req, res) => {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Job not found: nope' }));
    });
    const transport = (await import('../../src/hermes/http.js')).createHttpTransport({ baseUrl: new URL(fake.url), apiKey: FAKE_API_KEY, timeoutMs: 1_000 });
    await expect(transport.request({ method: 'GET', path: ['api', 'jobs', 'nope', 'envelope'] })).rejects.toMatchObject({ status: 404, message: expect.stringContaining('Job not found: nope') });
    transport.close();
  });
});

describe('in-place compaction in the fake', () => {
  it('keeps the session id, gives the active rows new ids, and shows the old ones only with include_compacted', async () => {
    const session = fake.store.createSession({ id: 'compact_1' });
    fake.store.seedTurn(session.id, 'turn 1', 'noted 1');
    const before = await client.sessions.messages('compact_1', { limit: 50 });
    fake.store.compactInPlace('compact_1', (row) => (row.role === 'assistant' ? 'summary of 1' : row.content));
    const after = await client.sessions.messages('compact_1', { limit: 50 });
    expect(after.sessionId).toBe('compact_1');
    expect(after.rows.map((r) => r.role)).toEqual(['user', 'assistant']);
    expect(after.rows.some((r) => before.rows.some((b) => b.id === r.id))).toBe(false);
    expect(after.rows[1].content).toBe('summary of 1');
    const res = await fetch(`${fake.url}/api/sessions/compact_1/messages?include_compacted=true`, { headers: { Authorization: `Bearer ${FAKE_API_KEY}` } });
    const display = (await res.json()) as { data: Array<{ id: number }> };
    expect(display.data.map((r) => r.id)).toEqual([...before.rows.map((r) => r.id), ...after.rows.map((r) => r.id)].sort((a, b) => a - b));
  });
});

describe('the fake\'s generic hooks', () => {
  it('gives each fake its own toolsets, nested lists included', async () => {
    const other = await startFakeHermes();
    try {
      const withTools = fakeToolsets(fake).find((toolset) => Array.isArray(toolset.tools))!;
      (withTools.tools as string[]).push('seam-test-tool');
      expect(JSON.stringify(fakeToolsets(other))).not.toContain('seam-test-tool');
    } finally {
      await other.close();
    }
  });

  it('fails a route once on demand, keeps area state, and adds extra session fields', async () => {
    fake.failNext('GET', '/api/sessions/:id/messages', 503, { code: 'busy' });
    const session = fake.store.createSession({ id: 'extra_1' });
    session.extra.estimated_cost_usd = 0;
    session.extra.cost_status = 'unknown';
    const err = await client.sessions.messages('extra_1', { limit: 5 }).catch((e: HermesError) => e);
    expect(err).toMatchObject({ status: 503, code: 'busy' });
    await expect(client.sessions.messages('extra_1', { limit: 5 })).resolves.toMatchObject({ rows: [] });
    expect(await client.sessions.get('extra_1')).toMatchObject({ estimated_cost_usd: 0, cost_status: 'unknown' });
    // An area name no group's area file uses
    const area = fake.area('seam-test', () => new Map<string, string>());
    area.set('j1', 'every 2h');
    expect(fake.area('seam-test', () => new Map<string, string>()).get('j1')).toBe('every 2h');
  });
});
