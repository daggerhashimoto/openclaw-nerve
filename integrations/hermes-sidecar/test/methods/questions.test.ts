/**
 * Questions (src/methods/questions.ts) against the fake Hermes' clarify scripting: a Hermes run's
 * clarify prompt shown as a question, each kind of answer reaching Hermes, and the timeout, stop,
 * restart and race cases leaving nothing behind. Every question frame is checked against the
 * published schema (test/fixtures/protocol/questions.schema.json).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { QUESTION_ID } from '../../src/methods/clarifyPrompts.js';
import type { Logger } from '../../src/log.js';
import { MAX_RECONCILES } from '../../src/methods/questions.js';
import type { FakeRun, Step } from '../fake-hermes/store.js';
import { capturedClarify, clarifyStep, enableClarify, multiSelectClarify } from '../fake-hermes/clarify.js';
import { startHarness, TEST_TOKEN, waitUntil, type Frame, type GatewayClient, type Harness, type HarnessOptions } from '../helpers/harness.js';
import { expectValidPayload } from '../helpers/schema.js';

const MAIN = 'agent:hermes:main';

let h: Harness | null = null;

afterEach(async () => {
  await h?.close();
  h = null;
});

async function start(options: HarnessOptions & { clarify?: boolean } = {}): Promise<Harness> {
  const { clarify = true, ...rest } = options;
  h = await startHarness({
    ...rest,
    seed: (fake) => {
      if (clarify) enableClarify(fake);
      rest.seed?.(fake);
    },
  });
  return h;
}

interface QuestionRecordShape {
  id: string;
  questions: Array<{ questionId: string; question: string; options: Array<{ label: string; value?: string }>; multiSelect?: boolean }>;
  sessionKey: string;
  runId: string;
  agentId: string;
  createdAtMs: number;
  expiresAtMs: number;
  status: string;
}

const questionEvents = (c: GatewayClient, name: string): Frame[] => c.events.filter((e) => e.event === name);

async function requested(c: GatewayClient, count = 1): Promise<QuestionRecordShape> {
  await c.waitFor(() => questionEvents(c, 'question.requested').length >= count, 5_000, 'question.requested');
  const payload = questionEvents(c, 'question.requested')[count - 1].payload as QuestionRecordShape;
  expectValidPayload('questions', 'QuestionRecord', payload);
  return payload;
}

async function resolved(c: GatewayClient, id: string, timeoutMs = 5_000): Promise<Record<string, unknown>> {
  await c.waitFor(() => questionEvents(c, 'question.resolved').some((e) => (e.payload as { id: string }).id === id), timeoutMs, 'question.resolved');
  const payload = questionEvents(c, 'question.resolved').find((e) => (e.payload as { id: string }).id === id)!.payload as Record<string, unknown>;
  expectValidPayload('questions', 'QuestionResolvedEvent', payload);
  return payload;
}

async function list(c: GatewayClient): Promise<QuestionRecordShape[]> {
  const result = await c.request('question.list', {}) as { questions: QuestionRecordShape[] };
  expectValidPayload('questions', 'QuestionListResult', result);
  return result.questions;
}

async function answer(c: GatewayClient, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  expectValidPayload('questions', 'QuestionResolveParams', params);
  const result = await c.request('question.resolve', params) as Record<string, unknown>;
  expectValidPayload('questions', 'QuestionResolveResult', result);
  return result;
}

const answers = (values: string[]) => ({ answers: { [QUESTION_ID]: values } });
/** The option values of the captured choice prompt (red, green, blue) and the multi-select one (staging, production, preview), as Nerve answers with them. */
const RED = 'clarify-choice:1';
const GREEN = 'clarify-choice:2';
const BLUE = 'clarify-choice:3';
const STAGING = 'clarify-choice:1';
const PREVIEW = 'clarify-choice:3';

/** A logger that keeps what it is told, so a test can wait for a step the sidecar logs. */
function capturingLog(): { log: Logger; lines: string[] } {
  const lines: string[] = [];
  const keep = (message: string) => { lines.push(message); };
  return { log: { debug: keep, info: keep, warn: keep, error: keep }, lines };
}

/**
 * An answer whose reply is lost before Hermes reads it, which Hermes then takes (Hermes frozen
 * while the answer waits on its socket, then resumed): the request fails first, and only then does
 * Hermes take the answer and settle the prompt.
 */
async function lostThenTaken(c: GatewayClient, harness: Harness, run: FakeRun, params: Record<string, unknown>): Promise<void> {
  const held = harness.fake.holdNext('POST', '/v1/runs/:runId/clarify');
  const pending = c.request('question.resolve', params);
  await held.reached;
  harness.fake.dropConnections();
  await expect(pending).rejects.toMatchObject({ code: 'UNAVAILABLE', message: 'Hermes did not confirm the answer; try again' });
  const before = run.answers.length;
  held.release();
  await waitUntil(() => run.answers.length > before, 5_000, 'Hermes to take the answer');
}

/** What Nerve does on (re)connect: list until the question is there. */
async function listed(c: GatewayClient, count: number): Promise<QuestionRecordShape[]> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const questions = await list(c);
    if (questions.length >= count) return questions;
    if (Date.now() > deadline) throw new Error(`question.list did not list ${count} question(s)`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** The fake's run for a send (its input is the message). */
function runOf(harness: Harness, message: string): FakeRun {
  const run = [...harness.fake.store.runs.values()].find((r) => r.input === message);
  if (!run) throw new Error(`no run for ${message}`);
  return run;
}

async function ask(c: GatewayClient, harness: Harness, steps: Step[], message: string): Promise<{ key: string; record: QuestionRecordShape; run: FakeRun }> {
  harness.fake.store.scripts.push(steps);
  const key = `q-${message.replace(/\W+/g, '-')}-${Date.now()}`;
  const before = questionEvents(c, 'question.requested').length;
  await c.request('chat.send', { sessionKey: MAIN, message, idempotencyKey: key });
  const record = await requested(c, before + 1);
  return { key, record, run: runOf(harness, message) };
}

describe('advertising', () => {
  it('advertises question.* when Hermes offers clarify to API runs', async () => {
    const harness = await start();
    const c = await harness.client();
    const features = c.hello!.features as { methods: string[]; events: string[] };
    expect(features.methods).toEqual(expect.arrayContaining(['question.list', 'question.resolve']));
    expect(features.events).toEqual(expect.arrayContaining(['question.requested', 'question.resolved']));
    expect(await list(c)).toEqual([]);
  });

  it('leaves question.* out on Hermes\' default toolsets, where no question can come', async () => {
    const harness = await start({ clarify: false });
    const c = await harness.client();
    const features = c.hello!.features as { methods: string[]; events: string[] };
    expect(features.methods).not.toContain('question.list');
    expect(features.events).not.toContain('question.requested');
    await expect(c.request('question.list')).rejects.toMatchObject({ message: 'unknown method: question.list' });
  });

  it('follows the setting over the toolsets', async () => {
    let harness = await start({ clarify: false, env: { HERMES_SIDECAR_QUESTIONS: 'on' } });
    expect(((await harness.client()).hello!.features as { methods: string[] }).methods).toContain('question.list');
    await harness.close();
    h = null;
    harness = await start({ clarify: true, env: { HERMES_SIDECAR_QUESTIONS: 'off' } });
    expect(((await harness.client()).hello!.features as { methods: string[] }).methods).not.toContain('question.list');
  });

  it('advertises question.* when the toolsets cannot be read: a wrong "on" only lists nothing', async () => {
    const harness = await start({ clarify: false, seed: (fake) => fake.failNext('GET', '/v1/toolsets', 500, { code: 'server_error' }) });
    const c = await harness.client();
    expect((c.hello!.features as { methods: string[] }).methods).toContain('question.list');
    expect(await list(c)).toEqual([]);
  });

  it('refuses a bad setting at startup, naming the variable', async () => {
    await expect(startHarness({ env: { HERMES_SIDECAR_QUESTIONS: 'maybe' } })).rejects.toThrow(/HERMES_SIDECAR_QUESTIONS must be one of auto, on, off/);
    await expect(startHarness({ env: { HERMES_SIDECAR_QUESTIONS_TIMEOUT_S: '-1' } })).rejects.toThrow(/HERMES_SIDECAR_QUESTIONS_TIMEOUT_S/);
  });
});

describe('a clarify prompt as a question', () => {
  it('shows a captured choice prompt once, in the run\'s session, as asked; a choice reaches Hermes', async () => {
    const harness = await start();
    const c = await harness.client();
    const { key, record, run } = await ask(c, harness, [clarifyStep(capturedClarify('choice')), { delta: 'green' }, { complete: 'green' }], 'Ask me my colour.');
    expect(record).toMatchObject({
      sessionKey: MAIN,
      runId: key,
      agentId: 'hermes',
      status: 'pending',
      questions: [{ questionId: QUESTION_ID, header: '', question: 'Which colour do you prefer?', options: [{ label: 'red (Recommended)', value: RED }, { label: 'green', value: GREEN }, { label: 'blue', value: BLUE }] }],
    });
    expect(record.expiresAtMs - record.createdAtMs).toBe(90_000);
    expect((await list(c)).map((q) => q.id)).toEqual([record.id]);

    expect(await answer(c, { id: record.id, answers: answers([GREEN]) })).toEqual({ status: 'answered', answers: answers([GREEN]) });
    expect(run.answers).toEqual([{ kind: 'clarify', prompt_id: run.answers[0].prompt_id, value: 'green' }]);
    expect(await resolved(c, record.id)).toEqual({ id: record.id, status: 'answered', answers: answers([GREEN]) });
    await c.waitForRunEnd(key);
    expect(c.runKinds(key)).toContain('chat:final');
    expect(await list(c)).toEqual([]);
    expect(questionEvents(c, 'question.requested')).toHaveLength(1);
    // Answered once: the same answer again is refused, and Hermes got one answer
    await expect(c.request('question.resolve', { id: record.id, answers: answers([GREEN]) })).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'this question is no longer pending' });
    expect(run.answers).toHaveLength(1);
  });

  it('sends the recommended choice without its label', async () => {
    const harness = await start();
    const c = await harness.client();
    const { record, run } = await ask(c, harness, [clarifyStep(capturedClarify('choice')), { complete: 'red' }], 'Pick for me.');
    await answer(c, { id: record.id, answers: answers([RED]) });
    expect(run.answers[0].value).toBe('red');
  });

  it('sends typed text on a free-form question, and as "Other" on a choice question', async () => {
    const harness = await start();
    const c = await harness.client();
    const free = await ask(c, harness, [clarifyStep(capturedClarify('free')), { complete: 'Capybara.' }], 'Ask me my favourite animal.');
    expect(free.record.questions[0]).toMatchObject({ question: 'What is your favourite animal?', options: [] });
    await answer(c, { id: free.record.id, answers: answers(['a capybara']) });
    expect(free.run.answers[0].value).toBe('a capybara');
    await c.waitForRunEnd(free.key);

    const other = await ask(c, harness, [clarifyStep(capturedClarify('choice')), { complete: 'purple' }], 'Ask me my colour again.');
    await answer(c, { id: other.record.id, answers: answers(['purple']) });
    expect(other.run.answers[0].value).toBe('purple');
  });

  it('sends several choices of a multi-select question as the JSON array the clarify tool decodes', async () => {
    const harness = await start();
    const c = await harness.client();
    const { record, run } = await ask(c, harness, [clarifyStep(multiSelectClarify()), { complete: 'ok' }], 'Where should the fix go?');
    expect(record.questions[0]).toMatchObject({ multiSelect: true, question: 'Which environments should get the fix?' });
    await expect(c.request('question.resolve', { id: record.id, answers: answers([]) })).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringContaining('empty') });
    await answer(c, { id: record.id, answers: answers([STAGING, PREVIEW]) });
    expect(run.answers[0].value).toBe('["staging","preview"]');
  });

  it('refuses two answers to a single-choice question, and keeps it answerable', async () => {
    const harness = await start();
    const c = await harness.client();
    const { record, run } = await ask(c, harness, [clarifyStep(capturedClarify('choice')), { complete: 'blue' }], 'One colour only.');
    await expect(c.request('question.resolve', { id: record.id, answers: answers([RED, BLUE]) })).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: 'this question takes one answer' });
    await expect(c.request('question.resolve', { id: record.id, answers: { answers: { other: ['x'] } } })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(c.request('question.resolve', { id: record.id, cancel: 'yes' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(run.answers).toEqual([]);
    await answer(c, { id: record.id, answers: answers([BLUE]) });
    expect(run.answers[0].value).toBe('blue');
  });

  it('skips a question with the empty answer Hermes reads as skipped', async () => {
    const harness = await start();
    const c = await harness.client();
    const { key, record, run } = await ask(c, harness, [clarifyStep(capturedClarify('skip')), { complete: 'None' }], 'Ask, I will skip.');
    expect(await answer(c, { id: record.id, cancel: true })).toEqual({ status: 'cancelled' });
    expect(run.answers[0].value).toBe('');
    expect(await resolved(c, record.id)).toEqual({ id: record.id, status: 'cancelled' });
    await c.waitForRunEnd(key);
    expect(await list(c)).toEqual([]);
  });

  it('reports the answer Hermes got, without the empty values it left out', async () => {
    const harness = await start();
    const c = await harness.client();
    const { record, run } = await ask(c, harness, [clarifyStep(capturedClarify('choice')), { complete: 'green' }], 'An empty value with the pick.');
    expect(await answer(c, { id: record.id, answers: answers(['', GREEN, '  ']) })).toEqual({ status: 'answered', answers: answers([GREEN]) });
    expect(run.answers.map((a) => a.value)).toEqual(['green']);
    expect(await resolved(c, record.id)).toEqual({ id: record.id, status: 'answered', answers: answers([GREEN]) });
  });

  it('refuses an unknown question', async () => {
    const harness = await start();
    const c = await harness.client();
    await expect(c.request('question.resolve', { id: 'hq_000000000000000000000000', cancel: true })).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'this question is no longer pending' });
    await expect(c.request('question.resolve', {})).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: 'id is required' });
  });
});

describe('questions that end without an answer', () => {
  it('reports an unanswered question expired when Hermes settles it and the turn goes on', async () => {
    const harness = await start();
    const c = await harness.client();
    const { key, record, run } = await ask(c, harness, [clarifyStep(capturedClarify('unanswered'), { timeoutMs: 150 }), { delta: 'none' }, { complete: 'none' }], 'Ask, nobody answers.');
    expect(await resolved(c, record.id)).toEqual({ id: record.id, status: 'expired' });
    await c.waitForRunEnd(key);
    expect(run.answers).toEqual([{ kind: 'clarify', prompt_id: run.answers[0].prompt_id, value: null }]);
    expect(await list(c)).toEqual([]);
    await expect(c.request('question.resolve', { id: record.id, answers: answers([RED]) })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('reports an unanswered question expired when nothing after the settle tells why it settled', async () => {
    const harness = await start();
    const c = await harness.client();
    const { record } = await ask(c, harness, [clarifyStep(capturedClarify('unanswered'), { timeoutMs: 100 }), { gate: 'quiet' }, { complete: 'none' }], 'Ask, then go quiet.');
    await c.waitFor(() => harness.fake.store.runs.size > 0 && [...harness.fake.store.runs.values()].some((r) => r.answers.length > 0), 5_000, 'the timeout');
    // Settled, the tool ended (which tells nothing), and the run waits: still listed until its outcome is sent, not answerable
    expect((await list(c)).map((q) => q.id)).toEqual([record.id]);
    await expect(c.request('question.resolve', { id: record.id, cancel: true })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await resolved(c, record.id)).toEqual({ id: record.id, status: 'expired' });
    expect(await list(c)).toEqual([]);
    harness.fake.store.openGate('quiet');
  });

  it('reports a question cancelled when the run is stopped while it waits', async () => {
    const harness = await start();
    const c = await harness.client();
    const { key, record } = await ask(c, harness, [clarifyStep(capturedClarify('choice')), { complete: 'never' }], 'Ask, then I stop you.');
    await c.request('chat.abort', { sessionKey: MAIN });
    expect(await resolved(c, record.id)).toEqual({ id: record.id, status: 'cancelled' });
    await c.waitForRunEnd(key);
    expect(await list(c)).toEqual([]);
    await expect(c.request('question.resolve', { id: record.id, cancel: true })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('ends a question whose run is lost (no end event from Hermes), on the run manager\'s own end event', async () => {
    const harness = await start();
    const c = await harness.client();
    const { key, record, run } = await ask(c, harness, [clarifyStep(capturedClarify('choice')), { complete: 'x' }], 'Ask, then the run is lost.');
    // Hermes forgets the run and the stream breaks: the run manager polls, learns it is lost, and ends it
    harness.fake.store.runs.delete(run.id);
    harness.fake.dropConnections();
    expect(await resolved(c, record.id)).toEqual({ id: record.id, status: 'expired' });
    await c.waitForRunEnd(key);
    expect(await list(c)).toEqual([]);
  });

  it('gives a question Hermes still waits on more time before a client would expire it', async () => {
    // The setting says 1 s, but this Hermes waits longer (its own clarify timeout is longer, or none)
    const harness = await start({ env: { HERMES_SIDECAR_QUESTIONS_TIMEOUT_S: '1' } });
    const c = await harness.client();
    const { record } = await ask(c, harness, [clarifyStep(capturedClarify('choice')), { complete: 'green' }], 'Hermes waits longer.');
    expect(record.expiresAtMs - record.createdAtMs).toBe(1_000);
    // Nerve ends a question 2 s after its expiresAtMs (src/features/questions/useQuestions.ts)
    await c.waitFor(() => questionEvents(c, 'question.requested').length >= 2, record.expiresAtMs + 2_000 - Date.now(), 'the renewed question');
    const renewed = await requested(c, 2);
    expect(renewed.id).toBe(record.id);
    expect(renewed.createdAtMs).toBe(record.createdAtMs);
    expect(renewed.expiresAtMs).toBeGreaterThan(record.expiresAtMs);
    expect(questionEvents(c, 'question.resolved')).toEqual([]);
    await answer(c, { id: record.id, answers: answers([GREEN]) });
  });

  it('does not give more time to a question Hermes settled at its timeout', async () => {
    const harness = await start({ env: { HERMES_SIDECAR_QUESTIONS_TIMEOUT_S: '1' } });
    const c = await harness.client();
    const { record } = await ask(c, harness, [clarifyStep(capturedClarify('unanswered'), { timeoutMs: 1_000 }), { delta: 'none' }, { complete: 'none' }], 'Hermes times out on time.');
    expect(await resolved(c, record.id)).toEqual({ id: record.id, status: 'expired' });
    expect(questionEvents(c, 'question.requested')).toHaveLength(1);
  });

  it('drops a question Hermes says is no longer pending, and tells every client', async () => {
    const harness = await start();
    const c = await harness.client();
    const other = await harness.client();
    const { record } = await ask(c, harness, [clarifyStep(capturedClarify('choice')), { complete: 'x' }], 'Ask, Hermes forgets.');
    harness.fake.failNext('POST', '/v1/runs/:runId/clarify', 409, { code: 'approval_not_pending' });
    await expect(c.request('question.resolve', { id: record.id, answers: answers([GREEN]) })).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'this question is no longer pending' });
    expect(await resolved(other, record.id)).toEqual({ id: record.id, status: 'expired' });
    expect(await list(c)).toEqual([]);
    await c.request('chat.abort', { sessionKey: MAIN });
  });
});

describe('answering once', () => {
  it('refuses a second answer while the first is on its way; Hermes gets one', async () => {
    const harness = await start();
    const c = await harness.client();
    const { record, run } = await ask(c, harness, [clarifyStep(capturedClarify('choice')), { complete: 'green' }], 'Two tabs answer.');
    harness.fake.delayNext('POST', '/v1/runs/:runId/clarify', 300);
    const first = c.request('question.resolve', { id: record.id, answers: answers([GREEN]) });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await expect(c.request('question.resolve', { id: record.id, answers: answers([BLUE]) })).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: 'this question is already being answered' });
    await expect(first).resolves.toEqual({ status: 'answered', answers: answers([GREEN]) });
    expect(run.answers.map((a) => a.value)).toEqual(['green']);
  });

  it('leaves the outcome to the first answer when the run ends before its reply, and a second answer comes', async () => {
    const harness = await start();
    const c = await harness.client();
    const { key, record, run } = await ask(c, harness, [clarifyStep(capturedClarify('choice')), { complete: 'green' }], 'Run ends before the reply.');
    // Hermes takes the answer, the run completes, and the reply comes later
    harness.fake.delayNext('POST', '/v1/runs/:runId/clarify', 400, { mode: 'after' });
    const first = c.request('question.resolve', { id: record.id, answers: answers([GREEN]) });
    await c.waitForRunEnd(key);
    await expect(c.request('question.resolve', { id: record.id, answers: answers([BLUE]) })).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: 'this question is already being answered' });
    await expect(first).resolves.toEqual({ status: 'answered', answers: answers([GREEN]) });
    expect(await resolved(c, record.id)).toEqual({ id: record.id, status: 'answered', answers: answers([GREEN]) });
    expect(questionEvents(c, 'question.resolved')).toHaveLength(1);
    expect(run.answers.map((a) => a.value)).toEqual(['green']);
  });

  it('reports the answer once when Hermes settles the prompt before its reply arrives', async () => {
    const harness = await start();
    const c = await harness.client();
    const { record } = await ask(c, harness, [clarifyStep(capturedClarify('choice')), { complete: 'green' }], 'Settle before reply.');
    // Hermes takes the answer (and streams clarify.settled) now, and replies later
    harness.fake.delayNext('POST', '/v1/runs/:runId/clarify', 200, { mode: 'after' });
    await answer(c, { id: record.id, answers: answers([GREEN]) });
    expect(await resolved(c, record.id)).toEqual({ id: record.id, status: 'answered', answers: answers([GREEN]) });
    expect(questionEvents(c, 'question.resolved')).toHaveLength(1);
  });

  it('does not report an answer Hermes refused with a 5xx as given when the question then times out', async () => {
    const harness = await start();
    const c = await harness.client();
    const { record, run } = await ask(c, harness, [clarifyStep(capturedClarify('unanswered'), { timeoutMs: 300 }), { delta: 'none' }, { complete: 'none' }], 'Refused, then nobody answers.');
    harness.fake.failNext('POST', '/v1/runs/:runId/clarify', 503, { code: 'server_error' });
    await expect(c.request('question.resolve', { id: record.id, answers: answers([GREEN]) })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(await resolved(c, record.id)).toEqual({ id: record.id, status: 'expired' });
    expect(run.answers.map((a) => a.value)).toEqual([null]);
  });

  it('does not report an answer Hermes never replied to as given when the question then times out', async () => {
    const harness = await start();
    const c = await harness.client();
    const { record, run } = await ask(c, harness, [clarifyStep(capturedClarify('unanswered'), { timeoutMs: 400 }), { delta: 'none' }, { complete: 'none' }], 'No reply, then nobody answers.');
    // The answer never reaches Hermes: its connection is cut while Hermes has not read it
    const held = harness.fake.holdNext('POST', '/v1/runs/:runId/clarify');
    const pending = c.request('question.resolve', { id: record.id, answers: answers([GREEN]) });
    await held.reached;
    harness.fake.dropConnections();
    await expect(pending).rejects.toMatchObject({ code: 'UNAVAILABLE', message: 'Hermes did not confirm the answer; try again' });
    expect(await resolved(c, record.id)).toEqual({ id: record.id, status: 'expired' });
    held.release();
    expect(run.answers.map((a) => a.value)).toEqual([null]);
  });

  it('reports an answer Hermes took although its reply was lost as answered, from the clarify tool\'s result', async () => {
    const harness = await start();
    const c = await harness.client();
    const { key, record, run } = await ask(c, harness, [clarifyStep(capturedClarify('choice')), { delta: 'green' }, { complete: 'green' }], 'Hermes takes it, the reply is lost.');
    await lostThenTaken(c, harness, run, { id: record.id, answers: answers([GREEN]) });
    expect(run.answers.map((a) => a.value)).toEqual(['green']);
    expect(await resolved(c, record.id)).toEqual({ id: record.id, status: 'answered', answers: answers([GREEN]) });
    await c.waitForRunEnd(key);
    expect(questionEvents(c, 'question.resolved')).toHaveLength(1);
  });

  it('answers the request with what Hermes took when its settle comes before the request fails', async () => {
    const harness = await start();
    const c = await harness.client();
    const { key, record, run } = await ask(c, harness, [clarifyStep(capturedClarify('choice')), { delta: 'green' }, { gate: 'settle-first' }, { complete: 'green' }], 'Settle first, then the reply is lost.');
    // Hermes takes the answer and streams on (settle, the tool's end, text), but its reply waits
    const held = harness.fake.holdNext('POST', '/v1/runs/:runId/clarify', { mode: 'after' });
    const pending = c.request('question.resolve', { id: record.id, answers: answers([GREEN]) });
    await held.reached;
    // The text after the clarify tool reached the client: the sidecar has handled the settle
    await c.waitFor(() => c.runKinds(key).includes('chat:delta'), 5_000, 'the text after the answer');
    harness.fake.dropConnections();
    await expect(pending).resolves.toEqual({ status: 'answered', answers: answers([GREEN]) });
    expect(await resolved(c, record.id)).toEqual({ id: record.id, status: 'answered', answers: answers([GREEN]) });
    expect(questionEvents(c, 'question.resolved')).toHaveLength(1);
    expect(run.answers.map((a) => a.value)).toEqual(['green']);
    held.release();
    harness.fake.store.openGate('settle-first');
  });

  it('tells a retry after a lost reply what Hermes took, and reports it once', async () => {
    const { log, lines } = capturingLog();
    h = await startHarness({ log, seed: enableClarify });
    const c = await h.client();
    const { record, run } = await ask(c, h, [clarifyStep(capturedClarify('choice')), { gate: 'retry' }, { complete: 'green' }], 'Retry after a lost reply.');
    // What Hermes took is read while the retry comes: the read waits until the retry waits on it
    const read = h.fake.holdNext('GET', '/api/sessions/:id/messages');
    await lostThenTaken(c, h, run, { id: record.id, answers: answers([GREEN]) });
    await read.reached;
    // The operator tries again (another choice, even): Hermes already took the first
    const retry = answer(c, { id: record.id, answers: answers([BLUE]) });
    await waitUntil(() => lines.includes('an answer waits for what Hermes took'), 5_000, 'the retry to wait for the read');
    read.release();
    await expect(retry).resolves.toEqual({ status: 'answered', answers: answers([GREEN]) });
    expect(await resolved(c, record.id)).toEqual({ id: record.id, status: 'answered', answers: answers([GREEN]) });
    expect(questionEvents(c, 'question.resolved')).toHaveLength(1);
    expect(run.answers.map((a) => a.value)).toEqual(['green']);
    // Once it ended, another answer is told it is gone
    await expect(c.request('question.resolve', { id: record.id, answers: answers([BLUE]) })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    h.fake.store.openGate('retry');
  });

  it('reports a skip Hermes took although its reply was lost as skipped', async () => {
    const harness = await start();
    const c = await harness.client();
    const { record, run } = await ask(c, harness, [clarifyStep(capturedClarify('choice')), { complete: 'none' }], 'Skip taken, reply lost.');
    await lostThenTaken(c, harness, run, { id: record.id, cancel: true });
    expect(await resolved(c, record.id)).toEqual({ id: record.id, status: 'cancelled' });
  });

  it('keeps listing a question while what Hermes took is read, so a refreshing tab keeps its outcome', async () => {
    const harness = await start();
    const c = await harness.client();
    // The run waits after the clarify tool: the only transcript read is the one that reads what Hermes took
    const { record, run } = await ask(c, harness, [clarifyStep(capturedClarify('choice')), { gate: 'listed' }, { complete: 'green' }], 'List while it is read.');
    const read = harness.fake.holdNext('GET', '/api/sessions/:id/messages');
    await lostThenTaken(c, harness, run, { id: record.id, answers: answers([GREEN]) });
    await read.reached;
    // A tab that lists now (a session switch) still holds the question, so its outcome lands
    expect((await list(c)).map((q) => q.id)).toEqual([record.id]);
    read.release();
    expect(await resolved(c, record.id)).toEqual({ id: record.id, status: 'answered', answers: answers([GREEN]) });
    expect(await list(c)).toEqual([]);
    harness.fake.store.openGate('listed');
  });

  it('keeps listing a settled question until it is known why it settled', async () => {
    const harness = await start();
    const c = await harness.client();
    const { record } = await ask(c, harness, [clarifyStep(capturedClarify('unanswered'), { timeoutMs: 300 }), { gate: 'why' }, { delta: 'none' }, { complete: 'none' }], 'Settled, reason not known yet.');
    // Hermes settles it at its timeout; the turn has not gone on yet
    await waitUntil(() => harness.fake.store.runs.size > 0 && [...harness.fake.store.runs.values()].some((r) => r.answers.length > 0), 5_000, 'the timeout');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await list(c)).map((q) => q.id)).toEqual([record.id]);
    harness.fake.store.openGate('why');
    expect(await resolved(c, record.id)).toEqual({ id: record.id, status: 'expired' });
  });

  it('does not take the next question of a clarify call as Hermes having taken the answer sent here', async () => {
    const harness = await start({ env: { HERMES_SIDECAR_QUESTIONS_TIMEOUT_S: '60' } });
    const c = await harness.client();
    const ask1 = { kind: 'clarify', prompt_id: 'pa', execution_generation: 1, question: 'First?', choices: ['green', 'blue'], multi_select: false };
    const ask2 = { ...ask1, prompt_id: 'pb', question: 'Second?' };
    // One clarify call with two questions (Hermes asks them in turn, gateway/run_turn_runner.py:745-760)
    harness.fake.store.scripts.push([
      { emit: 'tool.started', fields: { tool: 'clarify', preview: 'First?', tool_call_id: 'call_two' } },
      { emit: 'clarify.request', fields: ask1 },
      { gate: 'first' },
      { emit: 'clarify.settled', fields: { prompt_id: 'pa', execution_generation: 1 } },
      { emit: 'clarify.request', fields: ask2 },
      { gate: 'second' },
      { emit: 'clarify.settled', fields: { prompt_id: 'pb', execution_generation: 1 } },
      { emit: 'tool.completed', fields: { tool: 'clarify', tool_call_id: 'call_two', duration: 0, error: false, preview: '' } },
      { complete: 'done' },
    ]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'Two questions.', idempotencyKey: 'q-two' });
    const first = await requested(c);
    // Two answers whose replies are both lost: which one Hermes took (if any) is not known
    for (const value of ['green', 'blue']) {
      const held = harness.fake.holdNext('POST', '/v1/runs/:runId/clarify');
      const pending = c.request('question.resolve', { id: first.id, answers: answers([value]) });
      await held.reached;
      harness.fake.dropConnections();
      await expect(pending).rejects.toMatchObject({ code: 'UNAVAILABLE' });
      held.release();
    }
    harness.fake.store.openGate('first');
    await requested(c, 2);
    harness.fake.store.openGate('second');
    // The transcript holds no clarify result for the call: nothing says which answer counted
    expect(await resolved(c, first.id)).toEqual({ id: first.id, status: 'expired' });
  });

  it('reads what Hermes took for a question recovered from pending_controls from its own clarify call', async () => {
    const harness = await start({ timing: { resumeReplayMs: 100 } });
    let c = await harness.client();
    const { record, run } = await ask(c, harness, [clarifyStep(capturedClarify('choice')), clarifyStep(capturedClarify('free')), { complete: 'ok' }], 'Recovered, then a second call.');
    run.backlog.splice(0);
    await harness.restart();
    c = await harness.client();
    expect((await listed(c, 1)).map((q) => q.id)).toEqual([record.id]);
    // The read of the transcript waits until the run has started its next clarify call
    const read = harness.fake.holdNext('GET', '/api/sessions/:id/messages');
    await lostThenTaken(c, harness, run, { id: record.id, answers: answers([GREEN]) });
    await read.reached;
    // The next clarify call asks (this tab saw the first question through the list, not an event)
    expect((await requested(c, 1)).questions[0].question).toBe('What is your favourite animal?');
    read.release();
    expect(await resolved(c, record.id)).toEqual({ id: record.id, status: 'answered', answers: answers([GREEN]) });
  });

  it('answers within one budget from the start of the request, its wait for Hermes included', async () => {
    const harness = await start({ env: { HERMES_SIDECAR_QUESTIONS_TIMEOUT_S: '60' } });
    const c = await harness.client();
    const ask1 = { kind: 'clarify', prompt_id: 'pa', execution_generation: 1, question: 'First?', choices: ['green', 'blue'], multi_select: false };
    harness.fake.store.scripts.push([
      { emit: 'tool.started', fields: { tool: 'clarify', preview: 'First?', tool_call_id: 'call_slow' } },
      { emit: 'clarify.request', fields: ask1 },
      { gate: 'taken' },
      { emit: 'clarify.settled', fields: { prompt_id: 'pa', execution_generation: 1 } },
      { emit: 'clarify.request', fields: { ...ask1, prompt_id: 'pb', question: 'Second?' } },
      { gate: 'second' },
      { complete: 'done' },
    ]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'Slow reply.', idempotencyKey: 'q-slow' });
    const first = await requested(c);
    // The answer's reply stalls while Hermes settles the question and asks the next one of the call
    const held = harness.fake.holdNext('POST', '/v1/runs/:runId/clarify');
    const started = Date.now();
    const pending = c.request('question.resolve', { id: first.id, answers: answers(['clarify-choice:1']) });
    await held.reached;
    harness.fake.store.openGate('taken');
    await requested(c, 2);
    // Most of the budget goes to the stalled request; then its connection breaks
    await new Promise((resolve) => setTimeout(resolve, 8_500));
    harness.fake.dropConnections();
    // The call goes on, so what Hermes took is not known yet: the request says the outcome follows,
    // within the budget counted from its start (Nerve gives up on a request after 30 s)
    await expect(pending).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringContaining('the outcome will follow') });
    expect(Date.now() - started).toBeLessThan(11_500);
    held.release();
    harness.fake.store.openGate('second');
  }, 30_000);

  it('tries again to tie a question found after a restart to its clarify call when the transcript could not be read', async () => {
    const harness = await start({ timing: { resumeReplayMs: 100 } });
    let c = await harness.client();
    const { record, run } = await ask(c, harness, [clarifyStep(capturedClarify('choice')), clarifyStep(capturedClarify('free')), { complete: 'ok' }], 'Recovered, transcript stumbles.');
    run.backlog.splice(0);
    // The first read of the transcript at the restart fails
    harness.fake.failNext('GET', '/api/sessions/:id/messages', 503, { code: 'server_error' });
    const reads = () => harness.fake.requests.filter((r) => r.method === 'GET' && /\/messages$/.test(r.path)).length;
    const before = reads();
    await harness.restart();
    c = await harness.client();
    expect((await listed(c, 1)).map((q) => q.id)).toEqual([record.id]);
    // The failed read, then the check's retry reads it again
    await waitUntil(() => reads() >= before + 2, 5_000, 'a second read of the transcript');
    await new Promise((resolve) => setTimeout(resolve, 100));
    const read = harness.fake.holdNext('GET', '/api/sessions/:id/messages');
    await lostThenTaken(c, harness, run, { id: record.id, answers: answers([GREEN]) });
    await read.reached;
    await requested(c, 1);
    read.release();
    expect(await resolved(c, record.id)).toEqual({ id: record.id, status: 'answered', answers: answers([GREEN]) });
  });

  it('does not tie a question to the clarify call Hermes moved on to while its transcript was read', async () => {
    const harness = await start({ timing: { resumeReplayMs: 100 } });
    let c = await harness.client();
    const { record, run } = await ask(c, harness, [clarifyStep(capturedClarify('choice')), clarifyStep(capturedClarify('free')), { complete: 'ok' }], 'Bound while Hermes moves on.');
    run.backlog.splice(0);
    // The first read of the transcript at the restart fails, so the question is tied to its call on the retry
    harness.fake.failNext('GET', '/api/sessions/:id/messages', 503, { code: 'server_error' });
    await harness.restart();
    c = await harness.client();
    expect((await listed(c, 1)).map((q) => q.id)).toEqual([record.id]);
    const bind = harness.fake.holdNext('GET', '/api/sessions/:id/messages');
    await bind.reached;
    // While that read waits, Hermes takes the answer (its reply held) and asks the next clarify call
    const reply = harness.fake.holdNext('POST', '/v1/runs/:runId/clarify', { mode: 'after' });
    const pending = c.request('question.resolve', { id: record.id, answers: answers([GREEN]) });
    await reply.reached;
    const next = await requested(c, 1);
    expect(next.questions[0].question).toBe('What is your favourite animal?');
    // The read answers now: the newest clarify call with no result is the next one
    bind.release();
    await new Promise((resolve) => setTimeout(resolve, 200));
    await answer(c, { id: next.id, answers: answers(['an otter']) });
    // The first answer's reply is lost: what Hermes took for it must not be read from the next call
    harness.fake.dropConnections();
    const outcome = await pending.catch((err: unknown) => err);
    expect(JSON.stringify(outcome)).not.toContain('an otter');
    const ended = await resolved(c, record.id);
    expect(JSON.stringify(ended)).not.toContain('an otter');
    reply.release();
  });

  it('answers within its budget while Hermes holds the answer, and reports the answer once Hermes confirms it', async () => {
    const harness = await start();
    const c = await harness.client();
    const { record, run } = await ask(c, harness, [clarifyStep(capturedClarify('choice')), { complete: 'green' }], 'Hermes holds the answer.');
    // Hermes holds the answer's request open (it answers once it can)
    const slow = harness.fake.holdNext('POST', '/v1/runs/:runId/clarify');
    const started = Date.now();
    const pending = c.request('question.resolve', { id: record.id, answers: answers([GREEN]) }).catch((err: unknown) => err);
    await slow.reached;
    // Nerve gives a request 30 s; the sidecar answers well before that that the outcome will follow
    const reply = await Promise.race([pending, new Promise((resolve) => setTimeout(() => resolve('no reply yet'), 13_000))]);
    expect(reply).toMatchObject({ code: 'UNAVAILABLE', message: expect.stringContaining('the outcome will follow') });
    expect(Date.now() - started).toBeLessThan(12_000);
    // Another answer meanwhile is refused: the first is still on its way
    await expect(c.request('question.resolve', { id: record.id, answers: answers([BLUE]) })).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: 'this question is already being answered' });
    // Hermes takes it and confirms: every tab is told
    slow.release();
    expect(await resolved(c, record.id)).toEqual({ id: record.id, status: 'answered', answers: answers([GREEN]) });
    expect(run.answers.map((a) => a.value)).toEqual(['green']);
  }, 30_000);

  it('tries again to tie a question to its clarify call when a replayed event made the read stale', async () => {
    const harness = await start({ timing: { resumeReplayMs: 100 } });
    let c = await harness.client();
    const { record, run } = await ask(c, harness, [clarifyStep(capturedClarify('choice')), clarifyStep(capturedClarify('free')), { complete: 'ok' }], 'Replay comes during the read.');
    // The replay holds the question but not the start of its call
    run.backlog.splice(0, run.backlog.length, ...run.backlog.filter((item) => item.payload.event === 'clarify.request'));
    // The replay is held back at the restart, and the first read of the transcript too
    const stream = harness.fake.holdNext('GET', '/v1/runs/:runId/events');
    const bind = harness.fake.holdNext('GET', '/api/sessions/:id/messages');
    const reads = () => harness.fake.requests.filter((r) => r.method === 'GET' && /\/messages$/.test(r.path)).length;
    await harness.restart();
    c = await harness.client();
    await bind.reached;
    const before = reads();
    // The replayed request arrives while the read waits, then the read answers
    stream.release();
    await new Promise((resolve) => setTimeout(resolve, 200));
    bind.release();
    expect((await listed(c, 1)).map((q) => q.id)).toEqual([record.id]);
    // The stale read is not kept, and the check reads again while Hermes still waits on the question
    await waitUntil(() => reads() > before, 5_000, 'another read of the transcript');
    await new Promise((resolve) => setTimeout(resolve, 100));
    const read = harness.fake.holdNext('GET', '/api/sessions/:id/messages');
    await lostThenTaken(c, harness, run, { id: record.id, answers: answers([GREEN]) });
    await read.reached;
    await requested(c, 1);
    read.release();
    expect(await resolved(c, record.id)).toEqual({ id: record.id, status: 'answered', answers: answers([GREEN]) });
  });

  it('finds what Hermes took on a session that was rotated', async () => {
    const harness = await start();
    const c = await harness.client();
    const { record, run } = await ask(c, harness, [clarifyStep(capturedClarify('choice')), { complete: 'green' }], 'Rotated, then the reply is lost.');
    harness.fake.store.rotate(run.sessionId);
    await lostThenTaken(c, harness, run, { id: record.id, answers: answers([GREEN]) });
    expect(await resolved(c, record.id)).toEqual({ id: record.id, status: 'answered', answers: answers([GREEN]) });
  });

  it('never sends a client a configured secret typed into an answer, and gives it to Hermes as typed', async () => {
    const harness = await start();
    const c = await harness.client();
    await c.request('sessions.messages.subscribe', { key: MAIN });
    const { key, record, run } = await ask(c, harness, [clarifyStep(capturedClarify('free')), { complete: 'ok' }], 'A secret in the answer.');
    const typed = `my token is ${TEST_TOKEN}`;
    const result = await answer(c, { id: record.id, answers: answers([typed]) });
    expect(run.answers.map((a) => a.value)).toEqual([typed]);
    const event = await resolved(c, record.id);
    expect(JSON.stringify(result)).not.toContain(TEST_TOKEN);
    expect(JSON.stringify(event)).not.toContain(TEST_TOKEN);
    expect(event).toEqual({ id: record.id, status: 'answered', answers: answers(['my token is [redacted]']) });
    await c.waitForRunEnd(key);
    type Row = { toolName?: string; content: Array<{ text: string }>; __openclaw: { id: string } };
    const history = await c.request('chat.history', { sessionKey: MAIN }) as { messages: Row[] };
    const row = history.messages.find((m) => m.toolName === 'clarify')!;
    const whole = await c.request('chat.message.get', { sessionKey: MAIN, messageId: row.__openclaw.id }) as { message: Row };
    const delivered = () => c.events.find((e) => e.event === 'session.message'
      && (e.payload as { messageId: string }).messageId === row.__openclaw.id);
    await c.waitFor(() => Boolean(delivered()), 5000, 'clarify result in session.message');
    for (const entry of [row, whole.message, (delivered()!.payload as { message: Row }).message]) {
      expect(JSON.parse(entry.content[0].text)).toMatchObject({ responses: [{ user_response: 'my token is [redacted]' }] });
      expect(JSON.stringify(entry)).not.toContain(TEST_TOKEN);
    }
  });

  it('reports a question cancelled when the run is stopped while an answer Hermes never replied to was on its way', async () => {
    const harness = await start();
    const c = await harness.client();
    const { key, record } = await ask(c, harness, [clarifyStep(capturedClarify('choice')), { complete: 'never' }], 'Stopped while answering.');
    const held = harness.fake.holdNext('POST', '/v1/runs/:runId/clarify');
    const pending = c.request('question.resolve', { id: record.id, answers: answers([GREEN]) });
    await held.reached;
    await c.request('chat.abort', { sessionKey: MAIN });
    await c.waitForRunEnd(key);
    harness.fake.dropConnections();
    await expect(pending).rejects.toMatchObject({ code: 'NOT_FOUND', message: expect.stringContaining('no longer pending') });
    expect(await resolved(c, record.id)).toEqual({ id: record.id, status: 'cancelled' });
    held.release();
  });

  it('keeps a question answerable when Hermes answered an answer with an error, and takes the answer again', async () => {
    const harness = await start();
    const c = await harness.client();
    const { record, run } = await ask(c, harness, [clarifyStep(capturedClarify('choice')), { complete: 'green' }], 'Hermes hiccups.');
    harness.fake.failNext('POST', '/v1/runs/:runId/clarify', 503, { code: 'server_error' });
    await expect(c.request('question.resolve', { id: record.id, answers: answers([GREEN]) })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect((await list(c)).map((q) => q.id)).toEqual([record.id]);
    await answer(c, { id: record.id, answers: answers([GREEN]) });
    expect(run.answers.map((a) => a.value)).toEqual(['green']);
  });

  it('keeps a question answerable when an answer never reached Hermes, and takes the next one', async () => {
    const harness = await start();
    const c = await harness.client();
    const { record, run } = await ask(c, harness, [clarifyStep(capturedClarify('choice')), { complete: 'blue' }], 'The first answer is lost on the way.');
    // The first answer is held before Hermes reads it, and its connection is cut: no reply
    const lost = harness.fake.holdNext('POST', '/v1/runs/:runId/clarify');
    const first = c.request('question.resolve', { id: record.id, answers: answers([GREEN]) });
    await lost.reached;
    harness.fake.dropConnections();
    await expect(first).rejects.toMatchObject({ code: 'UNAVAILABLE', message: 'Hermes did not confirm the answer; try again' });
    expect((await list(c)).map((q) => q.id)).toEqual([record.id]);
    // The retry, while the question still waits, is sent and confirmed
    await expect(answer(c, { id: record.id, answers: answers([BLUE]) })).resolves.toEqual({ status: 'answered', answers: answers([BLUE]) });
    expect(await resolved(c, record.id)).toEqual({ id: record.id, status: 'answered', answers: answers([BLUE]) });
    // The lost one arrives late and is refused: Hermes took only the retry
    lost.release();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(run.answers.map((a) => a.value)).toEqual(['blue']);
  });
});

describe('many runs at once', () => {
  it('takes an answer while 32 runs stream their events', async () => {
    const STREAMS = 32;
    const harness = await start({
      env: { HERMES_SIDECAR_HERMES_TIMEOUT_MS: '2000' },
      seed: (fake) => {
        for (let i = 0; i < STREAMS; i++) fake.store.createSession({ id: `hq-busy-${i}`, title: `busy ${i}` });
      },
    });
    const c = await harness.client();
    // Run 0 asks; the other 31 stream and wait, each holding an event stream open
    harness.fake.store.scripts.push([clarifyStep(capturedClarify('choice')), { complete: 'green' }]);
    await c.request('chat.send', { sessionKey: 'agent:hermes:direct:hq-busy-0', message: 'busy 0', idempotencyKey: 'hq-busy-0' });
    const record = await requested(c);
    for (let i = 1; i < STREAMS; i++) {
      harness.fake.store.scripts.push([{ gate: 'busy' }]);
      await c.request('chat.send', { sessionKey: `agent:hermes:direct:hq-busy-${i}`, message: `busy ${i}`, idempotencyKey: `hq-busy-${i}` });
    }
    await waitUntil(() => [...harness.fake.store.runs.values()].filter((r) => r.subscribers.size > 0).length >= STREAMS, 5_000, 'every stream open');
    const started = Date.now();
    await expect(answer(c, { id: record.id, answers: answers([GREEN]) })).resolves.toEqual({ status: 'answered', answers: answers([GREEN]) });
    expect(Date.now() - started).toBeLessThan(1_000);
    harness.fake.store.openGate('busy');
  }, 30_000);
});

describe('who sees questions', () => {
  it('sends question events only to connections that may answer questions, as OpenClaw does', async () => {
    const harness = await start();
    const operator = await harness.client();
    const reader = await harness.client({ scopes: ['operator.read', 'operator.write'] });
    const answerer = await harness.client({ scopes: ['operator.questions'] });
    const { record } = await ask(operator, harness, [clarifyStep(capturedClarify('choice')), { complete: 'x' }], 'Who sees this?');
    await requested(answerer);
    await expect(reader.request('question.list')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await answer(answerer, { id: record.id, cancel: true });
    await resolved(operator, record.id);
    expect(reader.events.filter((e) => String(e.event).startsWith('question.'))).toEqual([]);
  });
});

describe('a restart while a question waits', () => {
  it('lists the question again after the run is resumed, and the answer reaches Hermes', async () => {
    const harness = await start();
    let c = await harness.client();
    const { key, record, run } = await ask(c, harness, [clarifyStep(capturedClarify('choice')), { delta: 'green' }, { complete: 'green' }], 'Ask across a restart.');
    await harness.restart();
    c = await harness.client();
    const again = await listed(c, 1);
    expect(again.map((q) => q.id)).toEqual([record.id]);
    expect(again[0].questions).toEqual(record.questions);
    // The time it was asked comes from the replayed event
    expect(Math.abs(again[0].createdAtMs - record.createdAtMs)).toBeLessThan(50);
    await answer(c, { id: record.id, answers: answers([GREEN]) });
    expect(run.answers.map((a) => a.value)).toEqual(['green']);
    await c.waitForRunEnd(key);
    expect(await list(c)).toEqual([]);
  });

  it('finds the question in the run\'s pending_controls when the replay no longer holds it', async () => {
    // With nothing to replay, startup would wait its whole replay budget for the run
    const harness = await start({ timing: { resumeReplayMs: 100 } });
    let c = await harness.client();
    const { record, run } = await ask(c, harness, [clarifyStep(capturedClarify('free')), { complete: 'ok' }], 'Ask, then lose the backlog.');
    // Hermes keeps the last 1000 events of a run: here none of this run's are left
    run.backlog.splice(0);
    await harness.restart();
    c = await harness.client();
    const [again] = await listed(c, 1);
    expect(again.id).toBe(record.id);
    expect(again.questions[0].question).toBe('What is your favourite animal?');
    await answer(c, { id: record.id, answers: answers(['an otter']) });
    expect(run.answers.map((a) => a.value)).toEqual(['an otter']);
  });

  it('tries the check again when Hermes cannot answer it at the restart', async () => {
    const harness = await start({ timing: { resumeReplayMs: 100 } });
    let c = await harness.client();
    const { record, run } = await ask(c, harness, [clarifyStep(capturedClarify('free')), { complete: 'ok' }], 'Ask, then Hermes stumbles at the restart.');
    run.backlog.splice(0);
    // The first read of the run's status at the restart fails
    harness.fake.failNext('GET', '/v1/runs/:runId', 503, { code: 'server_error' });
    await harness.restart();
    c = await harness.client();
    expect((await listed(c, 1)).map((q) => q.id)).toEqual([record.id]);
  });

  it('checks every run after a restart, more than it checks at once', async () => {
    const count = MAX_RECONCILES + 2;
    const harness = await start({
      timing: { resumeReplayMs: 100 },
      seed: (fake) => {
        for (let i = 0; i < count; i++) fake.store.createSession({ id: `hq-many-${i}`, title: `many ${i}` });
      },
    });
    let c = await harness.client();
    // Every run waits; the last two (checked last at the restart) ask a question
    for (let i = 0; i < count; i++) {
      harness.fake.store.scripts.push(i < MAX_RECONCILES ? [{ gate: 'many' }] : [clarifyStep(capturedClarify('free')), { complete: 'ok' }]);
      await c.request('chat.send', { sessionKey: `agent:hermes:direct:hq-many-${i}`, message: `many ${i}`, idempotencyKey: `hq-many-${i}` });
    }
    await c.waitFor(() => questionEvents(c, 'question.requested').length === 2, 5_000, 'both questions');
    const before = (await list(c)).map((q) => q.id).sort();
    // Hermes' backlog no longer holds the two prompts: only pending_controls shows them
    for (const run of harness.fake.store.runs.values()) if (run.pending.length > 0) run.backlog.splice(0);
    await harness.restart();
    c = await harness.client();
    expect((await listed(c, 2)).map((q) => q.id).sort()).toEqual(before);
    harness.fake.store.openGate('many');
  }, 20_000);

  it('does not list a replayed question before the run\'s check says Hermes still waits on it', async () => {
    const harness = await start();
    let c = await harness.client();
    const { record, run } = await ask(c, harness, [clarifyStep(capturedClarify('choice')), { gate: 'after-answer' }, { complete: 'done' }], 'Answered, replay stops short.');
    await answer(c, { id: record.id, answers: answers([BLUE]) });
    // The replay holds the prompt but not yet its settle, and the check of the run is slow
    const settles = run.backlog.filter((item) => item.payload.event === 'clarify.settled');
    expect(settles).toHaveLength(1);
    run.backlog.splice(run.backlog.indexOf(settles[0]), 1);
    const held = harness.fake.holdNext('GET', '/v1/runs/:runId');
    await harness.restart();
    c = await harness.client();
    await held.reached;
    expect(await list(c)).toEqual([]);
    held.release();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await list(c)).toEqual([]);
    expect(questionEvents(c, 'question.requested')).toEqual([]);
    expect(questionEvents(c, 'question.resolved')).toEqual([]);
    harness.fake.store.openGate('after-answer');
  });

  it('does not bring back a question that was answered before the restart', async () => {
    const harness = await start();
    let c = await harness.client();
    const { record } = await ask(c, harness, [clarifyStep(capturedClarify('choice')), { gate: 'after-answer' }, { complete: 'done' }], 'Answered, then restart.');
    await answer(c, { id: record.id, answers: answers([BLUE]) });
    await harness.restart();
    c = await harness.client();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await list(c)).toEqual([]);
    expect(questionEvents(c, 'question.requested')).toEqual([]);
    harness.fake.store.openGate('after-answer');
  });

  it('reconciles pending_controls on renewal and drops a settled ghost instead of renewing forever', async () => {
    const harness = await start({ env: { HERMES_SIDECAR_QUESTIONS_TIMEOUT_S: '1' } });
    const c = await harness.client();
    const { record, run } = await ask(c, harness, [clarifyStep(capturedClarify('choice')), { gate: 'ghost-done' }, { complete: 'ok' }], 'Ghost settle.');
    // Drop the pending control on Hermes without emitting clarify.settled on the stream.
    run.pending.splice(0);
    const ended = await resolved(c, record.id, 3_000);
    expect(ended).toMatchObject({ id: record.id, status: 'expired' });
    expect(questionEvents(c, 'question.requested')).toHaveLength(1);
    expect(await list(c)).toEqual([]);
    harness.fake.store.openGate('ghost-done');
  });
});
