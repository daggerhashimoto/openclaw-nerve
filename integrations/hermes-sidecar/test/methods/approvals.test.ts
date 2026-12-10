/**
 * Approvals end to end (HS-04): a protocol client, the sidecar, and a fake Hermes whose approval
 * prompts follow the captures in test/fixtures/hs-04-* (Hermes v1.0.0 at commit 2e0157dd,
 * 2026-12-09).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { approvalRegistry, LIMITS } from '../../src/methods/approvals.js';
import { approvalStep, approvalsArea, CAPTURED_PROMPT_FIELDS } from '../fake-hermes/approvals.js';
import type { Step } from '../fake-hermes/index.js';
import { RpcError, sleep, startHarness, type Frame, type GatewayClient, type Harness, type HarnessOptions } from '../helpers/harness.js';
import { expectValidPayload } from '../helpers/schema.js';

const MAIN = 'agent:hermes:main';

interface Entry {
  id: string;
  approvalKind: string;
  createdAtMs: number;
  expiresAtMs?: number;
  request: {
    command: string;
    warningText?: string;
    agentId: string;
    sessionKey: string;
    runId: string;
    allowedDecisions: string[];
    unavailableDecisions?: string[];
  };
}

let h: Harness;
afterEach(async () => {
  await h?.close();
});

async function setup(options: HarnessOptions = {}): Promise<GatewayClient> {
  h = await startHarness(options);
  return h.client();
}

function script(...steps: Step[]): void {
  h.fake.store.scripts.push(steps);
}

const approvalPosts = () => h.fake.requests.filter((r) => r.method === 'POST' && /^\/v1\/runs\/[^/]+\/approval$/.test(r.path));
const named = (c: GatewayClient, event: string): Frame[] => c.events.filter((e) => e.event === event);
const requested = (c: GatewayClient) => named(c, 'exec.approval.requested').map((e) => e.payload as Entry);
const resolvedIds = (c: GatewayClient) => named(c, 'exec.approval.resolved').map((e) => (e.payload as { id: string }).id);
const list = (c: GatewayClient) => c.request('exec.approval.list', {}) as Promise<Entry[]>;
const resolve = (c: GatewayClient, id: string, decision: string) => c.request('exec.approval.resolve', { id, decision });
const hermesRunOf = (runId: string) => h.sidecar.ctx.state.send(runId)!.hermesRunId!;

async function until(test: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

/** Send a turn that asks for approval and wait for the request. */
async function ask(c: GatewayClient, runId: string, steps: Step[] = [approvalStep(), { complete: 'done' }], sessionKey = MAIN): Promise<Entry> {
  const before = requested(c).length;
  script(...steps);
  await c.request('chat.send', { sessionKey, message: `run it (${runId})`, idempotencyKey: runId });
  await c.waitFor(() => requested(c).length > before, 5_000, `approval request of ${runId}`);
  return requested(c)[before];
}

/** The payload validates against the published schema: the presentation, and the request record. */
function expectSchemaValid(entry: Entry): void {
  const { allowedDecisions, ...request } = entry.request;
  expectValidPayload('hs-04', 'ExecApprovalRequestParams', request);
  expectValidPayload('hs-04', 'ExecApprovalPresentation', {
    kind: 'exec',
    commandText: entry.request.command,
    warningText: entry.request.warningText ?? null,
    agentId: entry.request.agentId,
    allowedDecisions,
  });
}

describe('an approval Hermes asks for', () => {
  it('shows once, with the command and its description, in the session of the run', async () => {
    const c = await setup();
    const entry = await ask(c, 'ask-1');
    expect(entry).toMatchObject({
      approvalKind: 'exec',
      request: {
        command: CAPTURED_PROMPT_FIELDS.command,
        warningText: CAPTURED_PROMPT_FIELDS.description,
        agentId: 'hermes',
        sessionKey: MAIN,
        runId: 'ask-1',
        allowedDecisions: ['allow-once', 'allow-always', 'deny'],
      },
    });
    expect(entry.id).toMatch(/^hermes-[0-9a-f]{32}$/);
    expect(entry.request).not.toHaveProperty('unavailableDecisions');
    expect(Math.abs(entry.createdAtMs - Date.now())).toBeLessThan(5_000);
    expect(entry).not.toHaveProperty('expiresAtMs');
    expectSchemaValid(entry);

    // The list holds the same entry; a second read and the requested event agree
    const listed = await list(c);
    expect(listed).toEqual([entry]);
    expect(await list(c)).toEqual([entry]);
    await sleep(50);
    expect(requested(c)).toHaveLength(1);

    // A second tab sees it in its list
    const other = await h.client();
    expect(await list(other)).toEqual([entry]);
    await resolve(c, entry.id, 'deny');
    await c.waitForRunEnd('ask-1');
  });

  it('is in the session the run belongs to, not the main one', async () => {
    const c = await setup({ seed: (fake) => { fake.store.createSession({ id: 'appr_other', title: 'Other' }); } });
    const key = 'agent:hermes:direct:appr_other';
    const entry = await ask(c, 'ask-other', undefined, key);
    expect(entry.request.sessionKey).toBe(key);
    await resolve(c, entry.id, 'allow-once');
    await c.waitForRunEnd('ask-other');
  });

  it('offers only what Hermes offers for the prompt', async () => {
    const c = await setup();
    const entry = await ask(c, 'ask-narrow', [approvalStep({ fields: { choices: ['once', 'deny'] } }), { complete: 'done' }]);
    expect(entry.request.allowedDecisions).toEqual(['allow-once', 'deny']);
    expect(entry.request.unavailableDecisions).toEqual(['allow-always']);
    expectSchemaValid(entry);
    await expect(resolve(c, entry.id, 'allow-always')).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringMatching(/allow-always is not offered/) });
    expect(approvalPosts()).toHaveLength(0);
    // Still pending: the operator can choose again
    expect((await list(c)).map((e) => e.id)).toEqual([entry.id]);
    await resolve(c, entry.id, 'deny');
    await c.waitForRunEnd('ask-narrow');
  });
});

describe('each decision reaches Hermes with the exact body', () => {
  for (const [decision, choice] of [['allow-once', 'once'], ['deny', 'deny'], ['allow-always', 'session']] as const) {
    it(`${decision} → ${choice}`, async () => {
      const c = await setup();
      const entry = await ask(c, `d-${decision}`);
      expect(await resolve(c, entry.id, decision)).toEqual({ ok: true });
      await c.waitForRunEnd(`d-${decision}`);
      const run = hermesRunOf(`d-${decision}`);
      const [post] = approvalPosts();
      expect(approvalPosts()).toHaveLength(1);
      expect(post.path).toBe(`/v1/runs/${run}/approval`);
      const prompt = h.fake.store.runs.get(run)!.answers[0];
      expect(post.body).toEqual({ request_id: prompt.prompt_id, execution_generation: 1, choice });
      expect(h.fake.store.runs.get(run)!.answers).toEqual([{ kind: 'approval', prompt_id: prompt.prompt_id, value: choice }]);
      // Nerve's "always" never became Hermes' durable allow-list entry
      expect(approvalsArea(h.fake).allowlist).toEqual([]);
      expect(resolvedIds(c)).toEqual([entry.id]);
      expect(named(c, 'exec.approval.resolved')[0].payload).toMatchObject({ id: entry.id, decision });
      expect(await list(c)).toEqual([]);
      // A denied command fails its tool; an allowed one does not
      const toolEnd = c.streamEvents(`d-${decision}`).find((e) => (e.payload as { stream?: string; data?: { phase?: string } }).data?.phase === 'result');
      expect((toolEnd?.payload as { data: { isError?: boolean } }).data.isError ?? false).toBe(decision === 'deny');
    });
  }

  it('sends Hermes `always` only when the sidecar is set to', async () => {
    const c = await setup({ env: { HERMES_SIDECAR_APPROVALS_ALLOW_ALWAYS: 'always' } });
    const entry = await ask(c, 'd-always');
    expect(entry.request.allowedDecisions).toEqual(['allow-once', 'allow-always', 'deny']);
    await resolve(c, entry.id, 'allow-always');
    await c.waitForRunEnd('d-always');
    expect((approvalPosts()[0].body as { choice: string }).choice).toBe('always');
    expect(approvalsArea(h.fake).allowlist).toEqual([CAPTURED_PROMPT_FIELDS.description]);
  });

  it('offers allow-always nowhere when it is off', async () => {
    const c = await setup({ env: { HERMES_SIDECAR_APPROVALS_ALLOW_ALWAYS: 'off' } });
    const entry = await ask(c, 'd-off');
    expect(entry.request.allowedDecisions).toEqual(['allow-once', 'deny']);
    await expect(resolve(c, entry.id, 'allow-always')).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(approvalPosts()).toHaveLength(0);
    await resolve(c, entry.id, 'allow-once');
    await c.waitForRunEnd('d-off');
  });

  it('refuses a setting it does not know, naming the variable only', async () => {
    await expect(startHarness({ env: { HERMES_SIDECAR_APPROVALS_ALLOW_ALWAYS: 'forever' } })).rejects.toThrow(/HERMES_SIDECAR_APPROVALS_ALLOW_ALWAYS must be one of session, always, off/);
  });
});

describe('when Hermes stops waiting', () => {
  it('an unanswered approval leaves when the tool fails closed, and a late answer gets a specific error', async () => {
    const c = await setup();
    const entry = await ask(c, 'timeout', [approvalStep({ timeoutMs: 150 }), { delta: 'It was blocked.' }, { complete: 'It was blocked.' }]);
    await c.waitFor(() => resolvedIds(c).includes(entry.id), 5_000, 'resolved after the timeout');
    // As captured: the tool fails and the settle comes only at the run's end; the entry left at the tool
    const resolvedAt = c.events.findIndex((e) => e.event === 'exec.approval.resolved');
    const finalAt = c.events.findIndex((e) => e.event === 'chat' && (e.payload as { state: string }).state === 'final');
    expect(finalAt === -1 || resolvedAt < finalAt).toBe(true);
    expect(named(c, 'exec.approval.resolved')[0].payload).not.toHaveProperty('decision');
    expect(await list(c)).toEqual([]);
    await expect(resolve(c, entry.id, 'allow-once')).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
      message: expect.stringMatching(/^approval expired or not found: Hermes stopped waiting for it/),
    });
    expect(approvalPosts()).toHaveLength(0);
    await c.waitForRunEnd('timeout');
    expect(resolvedIds(c)).toEqual([entry.id]);
  });

  it('a stopped run takes its approval with it', async () => {
    const c = await setup();
    const entry = await ask(c, 'stopped');
    await c.request('chat.abort', { sessionKey: MAIN });
    await c.waitForRunEnd('stopped');
    expect(resolvedIds(c)).toEqual([entry.id]);
    expect(await list(c)).toEqual([]);
    await expect(resolve(c, entry.id, 'allow-once')).rejects.toMatchObject({ message: expect.stringMatching(/^approval expired or not found/) });
    expect(approvalPosts()).toHaveLength(0);
  });

  it('an answer Hermes refuses as stale drops the entry with a specific error', async () => {
    const c = await setup();
    const entry = await ask(c, 'stale');
    // Hermes answered 409 stale_generation (test/fixtures/hs-04-approvals-error-after-stop.json)
    h.fake.failNext('POST', '/v1/runs/:runId/approval', 409, { code: 'stale_generation' });
    await expect(resolve(c, entry.id, 'allow-once')).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
      message: 'approval expired or not found: Hermes refused the answer as stale: it is no longer waiting for this command',
    });
    expect(resolvedIds(c)).toEqual([entry.id]);
    expect(await list(c)).toEqual([]);
    // Never answerable twice: the same error, and nothing more goes to Hermes
    await expect(resolve(c, entry.id, 'deny')).rejects.toMatchObject({ message: expect.stringMatching(/stale/) });
    expect(approvalPosts()).toHaveLength(1);
    await c.request('chat.abort', { sessionKey: MAIN });
    await c.waitForRunEnd('stale');
  });

  it('a run Hermes no longer knows (404) drops the entry', async () => {
    const c = await setup();
    const entry = await ask(c, 'gone-run');
    h.fake.failNext('POST', '/v1/runs/:runId/approval', 404, { code: 'run_not_found' });
    await expect(resolve(c, entry.id, 'deny')).rejects.toMatchObject({ message: expect.stringMatching(/^approval expired or not found/) });
    expect(await list(c)).toEqual([]);
    await c.request('chat.abort', { sessionKey: MAIN });
    await c.waitForRunEnd('gone-run');
  });

  it('an answer that loses a race with another responder (200 already_resolved) is an error, not a success', async () => {
    const c = await setup();
    const entry = await ask(c, 'race');
    approvalsArea(h.fake).answeredElsewhere = 1;
    await expect(resolve(c, entry.id, 'allow-once')).rejects.toMatchObject({
      message: 'approval expired or not found: Hermes settled it (answered elsewhere, or its run was stopped)',
    });
    await c.waitForRunEnd('race');
    expect(h.fake.store.runs.get(hermesRunOf('race'))!.answers.map((a) => a.value)).toEqual(['deny']);
    expect(await list(c)).toEqual([]);
  });

  it('an approval answered in Hermes itself leaves on approval.settled', async () => {
    const c = await setup();
    const entry = await ask(c, 'elsewhere');
    const run = h.fake.store.runs.get(hermesRunOf('elsewhere'))!;
    const prompt = run.pending[0];
    expect(h.fake.store.answerControl(run.id, 'approval', { request_id: prompt.prompt_id, execution_generation: 1, choice: 'once' }).status).toBe(200);
    await c.waitFor(() => resolvedIds(c).includes(entry.id));
    expect(await list(c)).toEqual([]);
    await expect(resolve(c, entry.id, 'allow-once')).rejects.toMatchObject({ message: expect.stringMatching(/Hermes settled it/) });
    expect(approvalPosts()).toHaveLength(0);
    await c.waitForRunEnd('elsewhere');
  });
});

describe('answers from several places', () => {
  it('two tabs answering at once: one answer reaches Hermes, both tabs end in the same state', async () => {
    const a = await setup();
    const b = await h.client();
    const entry = await ask(a, 'two-tabs');
    await b.waitFor(() => requested(b).length === 1);
    h.fake.delayNext('POST', '/v1/runs/:runId/approval', 150);
    const first = resolve(a, entry.id, 'allow-once');
    // The first answer is on its way to Hermes when the other tab's arrive
    await until(() => approvalPosts().length === 1, 'the first answer to reach Hermes');
    const results = await Promise.allSettled([
      first,
      resolve(b, entry.id, 'allow-once'),
      resolve(b, entry.id, 'deny'),
    ]);
    expect(results[0]).toEqual({ status: 'fulfilled', value: { ok: true } });
    expect(results[1]).toEqual({ status: 'fulfilled', value: { ok: true } });
    expect(results[2].status).toBe('rejected');
    expect((results[2] as PromiseRejectedResult).reason).toMatchObject({ code: 'INVALID_REQUEST', message: 'approval already resolved (allow-once)' });
    expect(approvalPosts()).toHaveLength(1);
    await a.waitForRunEnd('two-tabs');
    for (const tab of [a, b]) {
      expect(resolvedIds(tab)).toEqual([entry.id]);
      expect(await list(tab)).toEqual([]);
    }
    // Later repeats: the same decision is a no-op success (as OpenClaw answers it), another one an error
    expect(await resolve(b, entry.id, 'allow-once')).toEqual({ ok: true });
    await expect(resolve(b, entry.id, 'allow-always')).rejects.toBeInstanceOf(RpcError);
    expect(approvalPosts()).toHaveLength(1);
  });

  it('an answer Hermes could not take (503) keeps the approval; a second try goes through', async () => {
    const c = await setup();
    const entry = await ask(c, 'retry');
    h.fake.failNext('POST', '/v1/runs/:runId/approval', 503, { code: 'storage_unavailable' });
    await expect(resolve(c, entry.id, 'allow-once')).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect((await list(c)).map((e) => e.id)).toEqual([entry.id]);
    expect(resolvedIds(c)).toEqual([]);
    expect(await resolve(c, entry.id, 'allow-once')).toEqual({ ok: true });
    await c.waitForRunEnd('retry');
    expect(approvalPosts()).toHaveLength(2);
  });

  it('Hermes being down keeps the approval answerable once it is back', async () => {
    const c = await setup();
    const entry = await ask(c, 'down');
    await h.fake.down();
    await expect(resolve(c, entry.id, 'deny')).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await h.fake.up();
    expect((await list(c)).map((e) => e.id)).toEqual([entry.id]);
    expect(await resolve(c, entry.id, 'deny')).toEqual({ ok: true });
    await c.waitForRunEnd('down', 10_000);
  });
});

describe('a sidecar restart', () => {
  it('keeps a pending approval under the same id, and the answer reaches Hermes', async () => {
    const c = await setup();
    const entry = await ask(c, 'restart');
    await h.restart();
    const next = await h.client();
    expect(await list(next)).toEqual([entry]);
    expect(await resolve(next, entry.id, 'allow-once')).toEqual({ ok: true });
    await next.waitForRunEnd('restart');
    expect(h.fake.store.runs.get(hermesRunOf('restart'))!.answers.map((a) => a.value)).toEqual(['once']);
  });

  it('drops an approval that was settled while the sidecar was down', async () => {
    const c = await setup();
    const entry = await ask(c, 'settled-while-down', [approvalStep(), { gate: 'after-restart' }, { complete: 'done' }]);
    const run = h.fake.store.runs.get(hermesRunOf('settled-while-down'))!;
    await h.sidecar.close();
    h.fake.store.answerControl(run.id, 'approval', { request_id: run.pending[0].prompt_id, execution_generation: 1, choice: 'deny' });
    await h.restart();
    const next = await h.client();
    await next.waitFor(() => approvalRegistry(h.sidecar.ctx)?.size === 0, 5_000, 'the settled approval to leave');
    expect(await list(next)).toEqual([]);
    await expect(resolve(next, entry.id, 'allow-once')).rejects.toMatchObject({ message: expect.stringMatching(/^approval expired or not found/) });
    h.fake.store.openGate('after-restart');
    await next.waitForRunEnd('settled-while-down');
  });

  it('drops an approval whose run was stopped while it was down, even when Hermes swept the stream', async () => {
    const c = await setup();
    const entry = await ask(c, 'stopped-while-down');
    const run = h.fake.store.runs.get(hermesRunOf('stopped-while-down'))!;
    await h.sidecar.close();
    h.fake.store.stop(run);
    await until(() => run.status === 'cancelled', 'the run to end');
    run.streamForgotten = true;
    await h.restart();
    const next = await h.client();
    await next.waitFor(() => approvalRegistry(h.sidecar.ctx)?.size === 0, 5_000, 'the approval of the ended run to leave');
    expect(await list(next)).toEqual([]);
    await expect(resolve(next, entry.id, 'allow-once')).rejects.toMatchObject({ message: expect.stringMatching(/^approval expired or not found/) });
    expect(approvalPosts()).toHaveLength(0);
  });

  it('rebuilds an approval raised while it was down', async () => {
    const c = await setup();
    script({ gate: 'raise' }, approvalStep(), { complete: 'done' });
    await c.request('chat.send', { sessionKey: MAIN, message: 'later', idempotencyKey: 'raised-while-down' });
    await c.waitFor(() => c.runKinds('raised-while-down').includes('chat:status'));
    const run = h.fake.store.runs.get(hermesRunOf('raised-while-down'))!;
    await h.sidecar.close();
    h.fake.store.openGate('raise');
    await until(() => run.pending.length === 1, 'the approval to be raised');
    await h.restart();
    const next = await h.client();
    await next.waitFor(() => requested(next).length === 1, 5_000, 'the approval raised while down');
    const [entry] = requested(next);
    expect(entry.request).toMatchObject({ runId: 'raised-while-down', sessionKey: MAIN });
    expect(await list(next)).toEqual([entry]);
    await resolve(next, entry.id, 'allow-once');
    await next.waitForRunEnd('raised-while-down');
  });
});

describe('a run whose event stream Hermes swept', () => {
  it('finds its approval in pending_controls, and the answer goes through', async () => {
    const c = await setup({ env: { HERMES_SIDECAR_APPROVALS_RECONCILE_MS: '1000' } });
    script({ forgetStream: true }, { delay: 50 }, approvalStep(), { complete: 'done' });
    await c.request('chat.send', { sessionKey: MAIN, message: 'swept', idempotencyKey: 'swept' });
    await c.waitFor(() => requested(c).length === 1, 5_000, 'the approval from pending_controls');
    const [entry] = requested(c);
    expect(entry.request).toMatchObject({ runId: 'swept', command: CAPTURED_PROMPT_FIELDS.command, allowedDecisions: ['allow-once', 'allow-always', 'deny'] });
    expect(await resolve(c, entry.id, 'allow-once')).toEqual({ ok: true });
    await c.waitForRunEnd('swept', 10_000);
    expect(await list(c)).toEqual([]);
  });
});

describe('the captured streams, event by event', () => {
  const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures');
  const captured = (name: string) => readFileSync(path.join(fixtures, name), 'utf8')
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown> & { event: string });

  /**
   * Feed a captured stream to the registry for a real run that hangs, and record after which event
   * the approval was pending.
   */
  async function replay(name: string): Promise<{ pendingAfter: string[]; leftAt: string | null }> {
    const c = await setup();
    script({ hang: true });
    await c.request('chat.send', { sessionKey: MAIN, message: name, idempotencyKey: name });
    await c.waitFor(() => h.sidecar.ctx.runs.activeRuns().length === 1);
    const ref = h.sidecar.ctx.runs.activeRuns()[0];
    const registry = approvalRegistry(h.sidecar.ctx)!;
    const pendingAfter: string[] = [];
    let leftAt: string | null = null;
    for (const event of captured(name)) {
      const before = registry.size;
      registry.onEvent(ref, event, false);
      if (registry.size > 0) pendingAfter.push(event.event);
      if (before > 0 && registry.size === 0) leftAt = event.event;
    }
    return { pendingAfter, leftAt };
  }

  it('once: pending from approval.request to approval.settled', async () => {
    expect(await replay('hs-04-approvals-once.sse')).toEqual({ pendingAfter: ['approval.request'], leftAt: 'approval.settled' });
  });

  it('deny: pending from approval.request to approval.settled', async () => {
    expect(await replay('hs-04-approvals-deny.sse')).toEqual({ pendingAfter: ['approval.request'], leftAt: 'approval.settled' });
  });

  it('nobody answers: leaves when the tool fails closed, long before the late approval.settled', async () => {
    expect(await replay('hs-04-approvals-nobody.sse')).toEqual({ pendingAfter: ['approval.request'], leftAt: 'tool.completed' });
  });

  it('stopped while pending: leaves when the stop ends the tool', async () => {
    expect(await replay('hs-04-approvals-stop-while-pending.sse')).toEqual({ pendingAfter: ['approval.request'], leftAt: 'tool.completed' });
  });

  it('the fake answers with the captured shape', async () => {
    const c = await setup();
    const entry = await ask(c, 'shape');
    const answered = await h.sidecar.ctx.hermes.runs.approval(hermesRunOf('shape'), {
      promptId: h.fake.store.runs.get(hermesRunOf('shape'))!.pending[0].prompt_id,
      executionGeneration: 1,
      choice: 'once',
    });
    const capture = JSON.parse(readFileSync(path.join(fixtures, 'hs-04-approvals-once-respond.json'), 'utf8')) as { request: { body: Record<string, unknown> }; response: { body: Record<string, unknown> } };
    expect(Object.keys(answered).sort()).toEqual(Object.keys(capture.response.body).sort());
    expect(answered.status).toBe(capture.response.body.status);
    expect(Object.keys(approvalPosts()[0].body as object).sort()).toEqual(Object.keys(capture.request.body).sort());
    await c.waitFor(() => resolvedIds(c).includes(entry.id));
    await c.waitForRunEnd('shape');
  });
});

describe('a status read that races the run', () => {
  it('does not bring back a prompt Hermes settled while the read was out, even while the run is settling', async () => {
    const c = await setup();
    const entry = await ask(c, 'race-end');
    const run = hermesRunOf('race-end');
    const registry = approvalRegistry(h.sidecar.ctx)!;
    // The status answer is built now (the prompt pending) and arrives late; the run's end is slow too
    h.fake.delayNext('GET', '/v1/runs/:runId', 300, { mode: 'after' });
    h.fake.delayNext('GET', '/api/sessions/:id/messages', 600);
    const read = registry.reconcileRun(run);
    await until(() => h.fake.requests.some((r) => r.method === 'GET' && r.path === `/v1/runs/${run}`), 'the status read');
    await resolve(c, entry.id, 'allow-once');
    await read;
    expect(h.sidecar.ctx.runs.activeRuns().some((r) => r.hermesRunId === run)).toBe(true);
    expect(registry.size).toBe(0);
    await c.waitForRunEnd('race-end');
    expect(requested(c)).toHaveLength(1);
    expect(await list(c)).toEqual([]);
  });

  it('does not drop a prompt raised after the read was sent', async () => {
    const c = await setup();
    script({ gate: 'raise-late' }, approvalStep(), { complete: 'done' });
    await c.request('chat.send', { sessionKey: MAIN, message: 'late', idempotencyKey: 'raised-late' });
    await c.waitFor(() => c.runKinds('raised-late').includes('chat:status'));
    const registry = approvalRegistry(h.sidecar.ctx)!;
    // The status answer is built before the prompt exists and arrives after its request event
    h.fake.delayNext('GET', '/v1/runs/:runId', 300, { mode: 'after' });
    const read = registry.reconcileRun(hermesRunOf('raised-late'));
    await until(() => h.fake.requests.some((r) => r.method === 'GET' && r.path === `/v1/runs/${hermesRunOf('raised-late')}`), 'the status read');
    h.fake.store.openGate('raise-late');
    await c.waitFor(() => requested(c).length === 1);
    await read;
    expect(registry.size).toBe(1);
    await resolve(c, requested(c)[0].id, 'deny');
    await c.waitForRunEnd('raised-late');
  });
});

describe('several tools in one run', () => {
  /** Feed synthetic events to the registry for a real run that hangs (no stream events of its own). */
  async function hangingRun(c: GatewayClient) {
    script({ hang: true });
    await c.request('chat.send', { sessionKey: MAIN, message: 'hang', idempotencyKey: 'many-tools' });
    await c.waitFor(() => h.sidecar.ctx.runs.activeRuns().length === 1);
    const ref = h.sidecar.ctx.runs.activeRuns()[0];
    const registry = approvalRegistry(h.sidecar.ctx)!;
    const feed = (event: Record<string, unknown>) => registry.onEvent(ref, { run_id: ref.hermesRunId, ...event } as never, false);
    return { ref, registry, feed };
  }

  it('keeps the approval while another tool finishes, and drops it when the last candidate fails', async () => {
    const c = await setup();
    const { registry, feed } = await hangingRun(c);
    feed({ event: 'tool.started', tool_call_id: 'call_a' });
    feed({ event: 'tool.started', tool_call_id: 'call_b' });
    feed({ event: 'approval.request', kind: 'approval', prompt_id: 'p1', execution_generation: 1, command: 'rm -r x', description: 'recursive delete', choices: ['once', 'deny', 'session', 'always'] });
    await c.waitFor(() => requested(c).length === 1);
    feed({ event: 'tool.completed', tool_call_id: 'call_a', error: false });
    expect(registry.size).toBe(1);
    feed({ event: 'tool.completed', tool_call_id: 'call_b', error: true });
    expect(registry.size).toBe(0);
    await c.waitFor(() => resolvedIds(c).length === 1);
    await c.request('chat.abort', { sessionKey: MAIN });
    await c.waitForRunEnd('many-tools');
  });

  it('asks Hermes when a tool fails and it is not clear whose prompt it was', async () => {
    const c = await setup();
    const { registry, feed } = await hangingRun(c);
    feed({ event: 'approval.request', kind: 'approval', prompt_id: 'p2', execution_generation: 1, command: 'rm -r y', choices: ['once', 'deny'] });
    feed({ event: 'tool.completed', error: true });
    // The fake's run lists no such prompt in pending_controls: Hermes is not waiting for it
    await c.waitFor(() => registry.size === 0, 5_000, 'the check against pending_controls');
    expect(h.fake.requests.some((r) => r.method === 'GET' && r.path === `/v1/runs/${hermesRunOf('many-tools')}`)).toBe(true);
    await c.request('chat.abort', { sessionKey: MAIN });
    await c.waitForRunEnd('many-tools');
  });

  it('ignores a prompt without an id or generation, a clarify prompt, and caps prompts per run', async () => {
    const c = await setup();
    const { registry, feed } = await hangingRun(c);
    feed({ event: 'approval.request', kind: 'approval', execution_generation: 1, command: 'no id' });
    feed({ event: 'approval.request', kind: 'approval', prompt_id: 'p3', command: 'no generation' });
    feed({ event: 'approval.request', kind: 'clarify', prompt_id: 'p4', execution_generation: 1, question: 'which?' });
    expect(registry.size).toBe(0);
    for (let i = 0; i < LIMITS.maxPerRun + 5; i++) feed({ event: 'approval.request', kind: 'approval', prompt_id: `cap-${i}`, execution_generation: 1, command: `echo ${i}` });
    expect(registry.size).toBe(LIMITS.maxPerRun);
    // A settled prompt is never added again, even by a later request event for it
    feed({ event: 'approval.settled', prompt_id: 'cap-0', execution_generation: 1 });
    feed({ event: 'approval.request', kind: 'approval', prompt_id: 'cap-0', execution_generation: 1, command: 'echo 0' });
    expect(registry.size).toBe(LIMITS.maxPerRun - 1);
    await c.request('chat.abort', { sessionKey: MAIN });
    await c.waitForRunEnd('many-tools');
    expect(registry.size).toBe(0);
  });
});

describe('params and scopes', () => {
  it('refuses malformed answers and names an unknown approval as OpenClaw does', async () => {
    const c = await setup();
    const bad = async (params: Record<string, unknown>, message: RegExp) => {
      await expect(c.request('exec.approval.resolve', params)).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringMatching(message) });
    };
    await bad({ decision: 'deny' }, /id is required/);
    await bad({ id: 'x', decision: 'approve' }, /invalid decision/);
    await bad({ id: 'x', decision: 'deny', extra: 1 }, /unexpected property extra/);
    await bad({ id: 'x', decision: 'allow-always', grantExpiresInDays: 7 }, /grantExpiresInDays is not supported/);
    await bad({ id: 'x', decision: 'deny', reviewer: 'me' }, /reviewer must be an object/);
    await bad({ id: 'x'.repeat(LIMITS.maxIdChars + 1), decision: 'deny' }, /longer than/);
    await bad({ id: 'hermes-0123', decision: 'deny' }, /^approval expired or not found$/);
    expect(approvalPosts()).toHaveLength(0);
    expect(await list(c)).toEqual([]);
  });

  it('needs the approvals scope, and sends approval events only to connections that hold it', async () => {
    const approver = await setup();
    const reader = await h.client({ scopes: ['operator.read', 'operator.write'] });
    await expect(reader.request('exec.approval.list', {})).rejects.toBeInstanceOf(RpcError);
    const entry = await ask(approver, 'scoped');
    await resolve(approver, entry.id, 'deny');
    await approver.waitForRunEnd('scoped');
    await reader.waitForRunEnd('scoped');
    expect(named(reader, 'exec.approval.requested')).toEqual([]);
    expect(named(reader, 'exec.approval.resolved')).toEqual([]);
  });

  it('advertises the methods and events in hello-ok', async () => {
    const c = await setup();
    const features = (c.hello as { features: { methods: string[]; events: string[] } }).features;
    expect(features.methods).toEqual(expect.arrayContaining(['exec.approval.list', 'exec.approval.resolve']));
    expect(features.events).toEqual(expect.arrayContaining(['exec.approval.requested', 'exec.approval.resolved']));
  });
});
