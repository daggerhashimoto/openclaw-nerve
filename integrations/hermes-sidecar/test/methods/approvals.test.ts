/**
 * Approvals end to end (HS-04): a protocol client, the sidecar, and a fake Hermes whose approval
 * prompts follow the captures in test/fixtures/hs-04-* (Hermes v1.0.0 at commit 2e0157dd,
 * 2026-12-09).
 *
 * Every list answer and every `exec.approval.requested` payload is read with Nerve's own reader
 * (`normalizeApproval` / `normalizeApprovalList`, src/features/attention/execApprovals.ts), and
 * the tests check what that reader makes of it: a field Nerve reads differently fails here.
 *
 * Nothing here relies on being the only reader of a Hermes route: other cards read run status too,
 * so a status read is held by wrapping the sidecar's own call (`heldRead`), not by a one-shot delay
 * on the fake's route, and a tab that connects after a restart reads the list rather than waiting
 * for an event that may have gone out before it was there.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { normalizeApproval, normalizeApprovalList, type ExecApproval } from '@/features/attention/execApprovals';
import type { HermesMessagesPage } from '../../src/hermes/types.js';
import { approvalRegistry, LIMITS, warningText } from '../../src/methods/approvals.js';
import { approvalStep, approvalsArea, CAPTURED_PROMPT_FIELDS } from '../fake-hermes/approvals.js';
import { FAKE_API_KEY, type Step } from '../fake-hermes/index.js';
import { RpcError, sleep, startHarness, TEST_TOKEN, type Frame, type GatewayClient, type Harness, type HarnessOptions } from '../helpers/harness.js';
import { expectValidPayload } from '../helpers/schema.js';

const MAIN = 'agent:hermes:main';
const ALL = ['allow-once', 'allow-always', 'deny'] as const;
/** What Nerve shows under the command by default: Hermes' description and what Allow always does. */
const WARNING = warningText(CAPTURED_PROMPT_FIELDS.description, ALL, 'session');

/** An approval as a frame carried it (`raw`), and as Nerve's reader makes it. */
type Seen = ExecApproval & { raw: Record<string, unknown> & { request: Record<string, unknown> } };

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

/** Nerve's reader on one entry; it must take it. */
function seen(raw: unknown): Seen {
  const approval = normalizeApproval(raw);
  if (!approval) throw new Error(`Nerve's reader refused ${JSON.stringify(raw).slice(0, 200)}`);
  return { ...approval, raw: raw as Seen['raw'] };
}

const approvalPosts = () => h.fake.requests.filter((r) => r.method === 'POST' && /^\/v1\/runs\/[^/]+\/approval$/.test(r.path));
const named = (c: GatewayClient, event: string): Frame[] => c.events.filter((e) => e.event === event);
const requested = (c: GatewayClient) => named(c, 'exec.approval.requested').map((e) => seen(e.payload));
/** The ids of `exec.approval.resolved`, as Nerve reads them (a non-empty `id`). */
const resolvedIds = (c: GatewayClient) => named(c, 'exec.approval.resolved').map((e) => {
  const id = (e.payload as { id?: unknown }).id;
  if (typeof id !== 'string' || !id.trim()) throw new Error('exec.approval.resolved without an id');
  return id;
});
const resolve = (c: GatewayClient, id: string, decision: string) => c.request('exec.approval.resolve', { id, decision });
const hermesRunOf = (runId: string) => h.sidecar.ctx.state.send(runId)!.hermesRunId!;

/** `exec.approval.list`, read with Nerve's list reader, which must keep every entry. */
async function list(c: GatewayClient): Promise<Seen[]> {
  const raw = await c.request('exec.approval.list', {});
  if (!Array.isArray(raw)) throw new Error('exec.approval.list did not answer a list');
  expect(normalizeApprovalList(raw).map((a) => a.id)).toEqual(raw.map((e: { id: string }) => e.id));
  return raw.map(seen);
}

async function until(test: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

/** Read the list until `test` holds (a tab that connected after the event went out). */
async function listUntil(c: GatewayClient, test: (entries: Seen[]) => boolean, what: string, timeoutMs = 5_000): Promise<Seen[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const entries = await list(c);
    if (test(entries)) return entries;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

/** Send a turn that asks for approval and wait for the request. */
async function ask(c: GatewayClient, runId: string, steps: Step[] = [approvalStep(), { complete: 'done' }], sessionKey = MAIN): Promise<Seen> {
  const before = named(c, 'exec.approval.requested').length;
  script(...steps);
  await c.request('chat.send', { sessionKey, message: `run it (${runId})`, idempotencyKey: runId });
  await c.waitFor(() => named(c, 'exec.approval.requested').length > before, 5_000, `approval request of ${runId}`);
  return requested(c)[before];
}

/** The request and its presentation validate against the published definitions (the entry itself has none). */
function expectSchemaValid(entry: Seen): void {
  const { allowedDecisions, ...request } = entry.raw.request;
  expectValidPayload('approvals', 'ExecApprovalRequestParams', request);
  expectValidPayload('approvals', 'ExecApprovalPresentation', {
    kind: 'exec',
    commandText: request.command,
    warningText: request.warningText ?? null,
    agentId: request.agentId,
    allowedDecisions,
  });
}

/**
 * Hold one status read of the approvals registry: Hermes answers with the run as it is now, and the
 * answer reaches the registry on `release()`. The registry's own call is wrapped, so a read another
 * card makes of the same route is neither held nor taken for it.
 */
async function heldRead(hermesRunId: string): Promise<{ read: Promise<void>; release: () => void }> {
  const registry = approvalRegistry(h.sidecar.ctx)!;
  const api = h.sidecar.ctx.hermes.runs;
  const original = api.status;
  for (let attempt = 0; attempt < 50; attempt++) {
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const held: { answer: Promise<unknown> | null } = { answer: null };
    api.status = (id: string) => {
      api.status = original;
      const answer = original.call(api, id);
      held.answer = answer;
      return answer.then(async (status) => {
        await gate;
        return status;
      });
    };
    // reconcileRun calls Hermes at once, unless a read of that run is already out
    const read = registry.reconcileRun(hermesRunId);
    api.status = original;
    if (held.answer) {
      await held.answer;
      return { read, release };
    }
    release();
    await read;
  }
  throw new Error('could not hold a status read');
}

/** Hold every transcript read until `release()` (a run's end then waits in its read-back). */
function holdTranscriptReads(): () => void {
  const api = h.sidecar.ctx.hermes.sessions;
  const original = api.messages;
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  api.messages = async (...args: Parameters<typeof original>): Promise<HermesMessagesPage> => {
    await gate;
    return original.apply(api, args);
  };
  return () => {
    api.messages = original;
    release();
  };
}

describe('an approval Hermes asks for', () => {
  it('shows once, with the command and its description, in the session of the run', async () => {
    const c = await setup();
    const entry = await ask(c, 'ask-1');
    // What Nerve's reader makes of it: the board shows these
    expect(entry).toMatchObject({
      command: CAPTURED_PROMPT_FIELDS.command,
      preview: undefined,
      warning: WARNING,
      agentId: 'hermes',
      sessionKey: MAIN,
      decisions: [...ALL],
    });
    expect(WARNING).toMatch(/^recursive delete\. Allow always lets .* for the rest of this Hermes session only\.$/);
    expect(entry.id).toMatch(/^hermes-[0-9a-f]{32}$/);
    expect(entry.raw).toMatchObject({ approvalKind: 'exec', request: { runId: 'ask-1' } });
    expect(entry.raw.request).not.toHaveProperty('unavailableDecisions');
    expect(Math.abs(entry.createdAt - Date.now())).toBeLessThan(5_000);
    // Hermes' default approvals.timeout, as the setting's default says
    expect(entry.expiresAt).toBe(entry.createdAt + 300_000);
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
    expect(entry.sessionKey).toBe(key);
    await resolve(c, entry.id, 'allow-once');
    await c.waitForRunEnd('ask-other');
  });

  it('offers only what Hermes offers for the prompt', async () => {
    const c = await setup();
    const entry = await ask(c, 'ask-narrow', [approvalStep({ fields: { choices: ['once', 'deny'] } }), { complete: 'done' }]);
    expect(entry.decisions).toEqual(['allow-once', 'deny']);
    // No Allow always: no note about it either
    expect(entry.warning).toBe(CAPTURED_PROMPT_FIELDS.description);
    expect(entry.raw.request.unavailableDecisions).toEqual(['allow-always']);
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
    expect(entry.decisions).toEqual([...ALL]);
    // Nerve shows what this Allow always does: a permanent allow-list entry
    expect(entry.warning).toBe(warningText(CAPTURED_PROMPT_FIELDS.description, ALL, 'always'));
    expect(entry.warning).toMatch(/permanent allow-list \(command_allowlist in its config\.yaml\)/);
    await resolve(c, entry.id, 'allow-always');
    await c.waitForRunEnd('d-always');
    expect((approvalPosts()[0].body as { choice: string }).choice).toBe('always');
    expect(approvalsArea(h.fake).allowlist).toEqual([CAPTURED_PROMPT_FIELDS.description]);
  });

  it('offers allow-always nowhere when it is off', async () => {
    const c = await setup({ env: { HERMES_SIDECAR_APPROVALS_ALLOW_ALWAYS: 'off' } });
    const entry = await ask(c, 'd-off');
    expect(entry.decisions).toEqual(['allow-once', 'deny']);
    expect(entry.warning).toBe(CAPTURED_PROMPT_FIELDS.description);
    await expect(resolve(c, entry.id, 'allow-always')).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(approvalPosts()).toHaveLength(0);
    await resolve(c, entry.id, 'allow-once');
    await c.waitForRunEnd('d-off');
  });

  it('refuses a setting it does not know, naming the variable only', async () => {
    await expect(startHarness({ env: { HERMES_SIDECAR_APPROVALS_ALLOW_ALWAYS: 'forever' } })).rejects.toThrow(/HERMES_SIDECAR_APPROVALS_ALLOW_ALWAYS must be one of session, always, off/);
  });
});

describe('the deadline Nerve shows', () => {
  it('is HERMES_SIDECAR_APPROVALS_TIMEOUT_S from when Hermes asked', async () => {
    const c = await setup({ env: { HERMES_SIDECAR_APPROVALS_TIMEOUT_S: '60' } });
    const entry = await ask(c, 'deadline-60');
    expect(entry.expiresAt).toBe(entry.createdAt + 60_000);
    expect((await list(c))[0].expiresAt).toBe(entry.expiresAt);
    await resolve(c, entry.id, 'deny');
    await c.waitForRunEnd('deadline-60');
  });

  it('is left out when the setting is 0, and an out-of-range value is refused naming only the variable', async () => {
    const c = await setup({ env: { HERMES_SIDECAR_APPROVALS_TIMEOUT_S: '0' } });
    const entry = await ask(c, 'deadline-none');
    expect(entry.expiresAt).toBeUndefined();
    expect(entry.raw).not.toHaveProperty('expiresAtMs');
    await resolve(c, entry.id, 'deny');
    await c.waitForRunEnd('deadline-none');
    await h.close();
    await expect(startHarness({ env: { HERMES_SIDECAR_APPROVALS_TIMEOUT_S: '-5' } })).rejects.toThrow(/HERMES_SIDECAR_APPROVALS_TIMEOUT_S must be an integer from 0 to 31536000/);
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

  it('a competing answer Hermes would refuse does not settle the prompt: ours goes through', async () => {
    const c = await setup();
    const entry = await ask(c, 'race-refused', [approvalStep({ fields: { choices: ['once', 'deny'] } }), { complete: 'done' }]);
    // The other responder sends a choice this prompt does not offer: Hermes refuses it (400)
    Object.assign(approvalsArea(h.fake), { answeredElsewhere: 1, elsewhereChoice: 'session' });
    expect(await resolve(c, entry.id, 'allow-once')).toEqual({ ok: true });
    await c.waitForRunEnd('race-refused');
    expect(h.fake.store.runs.get(hermesRunOf('race-refused'))!.answers.map((a) => a.value)).toEqual(['once']);
    expect(named(c, 'exec.approval.resolved').map((e) => e.payload)).toEqual([{ id: entry.id, decision: 'allow-once', ts: expect.any(Number) }]);
  });

  it('a competing always answer that wins is recorded as Hermes records it, and ours is told it lost', async () => {
    const c = await setup();
    const entry = await ask(c, 'race-always');
    Object.assign(approvalsArea(h.fake), { answeredElsewhere: 1, elsewhereChoice: 'always' });
    await expect(resolve(c, entry.id, 'allow-once')).rejects.toMatchObject({ message: expect.stringMatching(/Hermes settled it/) });
    await c.waitForRunEnd('race-always');
    expect(h.fake.store.runs.get(hermesRunOf('race-always'))!.answers.map((a) => a.value)).toEqual(['always']);
    expect(approvalsArea(h.fake).allowlist).toEqual([CAPTURED_PROMPT_FIELDS.description]);
  });

  it('one tab\'s list does not stop the event that tells the other tabs', async () => {
    const a = await setup();
    const b = await h.client();
    script({ hang: true });
    await a.request('chat.send', { sessionKey: MAIN, message: 'hang', idempotencyKey: 'listed-first' });
    await a.waitFor(() => h.sidecar.ctx.runs.activeRuns().length === 1);
    const [ref] = h.sidecar.ctx.runs.activeRuns();
    const registry = approvalRegistry(h.sidecar.ctx)!;
    // Rebuilt by a replay: held, not announced yet
    registry.onEvent(ref, { event: 'approval.request', run_id: ref.hermesRunId, kind: 'approval', prompt_id: 'p-listed', execution_generation: 1, command: 'rm -r x', description: 'recursive delete', choices: ['once', 'deny', 'session', 'always'] }, true);
    // Tab A reads the list first
    const [listed] = await list(a);
    expect(named(b, 'exec.approval.requested')).toEqual([]);
    // The run is live again: every tab is told, B included
    registry.onEvent(ref, { event: 'tool.started', run_id: ref.hermesRunId, tool_call_id: 'call_live' }, false);
    await b.waitFor(() => named(b, 'exec.approval.requested').length === 1, 5_000, 'the event for tab B');
    expect(requested(b)[0].id).toBe(listed.id);
    await a.request('chat.abort', { sessionKey: MAIN });
    await a.waitForRunEnd('listed-first');
    // Each socket is read on its own: wait for B's own event before looking at it
    await b.waitFor(() => resolvedIds(b).includes(listed.id), 5_000, 'the resolved event for tab B');
    for (const tab of [a, b]) expect(resolvedIds(tab)).toEqual([listed.id]);
  });

  it('a tool end taken for the asking tool\'s while Hermes still waits: the next read of pending_controls brings it back', async () => {
    const c = await setup();
    const entry = await ask(c, 'wrong-guess');
    const registry = approvalRegistry(h.sidecar.ctx)!;
    const [ref] = h.sidecar.ctx.runs.activeRuns();
    const [asking] = registry.get(entry.id)!.toolCallIds;
    expect(asking).toMatch(/^call_/);
    // A failed end for the tool the registry thinks asked, while the prompt is still pending in Hermes
    registry.onEvent(ref, { event: 'tool.completed', run_id: ref.hermesRunId, tool_call_id: asking, error: true }, false);
    await c.waitFor(() => resolvedIds(c).includes(entry.id));
    expect(registry.size).toBe(0);
    await registry.reconcileRun(ref.hermesRunId);
    await c.waitFor(() => named(c, 'exec.approval.requested').length === 2, 5_000, 'the approval to come back');
    expect(requested(c)[1]).toMatchObject({ id: entry.id, command: CAPTURED_PROMPT_FIELDS.command, decisions: [...ALL] });
    expect((await list(c)).map((e) => e.id)).toEqual([entry.id]);
    expect(await resolve(c, entry.id, 'allow-once')).toEqual({ ok: true });
    await c.waitForRunEnd('wrong-guess');
    expect(h.fake.store.runs.get(hermesRunOf('wrong-guess'))!.answers.map((a) => a.value)).toEqual(['once']);
  });
});

describe('a settle and our answer that cross', () => {
  it('Hermes settles on the stream before it answers our POST: the tabs hear it once, with the decision', async () => {
    const c = await setup();
    const entry = await ask(c, 'settle-first');
    // Hermes publishes the settle, then answers the POST (session_pending_controls.py:110-112): the
    // fake takes the answer now (settling the prompt on the stream) and holds its body until released
    const held = h.fake.holdNext('POST', '/v1/runs/:runId/approval', { mode: 'after' });
    let answer: Promise<unknown> | null = null;
    try {
      answer = resolve(c, entry.id, 'allow-once');
      await held.reached;
      // The settle is on the stream; the sidecar has read it once the registry holds it back
      await until(() => !approvalRegistry(h.sidecar.ctx)!.list().some((e) => e.id === entry.id), 'the settle to be read');
      // Meanwhile the approval is not listed, and nothing was said yet
      expect(await list(c)).toEqual([]);
      expect(named(c, 'exec.approval.resolved')).toEqual([]);
    } finally {
      held.release();
    }
    expect(await answer).toEqual({ ok: true });
    await c.waitForRunEnd('settle-first');
    expect(named(c, 'exec.approval.resolved').map((e) => e.payload)).toEqual([{ id: entry.id, decision: 'allow-once', ts: expect.any(Number) }]);
    // A repeat of the same decision is the same success
    expect(await resolve(c, entry.id, 'allow-once')).toEqual({ ok: true });
  });

  it('another responder settles it while our answer is out: once, without a decision, and our answer says why', async () => {
    const c = await setup();
    const entry = await ask(c, 'crossed');
    // Our POST is held before Hermes looks at it; the other answer lands first
    const held = h.fake.holdNext('POST', '/v1/runs/:runId/approval');
    const run = h.fake.store.runs.get(hermesRunOf('crossed'))!;
    let answer: Promise<unknown> | null = null;
    try {
      answer = resolve(c, entry.id, 'allow-once');
      await held.reached;
      expect(h.fake.store.answerControl(run.id, 'approval', { request_id: run.pending[0].prompt_id, execution_generation: 1, choice: 'deny' }).status).toBe(200);
      // The sidecar has read the other answer's settle before ours goes on
      await until(() => !approvalRegistry(h.sidecar.ctx)!.list().some((e) => e.id === entry.id), 'the settle to be read');
    } finally {
      held.release();
    }
    await expect(answer).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
      message: 'approval expired or not found: Hermes settled it (answered elsewhere, or its run was stopped)',
    });
    await c.waitForRunEnd('crossed');
    expect(run.answers.map((a) => a.value)).toEqual(['deny']);
    expect(named(c, 'exec.approval.resolved').map((e) => e.payload)).toEqual([{ id: entry.id, ts: expect.any(Number) }]);
    expect(await list(c)).toEqual([]);
  });

  it('the run is stopped while our answer is out: once, without a decision, and the entry does not linger', async () => {
    const c = await setup();
    const entry = await ask(c, 'stopped-mid-answer');
    const held = h.fake.holdNext('POST', '/v1/runs/:runId/approval');
    let answer: Promise<unknown> | null = null;
    try {
      answer = resolve(c, entry.id, 'allow-once');
      await held.reached;
      await c.request('chat.abort', { sessionKey: MAIN });
      // The stop's events are read before our answer goes on
      await until(() => !approvalRegistry(h.sidecar.ctx)!.list().some((e) => e.id === entry.id), 'the stop to be read');
    } finally {
      held.release();
    }
    await expect(answer).rejects.toMatchObject({ message: expect.stringMatching(/^approval expired or not found: Hermes stopped waiting for it/) });
    await c.waitForRunEnd('stopped-mid-answer');
    expect(h.fake.store.runs.get(hermesRunOf('stopped-mid-answer'))!.answers).toEqual([]);
    expect(named(c, 'exec.approval.resolved').map((e) => e.payload)).toEqual([{ id: entry.id, ts: expect.any(Number) }]);
    expect(await list(c)).toEqual([]);
    expect(approvalRegistry(h.sidecar.ctx)!.size).toBe(0);
  });
});

describe('answers from several places', () => {
  it('two tabs answering at once: one answer reaches Hermes, both tabs end in the same state', async () => {
    const a = await setup();
    const b = await h.client();
    const entry = await ask(a, 'two-tabs');
    await b.waitFor(() => requested(b).length === 1);
    const held = h.fake.holdNext('POST', '/v1/runs/:runId/approval');
    let answers: Array<Promise<unknown>> = [];
    try {
      const first = resolve(a, entry.id, 'allow-once');
      // The first answer is on its way to Hermes when the other tab's arrive
      await held.reached;
      answers = [first, resolve(b, entry.id, 'allow-once'), resolve(b, entry.id, 'deny')];
      // A request after them on the same socket: once it is answered, the sidecar has taken both
      expect((await list(b)).map((e) => e.id)).toEqual([entry.id]);
    } finally {
      held.release();
    }
    const results = await Promise.allSettled(answers);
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

  it('rebuilds an approval raised while it was down; a tab that connects after the restart finds it in the list', async () => {
    const c = await setup();
    script({ gate: 'raise' }, approvalStep(), { complete: 'done' });
    await c.request('chat.send', { sessionKey: MAIN, message: 'later', idempotencyKey: 'raised-while-down' });
    await c.waitFor(() => c.runKinds('raised-while-down').includes('chat:status'));
    const run = h.fake.store.runs.get(hermesRunOf('raised-while-down'))!;
    await h.sidecar.close();
    h.fake.store.openGate('raise');
    await until(() => run.pending.length === 1, 'the approval to be raised');
    await h.restart();
    // The restarted sidecar may announce it before this tab is connected (events are not kept for
    // tabs to come); Nerve reads the list when it connects, and so does this test
    const next = await h.client();
    const [entry] = await listUntil(next, (entries) => entries.length === 1, 'the approval raised while down');
    expect(entry).toMatchObject({ sessionKey: MAIN, command: CAPTURED_PROMPT_FIELDS.command, warning: WARNING });
    expect(entry.raw.request).toMatchObject({ runId: 'raised-while-down' });
    expect(await resolve(next, entry.id, 'allow-once')).toEqual({ ok: true });
    await next.waitForRunEnd('raised-while-down');
    expect(run.answers.map((a) => a.value)).toEqual(['once']);
  });

  it('tells a tab connected after the restart of an approval raised then', async () => {
    const c = await setup();
    script({ gate: 'raise-after' }, approvalStep(), { complete: 'done' });
    await c.request('chat.send', { sessionKey: MAIN, message: 'later', idempotencyKey: 'raised-after-restart' });
    await c.waitFor(() => c.runKinds('raised-after-restart').includes('chat:status'));
    await h.restart();
    const next = await h.client();
    h.fake.store.openGate('raise-after');
    await next.waitFor(() => named(next, 'exec.approval.requested').length === 1, 5_000, 'the approval raised after the restart');
    const [entry] = requested(next);
    expect(entry).toMatchObject({ sessionKey: MAIN, decisions: [...ALL] });
    expect(await list(next)).toEqual([entry]);
    await resolve(next, entry.id, 'deny');
    await next.waitForRunEnd('raised-after-restart');
  });

  it('keeps an approval whose run id has a space across a restart, even when the stream cannot be replayed', async () => {
    const c = await setup();
    const entry = await ask(c, 'release prep');
    const run = h.fake.store.runs.get(hermesRunOf('release prep'))!;
    await h.sidecar.close();
    // No replay to rebuild it from: only what the sidecar kept (and pending_controls) can
    run.streamForgotten = true;
    await h.restart();
    const next = await h.client();
    const [kept] = await listUntil(next, (entries) => entries.length === 1, 'the kept approval');
    // The same entry, from when Hermes asked: not one rebuilt from a later read
    expect(kept).toEqual(entry);
    expect(kept.raw.request.runId).toBe('release prep');
    expect(await resolve(next, entry.id, 'allow-once')).toEqual({ ok: true });
    await until(() => run.answers.length === 1, 'the answer to reach Hermes');
    expect(run.answers.map((a) => a.value)).toEqual(['once']);
  });
});

describe('a run whose event stream Hermes swept', () => {
  it('finds its approval in pending_controls, and the answer goes through', async () => {
    const c = await setup({ env: { HERMES_SIDECAR_APPROVALS_RECONCILE_MS: '1000' } });
    script({ forgetStream: true }, { delay: 50 }, approvalStep(), { complete: 'done' });
    await c.request('chat.send', { sessionKey: MAIN, message: 'swept', idempotencyKey: 'swept' });
    await c.waitFor(() => named(c, 'exec.approval.requested').length === 1, 5_000, 'the approval from pending_controls');
    const [entry] = requested(c);
    expect(entry).toMatchObject({ command: CAPTURED_PROMPT_FIELDS.command, warning: WARNING, decisions: [...ALL] });
    expect(entry.raw.request.runId).toBe('swept');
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
  it('does not bring back a prompt Hermes settled while the read was out, the run still going', async () => {
    const c = await setup();
    const entry = await ask(c, 'race-settled', [approvalStep(), { gate: 'race-settled-go' }, { complete: 'done' }]);
    const run = hermesRunOf('race-settled');
    const registry = approvalRegistry(h.sidecar.ctx)!;
    // The answer to this read lists the prompt (taken now) and arrives after the answer settled it
    const { read, release } = await heldRead(run);
    await resolve(c, entry.id, 'allow-once');
    await c.waitFor(() => resolvedIds(c).includes(entry.id));
    release();
    await read;
    expect(h.sidecar.ctx.runs.activeRuns().some((r) => r.hermesRunId === run)).toBe(true);
    expect(registry.size).toBe(0);
    expect(named(c, 'exec.approval.requested')).toHaveLength(1);
    h.fake.store.openGate('race-settled-go');
    await c.waitForRunEnd('race-settled');
  });

  it('does not bring back a prompt of a run that ended while the read was out, while the run is still settling', async () => {
    const c = await setup();
    const entry = await ask(c, 'race-end');
    const run = hermesRunOf('race-end');
    const registry = approvalRegistry(h.sidecar.ctx)!;
    const { read, release } = await heldRead(run);
    // Registered after the registry's: when it hears the end, the registry has heard it too
    let ended = false;
    const off = h.sidecar.ctx.runs.onEvent((ref, event) => {
      if (ref.hermesRunId === run && event.event === 'run.completed') ended = true;
    });
    // The run's read-back waits, so the run manager still lists the run as active
    const releaseTranscript = holdTranscriptReads();
    try {
      await resolve(c, entry.id, 'allow-once');
      await until(() => ended, 'the run to end');
      expect(h.sidecar.ctx.runs.activeRuns().some((r) => r.hermesRunId === run)).toBe(true);
      release();
      await read;
      expect(registry.size).toBe(0);
      expect(named(c, 'exec.approval.requested')).toHaveLength(1);
    } finally {
      off();
      releaseTranscript();
    }
    await c.waitForRunEnd('race-end');
    expect(await list(c)).toEqual([]);
  });

  it('does not drop a prompt raised after the read was sent', async () => {
    const c = await setup();
    script({ gate: 'raise-late' }, approvalStep(), { complete: 'done' });
    await c.request('chat.send', { sessionKey: MAIN, message: 'late', idempotencyKey: 'raised-late' });
    await c.waitFor(() => c.runKinds('raised-late').includes('chat:status'));
    const registry = approvalRegistry(h.sidecar.ctx)!;
    // The answer to this read is taken before the prompt exists and arrives after its request event
    const { read, release } = await heldRead(hermesRunOf('raised-late'));
    h.fake.store.openGate('raise-late');
    await c.waitFor(() => named(c, 'exec.approval.requested').length === 1);
    release();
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

describe('the sidecar\'s own secrets and the size of the list', () => {
  it('the Hermes key and the sidecar token never reach a tab or the state file, even in a command Hermes did not redact', async () => {
    const c = await setup();
    const command = `curl -H "Authorization: Bearer ${FAKE_API_KEY}" "http://127.0.0.1:1/?t=${TEST_TOKEN}"`;
    const entry = await ask(c, 'secrets', [approvalStep({ fields: { command, description: `uses ${TEST_TOKEN}` } }), { complete: 'done' }]);
    expect(entry.command).toBe('curl -H "Authorization: Bearer [redacted]" "http://127.0.0.1:1/?t=[redacted]"');
    expect(entry.warning).toMatch(/^uses \[redacted\]\. Allow always/);
    const approvalFrames = c.events.filter((e) => String(e.event).startsWith('exec.approval.'));
    const listed = await list(c);
    for (const text of [JSON.stringify(approvalFrames), JSON.stringify(listed.map((e) => e.raw))]) {
      expect(text).not.toContain(FAKE_API_KEY);
      expect(text).not.toContain(TEST_TOKEN);
    }
    await h.sidecar.ctx.state.flush();
    const file = readFileSync(path.join(h.stateDir, 'state.json'), 'utf8');
    expect(file).toContain('Bearer [redacted]');
    expect(file).not.toContain(FAKE_API_KEY);
    expect(file).not.toContain(TEST_TOKEN);
    await resolve(c, entry.id, 'deny');
    await c.waitForRunEnd('secrets');
  });

  it('a list of the longest commands stays within the send budget and keeps the socket open', async () => {
    const c = await setup({ seed: (fake) => { fake.store.createSession({ id: 'big_a' }); fake.store.createSession({ id: 'big_b' }); } });
    const keys = [MAIN, 'agent:hermes:direct:big_a', 'agent:hermes:direct:big_b'];
    for (const [i, key] of keys.entries()) {
      script({ hang: true });
      await c.request('chat.send', { sessionKey: key, message: 'hang', idempotencyKey: `big-${i}` });
    }
    await c.waitFor(() => h.sidecar.ctx.runs.activeRuns().length === keys.length);
    const registry = approvalRegistry(h.sidecar.ctx)!;
    // Three-byte characters at the command cap: whole, 96 of these are past a socket's 16 MiB budget
    const command = '\u6f22'.repeat(LIMITS.maxCommandChars);
    for (const ref of h.sidecar.ctx.runs.activeRuns()) {
      for (let i = 0; i < LIMITS.maxPerRun; i++) {
        // Added as a replay would add them: silently, so the test is about the list answer alone
        registry.onEvent(ref, { event: 'approval.request', run_id: ref.hermesRunId, kind: 'approval', prompt_id: `big-${i}`, execution_generation: 1, command, description: 'recursive delete', choices: ['once', 'deny', 'session', 'always'] }, true);
      }
    }
    expect(registry.size).toBe(keys.length * LIMITS.maxPerRun);
    const raw = await c.request('exec.approval.list', {}) as unknown[];
    expect(c.closeCode).toBeNull();
    expect(Buffer.byteLength(JSON.stringify(raw))).toBeLessThanOrEqual(LIMITS.maxListBytes);
    const entries = raw.map(seen);
    expect(entries).toHaveLength(keys.length * LIMITS.maxPerRun);
    expect(new Set(entries.map((e) => e.id)).size).toBe(entries.length);
    for (const entry of entries) {
      expect(entry.decisions).toEqual([...ALL]);
      expect(entry.command).toMatch(/more characters not shown\)$/);
    }
    for (const key of keys) await c.request('chat.abort', { sessionKey: key });
    for (let i = 0; i < keys.length; i++) await c.waitForRunEnd(`big-${i}`);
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
