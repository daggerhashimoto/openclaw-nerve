/**
 * `agent`: one-shot model runs on a throwaway Hermes session, against the fake Hermes.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { THROWAWAY_PREFIX, type ThrowawayRecord } from '../../src/methods/oneShotRuns.js';
import { startHarness, type GatewayClient, type Harness } from '../helpers/harness.js';
import { expectValidPayload } from '../helpers/schema.js';

let h: Harness;
afterEach(async () => {
  await h?.close();
});

type Answer = {
  runId: string;
  status: string;
  summary?: string;
  result: { payloads: Array<{ text: string }>; meta: { durationMs: number; error?: { message: string } } };
};

/** What Nerve's buildAgentParams sends (server/lib/attention-summaries.ts). */
function nerveParams(prompt: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const sessionId = `model-run-${Math.random().toString(16).slice(2)}`;
  return {
    agentId: 'hermes',
    sessionId,
    sessionKey: `agent:hermes:explicit:${sessionId}`,
    message: prompt,
    modelRun: true,
    promptMode: 'none',
    cleanupBundleMcpOnRunEnd: true,
    idempotencyKey: `idem-${Math.random().toString(16).slice(2)}`,
    ...extra,
  };
}

const throwaways = () => [...h.fake.store.sessions.keys()].filter((id) => id.startsWith(THROWAWAY_PREFIX));
const fencedThrowaways = () => [...h.fake.store.fenced].filter((id) => id.startsWith(THROWAWAY_PREFIX));
const runsOn = (prefix = THROWAWAY_PREFIX) => [...h.fake.store.runs.values()].filter((run) => run.sessionId.startsWith(prefix));
const records = () => h.sidecar.ctx.state.extension<ThrowawayRecord>('status').entries();

async function waitUntil(test: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!test()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('agent (one-shot model runs)', () => {
  it('answers with the reply in the shape Nerve reads, and leaves no session behind', async () => {
    h = await startHarness();
    const c = await h.client();
    h.fake.store.scripts.push([{ delta: 'SUMMARY: Did ' }, { delta: 'it.' }, { complete: 'SUMMARY: Did it.\nASK: NONE' }]);
    const params = nerveParams('Summarise this thread.');
    expectValidPayload('hs-02', 'AgentParams', params);
    const answer = await c.request('agent', params) as Answer;
    expect(answer).toEqual({
      runId: params.idempotencyKey,
      status: 'ok',
      summary: 'completed',
      result: { payloads: [{ text: 'SUMMARY: Did it.\nASK: NONE' }], meta: { durationMs: expect.any(Number) } },
    });
    // The run went to a session of the sidecar's own, made hidden first, and deleted (fenced) after
    const [run] = runsOn();
    expect(run.input).toBe('Summarise this thread.');
    expect(throwaways()).toEqual([]);
    expect(fencedThrowaways()).toEqual([run.sessionId]);
    const calls = h.fake.requests.filter((r) => r.path.startsWith('/api/sessions') || r.path === '/v1/runs').map((r) => `${r.method} ${r.path}`);
    expect(calls).toEqual([
      'POST /api/sessions',
      `PATCH /api/sessions/${run.sessionId}`,
      'POST /v1/runs',
      `DELETE /api/sessions/${run.sessionId}`,
    ]);
    const create = h.fake.requests.find((r) => r.method === 'POST' && r.path === '/api/sessions')!;
    expect(create.body).toEqual({ id: run.sessionId, title: `Nerve one-shot run ${run.sessionId.slice(THROWAWAY_PREFIX.length)}` });
    expect(h.fake.requests.find((r) => r.method === 'PATCH')!.body).toEqual({ hidden: true });
    const start = h.fake.requests.find((r) => r.path === '/v1/runs')!;
    expect(start.body).toEqual({ input: 'Summarise this thread.', session_id: run.sessionId });
    expect(start.headers['idempotency-key']).toBe(run.sessionId);
    // Nothing of it reached the client as chat or agent frames, and the state forgot it
    expect(c.events.filter((e) => e.event === 'chat' || e.event === 'agent')).toEqual([]);
    expect(records()).toEqual([]);
  });

  it('never shows the throwaway session in sessions.list, nor maps it to a key', async () => {
    h = await startHarness();
    const c = await h.client();
    h.fake.store.scripts.push([{ gate: 'hold' }, { complete: 'done' }]);
    const pending = c.request('agent', nerveParams('Hold on.')) as Promise<Answer>;
    await waitUntil(() => runsOn().length === 1, 'the run');
    const [run] = runsOn();
    expect(h.fake.store.sessions.get(run.sessionId)?.hidden).toBe(true);
    const list = await c.request('sessions.list', { limit: 200 }) as { sessions: Array<{ key: string; sessionId?: string }> };
    expect(list.sessions.map((s) => s.key)).toEqual(['agent:hermes:main']);
    expect(h.sidecar.ctx.state.sessionByHermesId(run.sessionId)).toBeNull();
    h.fake.store.openGate('hold');
    expect(await pending).toMatchObject({ status: 'ok', result: { payloads: [{ text: 'done' }] } });
    expect(throwaways()).toEqual([]);
  });

  it('sends a requested model as separate provider and model fields', async () => {
    h = await startHarness();
    const c = await h.client();
    await c.request('agent', nerveParams('With a model.', { provider: 'opencode-go', model: 'glm-5.3' }));
    const start = h.fake.requests.find((r) => r.path === '/v1/runs')!;
    expect(start.body).toMatchObject({ provider: 'opencode-go', model: 'glm-5.3' });
    await c.request('agent', nerveParams('Ref only.', { model: 'openrouter/anthropic/claude-x' }));
    const second = h.fake.requests.filter((r) => r.path === '/v1/runs')[1];
    expect(second.body).toMatchObject({ provider: 'openrouter', model: 'anthropic/claude-x' });
  });

  it('answers a failed run with its error, as Nerve reads a failure', async () => {
    h = await startHarness();
    const c = await h.client();
    h.fake.store.scripts.push([{ fail: "Unknown provider 'nope'. Check 'hermes model' for available providers." }]);
    const answer = await c.request('agent', nerveParams('Fail.')) as Answer;
    expect(answer).toMatchObject({
      status: 'error',
      summary: "Unknown provider 'nope'. Check 'hermes model' for available providers.",
      result: { payloads: [], meta: { error: { message: "Unknown provider 'nope'. Check 'hermes model' for available providers." } } },
    });
    expect(throwaways()).toEqual([]);
  });

  it('stops a run at its deadline, answers timeout, and still deletes the session', async () => {
    h = await startHarness();
    const c = await h.client();
    h.fake.store.scripts.push([{ hang: true }]);
    const answer = await c.request('agent', nerveParams('Never ends.', { timeout: 1 })) as Answer;
    expect(answer).toMatchObject({ status: 'timeout', summary: 'The model run timed out after 1 s' });
    const [run] = runsOn();
    expect(run.status).toBe('cancelled');
    expect(h.fake.requests.some((r) => r.path === `/v1/runs/${run.id}/stop`)).toBe(true);
    expect(throwaways()).toEqual([]);
    expect(records()).toEqual([]);
  });

  it('reads the end from the run status when the event stream breaks', async () => {
    h = await startHarness();
    const c = await h.client();
    h.fake.store.scripts.push([{ delta: 'part' }, { dropStream: true }, { forgetStream: true }, { delay: 50 }, { complete: 'from the status' }]);
    const answer = await c.request('agent', nerveParams('Drop the stream.')) as Answer;
    expect(answer).toMatchObject({ status: 'ok', result: { payloads: [{ text: 'from the status' }] } });
    expect(throwaways()).toEqual([]);
  });

  it('tries the delete again while Hermes says the turn is still active', async () => {
    h = await startHarness();
    const c = await h.client();
    h.fake.failNext('DELETE', '/api/sessions/:id', 409, { code: 'session_active_turn', times: 2 });
    await c.request('agent', nerveParams('Busy delete.'));
    expect(h.fake.requests.filter((r) => r.method === 'DELETE').length).toBe(3);
    expect(throwaways()).toEqual([]);
    expect(records()).toEqual([]);
  });

  it('runs at most HERMES_SIDECAR_ONESHOT_CONCURRENCY at once; the others wait their turn', async () => {
    h = await startHarness({ env: { HERMES_SIDECAR_ONESHOT_CONCURRENCY: '1' } });
    const c = await h.client();
    h.fake.store.scripts.push([{ gate: 'first' }, { complete: 'one' }], [{ complete: 'two' }]);
    const first = c.request('agent', nerveParams('One.')) as Promise<Answer>;
    await waitUntil(() => runsOn().length === 1, 'the first run');
    const second = c.request('agent', nerveParams('Two.')) as Promise<Answer>;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(runsOn()).toHaveLength(1);
    h.fake.store.openGate('first');
    expect((await first).result.payloads[0].text).toBe('one');
    expect((await second).result.payloads[0].text).toBe('two');
    expect(throwaways()).toEqual([]);
  });

  it('shares one run between requests with the same idempotency key', async () => {
    h = await startHarness();
    const c = await h.client();
    h.fake.store.scripts.push([{ gate: 'dup' }, { complete: 'once' }]);
    const params = nerveParams('Same key.');
    const a = c.request('agent', params) as Promise<Answer>;
    const b = c.request('agent', params) as Promise<Answer>;
    await waitUntil(() => runsOn().length === 1, 'the run');
    h.fake.store.openGate('dup');
    expect(await a).toEqual(await b);
    expect(runsOn()).toHaveLength(1);
  });

  it('accepts Nerve\'s default agent id, which its day brief runs as', async () => {
    h = await startHarness();
    const c = await h.client();
    const sessionId = 'model-run-day';
    const answer = await c.request('agent', { ...nerveParams('Day brief.'), agentId: 'main', sessionKey: `agent:main:explicit:${sessionId}` }) as Answer;
    expect(answer.status).toBe('ok');
  });

  it('refuses what it cannot honour instead of ignoring it', async () => {
    h = await startHarness();
    const c = await h.client();
    const refusals: Array<[Record<string, unknown>, RegExp]> = [
      [{ idempotencyKey: 'k' }, /message is required/],
      [{ message: 'x' }, /idempotencyKey is required/],
      [nerveParams('x', { agentId: 'other' }), /unknown agent id: other/],
      [nerveParams('x', { sessionKey: 'agent:hermes:main' }), /one-shot model runs only/],
      [nerveParams('x', { sessionKey: 'agent:other:explicit:x' }), /one-shot model runs only/],
      [nerveParams('x', { provider: 'opencode-go' }), /provider needs a model/],
      [nerveParams('x', { model: 'bare-model' }), /<provider>\/<model>/],
      [nerveParams('x', { deliver: true }), /does not deliver/],
      [nerveParams('x', { attachments: [{ type: 'image' }] }), /attachments are not supported/],
      [nerveParams('x', { extraSystemPrompt: 'be brief' }), /extraSystemPrompt is not supported/],
    ];
    for (const [params, message] of refusals) {
      await expect(c.request('agent', params), String(message)).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringMatching(message) });
    }
    expect(h.fake.requests.filter((r) => r.method !== 'GET')).toEqual([]);
  });

  it('starts nothing in Hermes when the state cannot be written first', async () => {
    h = await startHarness();
    const c = await h.client();
    const state = h.sidecar.ctx.state as unknown as { flush: () => Promise<void> };
    const flush = state.flush;
    state.flush = () => Promise.reject(new Error('disk full'));
    try {
      await expect(c.request('agent', nerveParams('No state.'))).rejects.toMatchObject({ code: 'UNAVAILABLE', message: 'the sidecar could not write its state' });
    } finally {
      state.flush = flush;
    }
    expect(h.fake.requests.filter((r) => r.method !== 'GET')).toEqual([]);
    expect(records()).toEqual([]);
  });

  it('cleans up after a crash: a session it was running on is stopped and deleted on the next start', async () => {
    h = await startHarness();
    // A crash in the middle of a run: the record was written, Hermes holds the session and runs on it
    const sessionId = `${THROWAWAY_PREFIX}00000000-0000-4000-8000-000000000000`;
    h.fake.store.createSession({ id: sessionId }).hidden = true;
    h.fake.store.scripts.push([{ hang: true }]);
    const run = h.fake.store.startRun(sessionId, 'left running');
    const table = h.sidecar.ctx.state.extension<ThrowawayRecord>('status');
    table.set(sessionId, { sessionId, runId: run.id, createdAt: Date.now() });
    // ...and one whose session Hermes never made
    const never = `${THROWAWAY_PREFIX}11111111-1111-4111-8111-111111111111`;
    table.set(never, { sessionId: never, runId: null, createdAt: Date.now() });
    await h.sidecar.ctx.state.flush();
    await h.restart();
    await waitUntil(() => records().length === 0, 'the sweep');
    expect(run.status).toBe('cancelled');
    expect(throwaways()).toEqual([]);
    expect(h.fake.store.fenced.has(sessionId)).toBe(true);
  });

  it('stops its runs and cleans up when the sidecar stops', async () => {
    h = await startHarness();
    const c: GatewayClient = await h.client();
    h.fake.store.scripts.push([{ hang: true }]);
    void c.request('agent', nerveParams('Shut down under me.')).catch(() => {});
    await waitUntil(() => runsOn().length === 1, 'the run');
    const [run] = runsOn();
    await h.sidecar.close();
    expect(run.status).toBe('cancelled');
    expect(throwaways()).toEqual([]);
  });
});
