/**
 * HS-01: the session lifecycle (`sessions.create`, `.patch`, `.delete`, `.reset`, `.get`, `.send`)
 * and the `sessions.list` fields they change, against the fake Hermes.
 *
 * The params are the ones Nerve sends (src/features/chat/components/useModelEffort.ts,
 * src/contexts/SessionContext.tsx, src/contexts/ChatContext.tsx, server/lib/subagent-spawn.ts,
 * server/lib/kanban-subagent-fallback.ts, server/routes/kanban.ts), and the answers are checked
 * against the published schema where it has a definition (test/fixtures/protocol/sessions.schema.json).
 */
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { EFFORT_LEVELS, MAX_LIFE, MAX_PREFS, modelOptionsFor, parseChoices, parseLife, parseSendEffort, runOptionsFor, runOutcome, type RunEnd } from '../../src/methods/sessions.js';
import type { SendRecord } from '../../src/state/store.js';
import { autoTitles } from '../fake-hermes/sessions.js';
import { startHarness, type GatewayClient, type Harness } from '../helpers/harness.js';
import { expectValidPayload } from '../helpers/schema.js';

let h: Harness;
afterEach(async () => {
  await h?.close();
});

const MAIN = 'agent:hermes:main';
const child = () => `agent:hermes:subagent:${randomUUID()}`;

type Row = Record<string, unknown> & { key: string; sessionId?: string };
type List = { count: number; sessions: Row[] };

async function rowOf(c: GatewayClient, key: string, params: Record<string, unknown> = {}): Promise<Row | undefined> {
  const list = await c.request('sessions.list', { limit: 200, ...params }) as List;
  for (const r of list.sessions) expectValidPayload('sessions', 'SessionRow', r);
  return list.sessions.find((r) => r.key === key);
}

/** The bodies of the runs the sidecar posted, oldest first. */
/**
 * Wait for what a reset left to do on the key (the label move, after the answer): a request on the
 * key runs after it (src/methods/sessions.ts `exclusive`).
 */
async function settled(c: GatewayClient, key: string): Promise<void> {
  await c.request('sessions.patch', { key });
}

function runBodies(): Array<Record<string, unknown>> {
  return h.fake.requests
    .filter((r) => r.method === 'POST' && r.path === '/v1/runs')
    .map((r) => r.body as Record<string, unknown>);
}

function hermesIdOf(key: string): string {
  const id = h.sidecar.ctx.state.session(key)?.sessionId;
  if (!id) throw new Error(`${key} has no Hermes session`);
  return id;
}

describe('sessions.create', () => {
  it('maps a key Nerve chose to a new Hermes session titled with the label, before anything is sent', async () => {
    h = await startHarness();
    const c = await h.client();
    const key = child();
    // server/lib/kanban-subagent-fallback.ts
    const params = { key, parentSessionKey: MAIN, label: 'kb-fix-login-v1-1796000000000', model: 'opencode-go/glm-5.3' };
    expectValidPayload('sessions', 'SessionsCreateParams', params);
    const created = await c.request('sessions.create', params) as Record<string, unknown>;
    expectValidPayload('sessions', 'SessionsCreateResult', created);
    const id = hermesIdOf(key);
    expect(created).toMatchObject({ ok: true, key, sessionId: id });
    expect(h.fake.store.sessions.get(id)?.title).toBe('kb-fix-login-v1-1796000000000');
    expect(h.fake.requests.filter((r) => r.method === 'POST' && r.path === '/api/sessions')).toHaveLength(1);

    const r = await rowOf(c, key);
    expect(r).toMatchObject({
      key,
      sessionId: id,
      label: 'kb-fix-login-v1-1796000000000',
      parentSessionKey: MAIN,
      spawnedBy: MAIN,
      createdVia: 'spawn',
      model: 'glm-5.3',
      modelProvider: 'opencode-go',
      modelSelectionLocked: false,
      hasActiveRun: false,
    });
    // Nothing has run yet: no run outcome, so a poller does not take it for done
    expect(r?.status).toBeUndefined();
    // The tree: children of the main conversation
    const children = await c.request('sessions.list', { spawnedBy: MAIN }) as List;
    expect(children.sessions.map((s) => s.key)).toEqual([key]);
  });

  it('runs the new session\'s turns with its model and effort, and its row says when the run is done', async () => {
    h = await startHarness();
    const c = await h.client();
    const key = child();
    await c.request('sessions.create', { key, parentSessionKey: MAIN, label: 'Research', model: 'opencode-go/deepseek-v4.1-flash' });
    h.fake.store.scripts.push([{ gate: 'answer' }, { complete: 'The answer is 42.' }]);
    // server/lib/subagent-spawn.ts launchDirect
    const sendParams = { key, message: 'Find the answer.', thinking: 'high', idempotencyKey: `subagent-spawn:${Date.now()}:abcd1234` };
    expectValidPayload('sessions', 'SessionsSendParams', sendParams);
    const ack = await c.request('sessions.send', sendParams) as { runId: string; status: string };
    expect(ack).toEqual({ runId: sendParams.idempotencyKey, status: 'started' });
    expect(runBodies().at(-1)).toMatchObject({
      session_id: hermesIdOf(key),
      model: 'deepseek-v4.1-flash',
      provider: 'opencode-go',
      model_options: { reasoning: { enabled: true, effort: 'high' } },
    });
    expect(await rowOf(c, key)).toMatchObject({ status: 'running', hasActiveRun: true, thinkingLevel: 'high' });
    h.fake.store.openGate('answer');
    await c.waitForRunEnd(ack.runId);
    const done = await rowOf(c, key, { activeMinutes: 24 * 60 });
    expect(done).toMatchObject({ status: 'done', hasActiveRun: false, endedAt: expect.any(Number) });
    // server/routes/kanban.ts readFallbackChildMessages
    const read = await c.request('sessions.get', { key, limit: 3, includeTools: true }) as { messages: Array<Record<string, unknown>> };
    const last = read.messages.at(-1)!;
    expect(last).toMatchObject({ role: 'assistant', __openclaw: { runId: ack.runId, runTerminal: true } });
  });

  it('takes a key that already has a session as it is, and a missing key gets a direct key', async () => {
    h = await startHarness({ seed: (fake) => fake.store.seedTurn(fake.store.createSession({ id: 'kept_one' }).id, 'q', 'a') });
    const c = await h.client();
    const adopted = await c.request('sessions.create', { key: 'agent:hermes:direct:kept_one', thinkingLevel: 'low' }) as Record<string, unknown>;
    expect(adopted).toMatchObject({ ok: true, key: 'agent:hermes:direct:kept_one', sessionId: 'kept_one' });
    expect(h.fake.requests.filter((r) => r.method === 'POST' && r.path === '/api/sessions')).toHaveLength(0);
    expect(await rowOf(c, 'agent:hermes:direct:kept_one')).toMatchObject({ thinkingLevel: 'low' });

    const fresh = await c.request('sessions.create', { label: 'No key given' }) as { key: string; sessionId: string };
    expect(fresh.key).toBe(`agent:hermes:direct:${fresh.sessionId}`);
    expect(await rowOf(c, fresh.key)).toMatchObject({ label: 'No key given', createdVia: 'operator' });

    // The main conversation: made on demand, never a second one
    const main = await c.request('sessions.create', { key: MAIN }) as { sessionId: string };
    expect(await c.request('sessions.create', { key: MAIN })).toMatchObject({ sessionId: main.sessionId });
  });

  it('refuses what it cannot do, and creates nothing then', async () => {
    h = await startHarness({ seed: (fake) => { fake.store.createSession({ id: 'titled', title: 'Taken title' }); } });
    const c = await h.client();
    const sessionsMade = () => h.fake.store.sessions.size;
    const before = sessionsMade();
    const refusals: Array<[Record<string, unknown>, RegExp]> = [
      [{ key: child(), label: 'Taken title' }, /Hermes refused the title: Title 'Taken title' is already in use/],
      [{ key: child(), label: 'x'.repeat(101) }, /Title too long \(101 chars, max 100\)/],
      [{ key: child(), parentSessionKey: MAIN, fork: true, message: 'go' }, /cannot set fork, message/],
      [{ key: child(), model: 'glm-5.3' }, /model must be a model reference/],
      [{ key: child(), thinkingLevel: 'adaptive' }, /Hermes has no effort "adaptive"/],
      [{ key: 'agent:other:subagent:1' }, /does not belong to agent hermes/],
      [{ key: child(), agentId: 'main' }, /unknown agent id/],
      [{ key: 'agent:hermes:direct:never_was' }, /names a Hermes session that does not exist/],
      [{ key: MAIN, parentSessionKey: MAIN }, /parentSessionKey cannot/],
    ];
    for (const [params, message] of refusals) {
      await expect(c.request('sessions.create', params), JSON.stringify(params)).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringMatching(message) });
    }
    expect(sessionsMade()).toBe(before);
  });
});

describe('sessions.patch', () => {
  it('renames through the Hermes title, and refuses a title another session holds', async () => {
    h = await startHarness({ seed: (fake) => { fake.store.createSession({ id: 'other', title: 'Busy name' }); } });
    const c = await h.client();
    const key = child();
    await c.request('sessions.create', { key, label: 'First name' });
    // src/contexts/SessionContext.tsx renameSession
    const params = { key, label: 'Second name' };
    expectValidPayload('sessions', 'SessionsPatchParams', params);
    const answer = await c.request('sessions.patch', params) as { ok: boolean; entry: Row };
    expect(answer).toMatchObject({ ok: true, key, entry: { label: 'Second name' } });
    expectValidPayload('sessions', 'SessionRow', answer.entry);
    expect(h.fake.store.sessions.get(hermesIdOf(key))?.title).toBe('Second name');
    await expect(c.request('sessions.patch', { key, label: 'Busy name' })).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
      message: "Hermes refused the title: Title 'Busy name' is already in use by session other",
    });
    expect(h.fake.store.sessions.get(hermesIdOf(key))?.title).toBe('Second name');
    await c.request('sessions.patch', { key, label: null });
    expect(h.fake.store.sessions.get(hermesIdOf(key))?.title).toBeNull();
    await c.request('sessions.patch', { key, pinned: true, unread: false });
    expect(h.fake.store.sessions.get(hermesIdOf(key))?.extra.pinned).toBe(true);
  });

  it('picks the model and the effort of every later run, and goes back to Hermes\' own with null', async () => {
    h = await startHarness();
    const c = await h.client();
    // Before the main conversation's first send: kept, and used by that send
    const answer = await c.request('sessions.patch', { key: MAIN, model: 'opencode-go/glm-5.3' });
    expect(answer).toMatchObject({ ok: true, resolved: { modelProvider: 'opencode-go', model: 'glm-5.3' } });
    await c.request('sessions.patch', { key: MAIN, thinkingLevel: 'xhigh' });
    expect(await rowOf(c, MAIN)).toMatchObject({ model: 'glm-5.3', modelProvider: 'opencode-go', thinkingLevel: 'xhigh' });
    await c.request('chat.send', { sessionKey: MAIN, message: 'one', idempotencyKey: 'p-1' });
    await c.waitForRunEnd('p-1');
    expect(runBodies().at(-1)).toMatchObject({ model: 'glm-5.3', provider: 'opencode-go', model_options: { reasoning: { enabled: true, effort: 'xhigh' } } });

    // "off" turns reasoning off; null goes back to Hermes' configured model and effort
    await c.request('sessions.patch', { key: MAIN, thinkingLevel: 'off' });
    await c.request('chat.send', { sessionKey: MAIN, message: 'two', idempotencyKey: 'p-2' });
    await c.waitForRunEnd('p-2');
    expect(runBodies().at(-1)).toMatchObject({ model_options: { reasoning: { enabled: false } } });
    expect(await c.request('sessions.patch', { key: MAIN, model: null, thinkingLevel: null }))
      .toMatchObject({ entry: { modelInherited: true } });
    await c.request('chat.send', { sessionKey: MAIN, message: 'three', idempotencyKey: 'p-3' });
    await c.waitForRunEnd('p-3');
    const last = runBodies().at(-1)!;
    expect(last.model).toBeUndefined();
    expect(last.provider).toBeUndefined();
    expect(last.model_options).toBeUndefined();
    const row = await rowOf(c, MAIN);
    expect(row?.thinkingLevel).toBeUndefined();
    expect(row?.modelInherited).toBe(true);
    expect(row?.model).toBeUndefined();
    // Every level Hermes has, none it lacks
    expect(row?.thinkingLevels).toEqual(EFFORT_LEVELS.map((id) => ({ id, label: id })));
    expect(row?.thinkingDefault).toBeUndefined();
  });

  it('keeps the choices across a restart', async () => {
    h = await startHarness();
    const c = await h.client();
    await c.request('sessions.patch', { key: MAIN, model: 'opencode-go/glm-5.3', thinkingLevel: 'low' });
    await h.sidecar.ctx.state.flush();
    await h.restart();
    const again = await h.client();
    await again.request('chat.send', { sessionKey: MAIN, message: 'after restart', idempotencyKey: 'r-1' });
    await again.waitForRunEnd('r-1');
    expect(runBodies().at(-1)).toMatchObject({ model: 'glm-5.3', provider: 'opencode-go', model_options: { reasoning: { effort: 'low' } } });
  });

  it('refuses a field Hermes cannot carry, by name, and changes nothing', async () => {
    h = await startHarness();
    const c = await h.client();
    const key = child();
    await c.request('sessions.create', { key, label: 'Kept' });
    const id = hermesIdOf(key);
    const patchesBefore = () => h.fake.requests.filter((r) => r.method === 'PATCH').length;
    const n = patchesBefore();
    // src/lib/nativeModelSelection.ts nativePermissionsPatch: a harness change Hermes has no part in
    await expect(c.request('sessions.patch', {
      key, model: 'acp-antigravity/gemini-x', agentRuntime: 'acp-antigravity', nativeRuntimeConsent: 'acp-antigravity', label: 'Changed',
    })).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: 'sessions.patch: the Hermes sidecar cannot set agentRuntime, nativeRuntimeConsent' });
    for (const [params, message] of [
      [{ key, fastMode: true }, /cannot set fastMode/],
      [{ key, thinkingLevel: 'adaptive' }, /Hermes has no effort "adaptive"; it offers off, minimal, low, medium, high, xhigh, max, ultra/],
      [{ key, model: 'no-slash' }, /model must be a model reference/],
      [{ key, label: '' }, /label must not be empty/],
      [{ key, pinned: 'yes' }, /pinned must be a boolean/],
    ] as Array<[Record<string, unknown>, RegExp]>) {
      await expect(c.request('sessions.patch', params)).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringMatching(message) });
    }
    expect(patchesBefore()).toBe(n);
    expect(h.fake.store.sessions.get(id)?.title).toBe('Kept');
    expect((await rowOf(c, key))?.model).toBeUndefined();
    // A null for a setting Hermes never had asks for nothing
    await expect(c.request('sessions.patch', { key, contextWindow: null })).resolves.toMatchObject({ ok: true });
  });

  it('answers an unknown key, a session deleted in Hermes and a changed session as such', async () => {
    h = await startHarness();
    const c = await h.client();
    await expect(c.request('sessions.patch', { key: child(), model: 'opencode-go/glm-5.3' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const key = child();
    await c.request('sessions.create', { key, label: 'Soon gone' });
    const id = hermesIdOf(key);
    await expect(c.request('sessions.patch', { key, label: 'x', expectedSessionId: 'another' })).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringMatching(/changed/) });
    // Deleted in Hermes' own app: the key lets it go
    h.fake.store.deleteSession(id);
    await expect(c.request('sessions.patch', { key, label: 'x' })).rejects.toMatchObject({ code: 'NOT_FOUND', message: expect.stringMatching(/deleted/) });
    expect(h.sidecar.ctx.state.session(key)).toBeNull();
  });
});

describe('sessions.delete', () => {
  it('never deletes the main conversation, with OpenClaw\'s words', async () => {
    h = await startHarness();
    const c = await h.client();
    await c.request('sessions.create', { key: MAIN });
    await expect(c.request('sessions.delete', { key: MAIN, deleteTranscript: true })).rejects.toMatchObject({
      code: 'INVALID_REQUEST', message: 'Cannot delete the main session (agent:hermes:main).',
    });
    expect(h.fake.store.sessions.has(hermesIdOf(MAIN))).toBe(true);
  });

  it('deletes the Hermes session and forgets the key; Hermes fences the id', async () => {
    h = await startHarness();
    const c = await h.client();
    const key = child();
    await c.request('sessions.create', { key, parentSessionKey: MAIN, label: 'Done with it', model: 'opencode-go/glm-5.3' });
    const id = hermesIdOf(key);
    const params = { key, deleteTranscript: true };
    expectValidPayload('sessions', 'SessionsDeleteParams', params);
    const answer = await c.request('sessions.delete', params);
    expectValidPayload('sessions', 'SessionsDeleteResult', answer);
    expect(answer).toEqual({ ok: true, key, deleted: true, archived: [] });
    expect(h.fake.store.sessions.has(id)).toBe(false);
    expect(h.fake.store.fenced.has(id)).toBe(true);
    expect(h.sidecar.ctx.state.session(key)).toBeNull();
    expect(await rowOf(c, key)).toBeUndefined();
    // Gone: another delete deletes nothing; a send is refused; the key's choices went with it
    expect(await c.request('sessions.delete', params)).toEqual({ ok: true, key, deleted: false, archived: [] });
    // Also for a client that names the session it saw: it is gone, not "changed"
    expect(await c.request('sessions.delete', { key, expectedSessionId: id })).toEqual({ ok: true, key, deleted: false, archived: [] });
    await expect(c.request('sessions.send', { key, message: 'hello?' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await c.request('sessions.list', { spawnedBy: MAIN })).toMatchObject({ count: 0 });
  });

  it('takes the whole compression lineage with it', async () => {
    h = await startHarness({
      seed: (fake) => {
        const root = fake.store.createSession({ id: 'rot_root', title: 'Rotated' });
        fake.store.seedTurn(root.id, 'q1', 'a1');
        const tip = fake.store.rotate(root.id);
        fake.store.seedTurn(tip.id, 'q2', 'a2');
      },
    });
    const c = await h.client();
    const list = await c.request('sessions.list', {}) as List;
    const r = list.sessions.find((s) => s.label === 'Rotated')!;
    await c.request('sessions.delete', { key: r.key });
    expect([...h.fake.store.sessions.values()].filter((s) => s.rootId === 'rot_root')).toEqual([]);
  });

  it('refuses while a run goes, and what it cannot do', async () => {
    h = await startHarness();
    const c = await h.client();
    const key = child();
    await c.request('sessions.create', { key });
    h.fake.store.scripts.push([{ gate: 'release' }, { complete: 'ok' }]);
    const ack = await c.request('sessions.send', { key, message: 'wait', idempotencyKey: 'busy-1' }) as { runId: string };
    await expect(c.request('sessions.delete', { key })).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringMatching(/stop it/) });
    h.fake.store.openGate('release');
    await c.waitForRunEnd(ack.runId);
    // A turn Hermes runs for its own app holds the session too (409 session_active_turn)
    h.fake.store.scripts.push([{ hang: true }]);
    h.fake.store.startRun(hermesIdOf(key), 'from the Hermes app');
    await expect(c.request('sessions.delete', { key })).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringMatching(/Hermes is running a turn/) });
    await expect(c.request('sessions.delete', { key, deleteTranscript: false })).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringMatching(/deleteTranscript: false/) });
    await expect(c.request('sessions.delete', { key, archivedOnly: true })).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringMatching(/cannot set archivedOnly/) });
    await expect(c.request('sessions.delete', { key, expectedSessionId: 'not-it' })).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringMatching(/changed/) });
  });
});

describe('sessions.reset', () => {
  it('starts a new Hermes session under the same key; the old one stays, listed under its own key', async () => {
    h = await startHarness();
    const c = await h.client();
    await c.request('chat.send', { sessionKey: MAIN, message: 'remember PELICAN', idempotencyKey: 'before-reset' });
    await c.waitForRunEnd('before-reset');
    const old = hermesIdOf(MAIN);
    const held = await c.request('chat.history', { sessionKey: MAIN, limit: 1 }) as { sessionId: string; olderCursor: string; messages: unknown[] };
    expect(held.sessionId).toBe(old);
    // src/contexts/ChatContext.tsx confirmReset
    const params = { key: MAIN };
    expectValidPayload('sessions', 'SessionsResetParams', params);
    const answer = await c.request('sessions.reset', params) as { ok: boolean; sessionId: string };
    expect(answer.ok).toBe(true);
    expect(answer.sessionId).not.toBe(old);
    expect(hermesIdOf(MAIN)).toBe(answer.sessionId);
    // Every tab is told to read again; the read names another session, empty, so Nerve drops what it holds
    await c.waitFor(() => c.events.some((e) => e.event === 'sessions.changed' && (e.payload as { reason?: string }).reason === 'reset'));
    expect(c.events.find((e) => e.event === 'sessions.changed' && (e.payload as { reason?: string }).reason === 'reset')?.payload)
      .toMatchObject({ sessionKey: MAIN, phase: 'message' });
    const after = await c.request('chat.history', { sessionKey: MAIN }) as { sessionId: string; messages: unknown[] };
    expect(after).toMatchObject({ sessionId: answer.sessionId, messages: [] });
    // A cursor from before the reset: a fresh tail, marked
    expect(await c.request('chat.history', { sessionKey: MAIN, cursor: held.olderCursor })).toMatchObject({ windowReset: true, messages: [] });
    // The old conversation is kept, and is a conversation of its own now
    expect(h.fake.store.sessions.has(old)).toBe(true);
    const oldRow = await rowOf(c, `agent:hermes:direct:${old}`);
    expect(oldRow).toMatchObject({ sessionId: old });
    expect(await c.request('chat.history', { sessionKey: `agent:hermes:direct:${old}` })).toMatchObject({ messages: expect.arrayContaining([expect.objectContaining({ role: 'user' })]) });
  });

  it('stops the run going, keeps the model and effort, and keeps the label it was given', async () => {
    h = await startHarness();
    const c = await h.client();
    const key = child();
    await c.request('sessions.create', { key, parentSessionKey: MAIN, label: 'Worker', model: 'opencode-go/glm-5.3', thinkingLevel: 'medium' });
    const old = hermesIdOf(key);
    h.fake.store.scripts.push([{ hang: true }]);
    const ack = await c.request('sessions.send', { key, message: 'long task', idempotencyKey: 'to-stop' }) as { runId: string };
    await c.request('sessions.reset', { key, reason: 'reset' });
    await c.waitForRunEnd(ack.runId);
    expect(c.runKinds(ack.runId)).toContain('chat:aborted');
    const fresh = hermesIdOf(key);
    expect(fresh).not.toBe(old);
    await settled(c, key);
    expect(h.fake.store.sessions.get(fresh)?.title).toBe('Worker');
    expect(h.fake.store.sessions.get(old)?.title).toBeNull();
    // The run outcome is the new conversation's: none yet
    await c.waitFor(() => !h.sidecar.ctx.runs.isBusy(key));
    const r = await rowOf(c, key);
    expect(r).toMatchObject({ label: 'Worker', model: 'glm-5.3', thinkingLevel: 'medium', sessionId: fresh });
    expect(r?.status).toBeUndefined();
    await c.request('sessions.send', { key, message: 'again', idempotencyKey: 'after-reset' });
    await c.waitForRunEnd('after-reset');
    expect(runBodies().at(-1)).toMatchObject({ session_id: fresh, model: 'glm-5.3', model_options: { reasoning: { effort: 'medium' } } });
  });

  it('leaves the title Hermes made up with the old conversation; a label set in Nerve moves', async () => {
    h = await startHarness({ seed: (fake) => { autoTitles(fake).on = true; } });
    const c = await h.client();
    await c.request('chat.send', { sessionKey: MAIN, message: 'Run echo and rev command', idempotencyKey: 't-1' });
    await c.waitForRunEnd('t-1');
    const first = hermesIdOf(MAIN);
    // Hermes named the conversation itself: that is not a label, and the main row keeps none
    const before = await rowOf(c, MAIN);
    expect(before?.label).toBeUndefined();
    expect(before?.displayName).toBe('Run echo and rev command');
    const { sessionId: second } = await c.request('sessions.reset', { key: MAIN }) as { sessionId: string };
    expect(h.fake.store.sessions.get(first)?.title).toBe('Run echo and rev command');
    expect(h.fake.store.sessions.get(second)?.title).toBeNull();
    expect((await rowOf(c, `agent:hermes:direct:${first}`))?.label).toBe('Run echo and rev command');
    // A label the operator gave the conversation is its name, and stays with the key
    await c.request('sessions.patch', { key: MAIN, label: 'Ops desk' });
    expect(await rowOf(c, MAIN)).toMatchObject({ label: 'Ops desk' });
    const { sessionId: third } = await c.request('sessions.reset', { key: MAIN }) as { sessionId: string };
    await settled(c, MAIN);
    expect(h.fake.store.sessions.get(third)?.title).toBe('Ops desk');
    expect(h.fake.store.sessions.get(second)?.title).toBeNull();
    expect(await rowOf(c, MAIN)).toMatchObject({ label: 'Ops desk' });
  });

  it('answers a reset without waiting for its label to move', async () => {
    h = await startHarness();
    const c = await h.client();
    await c.request('sessions.create', { key: MAIN, label: 'Ops desk' });
    const first = hermesIdOf(MAIN);
    // Hermes is slow to let the old session's title go: the reset is done and answers anyway, with
    // the label on its row
    const clearing = h.fake.holdNext('PATCH', '/api/sessions/:id');
    const answer = await c.request('sessions.reset', { key: MAIN }) as { sessionId: string; entry: Row };
    expect(answer.entry).toMatchObject({ label: 'Ops desk', sessionId: answer.sessionId });
    await clearing.reached;
    expect(h.fake.store.sessions.get(first)?.title).toBe('Ops desk');
    clearing.release();
    await settled(c, MAIN);
    expect(h.fake.store.sessions.get(first)?.title).toBeNull();
    expect(h.fake.store.sessions.get(answer.sessionId)?.title).toBe('Ops desk');
    expect(h.sidecar.ctx.state.extension('sessions-life').get(MAIN)).toMatchObject({ label: 'Ops desk', labelOn: answer.sessionId });
  });

  it('keeps the label when the new session does not take it, and moves it at the next reset', async () => {
    h = await startHarness();
    const c = await h.client();
    await c.request('chat.send', { sessionKey: MAIN, message: 'first', idempotencyKey: 'lb-1' });
    await c.waitForRunEnd('lb-1');
    await c.request('sessions.patch', { key: MAIN, label: 'Ops desk' });
    const first = hermesIdOf(MAIN);
    // The old session lets the title go; the new one then refuses it
    const clearing = h.fake.holdNext('PATCH', '/api/sessions/:id');
    const resetting = c.request('sessions.reset', { key: MAIN });
    await clearing.reached;
    h.fake.failNext('PATCH', '/api/sessions/:id', 500);
    clearing.release();
    const { sessionId: second } = await resetting as { sessionId: string };
    expect(second).not.toBe(first);
    await settled(c, MAIN);
    expect(h.fake.store.sessions.get(first)?.title).toBe('Ops desk');
    expect(h.fake.store.sessions.get(second)?.title).toBeNull();
    expect(await rowOf(c, MAIN)).toMatchObject({ label: 'Ops desk', sessionId: second });
    // The next reset takes it from where it is
    const { sessionId: third } = await c.request('sessions.reset', { key: MAIN }) as { sessionId: string };
    await settled(c, MAIN);
    expect(h.fake.store.sessions.get(third)?.title).toBe('Ops desk');
    expect(h.fake.store.sessions.get(first)?.title).toBeNull();
    expect(await rowOf(c, MAIN)).toMatchObject({ label: 'Ops desk', sessionId: third });
  });

  it('refuses an unknown session and a changed one', async () => {
    h = await startHarness();
    const c = await h.client();
    await expect(c.request('sessions.reset', { key: child() })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await c.request('sessions.create', { key: MAIN });
    await expect(c.request('sessions.reset', { key: MAIN, expectedSessionId: 'old-one' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(c.request('sessions.reset', { key: MAIN, reason: 'wipe' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });
});

describe('sessions.get and sessions.send', () => {
  it('reads the newest entries whole, with or without tools; an unknown session reads as empty', async () => {
    h = await startHarness();
    const c = await h.client();
    h.fake.store.scripts.push([{ tool: 'terminal', preview: 'ls', args: { command: 'ls' }, result: 'a.txt' }, { complete: `${'word '.repeat(3_000)}end` }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'list and talk', idempotencyKey: 'g-1' });
    await c.waitForRunEnd('g-1');
    const all = await c.request('sessions.get', { key: MAIN, limit: 20, includeTools: true }) as { messages: Array<{ role: string; content: Array<{ type: string; text?: string }> }> };
    expect(all.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'toolResult', 'assistant']);
    // chat.history cuts text at 8000 characters; sessions.get does not, as OpenClaw's
    expect(all.messages.at(-1)!.content.find((b) => b.type === 'text')?.text?.endsWith('end')).toBe(true);
    const plain = await c.request('sessions.get', { sessionKey: MAIN, includeTools: false }) as { messages: Array<{ role: string }> };
    expect(plain.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(await c.request('sessions.get', { key: child() })).toEqual({ messages: [] });
  });

  it('sends by key as chat.send does: the main conversation is made on demand, any other key must exist', async () => {
    h = await startHarness();
    const c = await h.client();
    const ack = await c.request('sessions.send', { key: MAIN, message: 'report from a child' }) as { runId: string; status: string };
    expect(ack.status).toBe('started');
    expect(ack.runId).toMatch(/^[0-9a-f-]{36}$/);
    await c.waitForRunEnd(ack.runId);
    await expect(c.request('sessions.send', { key: child(), message: 'nobody' })).rejects.toMatchObject({ code: 'NOT_FOUND', message: expect.stringMatching(/session not found/) });
    await expect(c.request('sessions.send', { key: MAIN, message: '  ' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(c.request('sessions.send', { key: MAIN, message: 'x', attachments: [{ type: 'image' }] })).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringMatching(/attachments/) });
    await expect(c.request('sessions.send', { key: MAIN, message: 'x', thinking: 'adaptive' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(c.request('sessions.send', { key: MAIN, message: 'x', timeoutMs: 1000 })).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringMatching(/cannot set timeoutMs/) });
    // The same key again starts nothing new
    expect(await c.request('sessions.send', { key: MAIN, message: 'report from a child', idempotencyKey: ack.runId })).toEqual({ runId: ack.runId, status: 'ok' });
  });

  it('needs the scope OpenClaw gives each method', async () => {
    h = await startHarness();
    const reader = await h.client({ scopes: ['operator.read'] });
    for (const method of ['sessions.create', 'sessions.patch', 'sessions.delete', 'sessions.reset', 'sessions.send']) {
      await expect(reader.request(method, { key: MAIN, message: 'x' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    await expect(reader.request('sessions.get', { key: MAIN })).resolves.toEqual({ messages: [] });
    const writer = await h.client({ scopes: ['operator.write'] });
    await expect(writer.request('sessions.reset', { key: MAIN })).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'missing scope: operator.admin' });
    await expect(writer.request('sessions.patch', { key: MAIN, thinkingLevel: 'low' })).resolves.toMatchObject({ ok: true });
  });
});

describe('run outcomes on the rows of created sessions', () => {
  it('reports a failed run with Hermes\' error and a stopped one as killed', async () => {
    h = await startHarness();
    const c = await h.client();
    const failing = child();
    await c.request('sessions.create', { key: failing, parentSessionKey: MAIN });
    h.fake.store.scripts.push([{ fail: 'Unknown provider: nowhere' }]);
    await c.request('sessions.send', { key: failing, message: 'x', idempotencyKey: 'fails' });
    await c.waitForRunEnd('fails');
    expect(await rowOf(c, failing)).toMatchObject({ status: 'failed', lastRunError: 'Unknown provider: nowhere', error: 'Unknown provider: nowhere' });

    const stopped = child();
    await c.request('sessions.create', { key: stopped, parentSessionKey: MAIN });
    h.fake.store.scripts.push([{ hang: true }]);
    await c.request('sessions.send', { key: stopped, message: 'y', idempotencyKey: 'stops' });
    await c.request('chat.abort', { sessionKey: stopped });
    await c.waitForRunEnd('stops');
    await c.waitFor(() => !h.sidecar.ctx.runs.isBusy(stopped));
    expect(await rowOf(c, stopped)).toMatchObject({ status: 'killed', abortedLastRun: true });
    // The main conversation's row keeps no run outcome
    expect((await rowOf(c, MAIN))?.status).toBeUndefined();
  });
});

describe('pure parts', () => {
  const send = (over: Partial<SendRecord>): SendRecord => ({
    key: 'k', sessionKey: 's', sessionId: 'h', hermesRunId: 'r', textDigest: 'd', pendingText: null, status: 'completed',
    createdAt: 10, endedAt: 20, userRowId: null, lastRowId: null, terminalRowId: null, ...over,
  });

  it('maps every send status to OpenClaw\'s row status', () => {
    expect(runOutcome(null, null)).toEqual({});
    expect(runOutcome(send({}), null)).toEqual({ status: 'done', endedAt: 20 });
    expect(runOutcome(send({ status: 'cancelled' }), null)).toEqual({ status: 'killed', abortedLastRun: true, endedAt: 20 });
    expect(runOutcome(send({ status: 'interrupted' }), null)).toEqual({ status: 'interrupted', endedAt: 20 });
    const end = (over: Partial<RunEnd>): RunEnd => ({ runId: 'k', at: 10, status: 'failed', endedAt: 21, error: 'boom', ...over });
    expect(runOutcome(send({ status: 'failed' }), { outcome: end({}) })).toEqual({ status: 'failed', endedAt: 20, lastRunError: 'boom', error: 'boom' });
    expect(runOutcome(send({ status: 'failed', createdAt: 12 }), { outcome: end({ runId: 'other' }) })).toEqual({ status: 'failed', endedAt: 20 });
    expect(runOutcome(send({ status: 'failed', error: 'refused' }), null)).toMatchObject({ lastRunError: 'refused' });
    // The send was pruned: what was kept of its end; a newer send wins over an older end kept
    expect(runOutcome(null, { outcome: end({ status: 'done', error: undefined }) })).toEqual({ status: 'done', endedAt: 21 });
    expect(runOutcome(null, { outcome: end({ status: 'killed' }) })).toEqual({ status: 'killed', abortedLastRun: true, endedAt: 21 });
    expect(runOutcome(send({ key: 'newer', createdAt: 30 }), { outcome: end({}) })).toEqual({ status: 'done', endedAt: 20 });
    expect(runOutcome(send({ key: 'older', createdAt: 5 }), { outcome: end({ status: 'done' }) })).toEqual({ status: 'done', endedAt: 21 });
    expect(runOutcome(null, { outcome: end({ at: 6 }), fence: 6 })).toEqual({});
    expect(runOutcome(send({ status: 'lost' }), null)).toMatchObject({ status: 'failed', lastRunError: expect.stringMatching(/lost contact/) });
    expect(runOutcome(send({ status: 'running' }), null)).toEqual({});
    // A send of an earlier conversation under the key says nothing about the one after it
    expect(runOutcome(send({ createdAt: 6 }), { fence: 6 })).toEqual({});
    expect(runOutcome(send({ createdAt: 7 }), { fence: 6 })).toMatchObject({ status: 'done' });
  });

  it('splits the model and turns the effort into model_options for the run body', () => {
    expect(runOptionsFor(null)).toBeNull();
    expect(runOptionsFor({})).toBeNull();
    expect(runOptionsFor({ thinkingLevel: 'low' }, 'high')).toEqual({ modelOptions: { reasoning: { enabled: true, effort: 'high' } } });
    expect(runOptionsFor({ model: 'openrouter/anthropic/claude-x', thinkingLevel: 'max' })).toEqual({
      model: 'anthropic/claude-x', provider: 'openrouter', modelOptions: { reasoning: { enabled: true, effort: 'max' } },
    });
    expect(modelOptionsFor('off')).toEqual({ reasoning: { enabled: false } });
  });

  it('reads back only well-formed entries from the state file', () => {
    expect(parseChoices(null)).toBeNull();
    expect(parseChoices({ model: 'bare', thinkingLevel: 'adaptive' })).toBeNull();
    expect(parseChoices({ model: 'opencode-go/glm-5.3', thinkingLevel: 'HIGH', created: true })).toEqual({ model: 'opencode-go/glm-5.3', thinkingLevel: 'high' });
    expect(parseLife({ parentSessionKey: 'not a key', created: 'yes', label: '  ' })).toBeNull();
    expect(parseLife({ created: true, fence: 7, label: 'Ops', outcome: { runId: 'r', at: 8, status: 'failed', endedAt: 9, error: 'e'.repeat(900) }, model: 'a/b' })).toEqual({
      created: true, fence: 7, label: 'Ops', outcome: { runId: 'r', at: 8, status: 'failed', endedAt: 9, error: 'e'.repeat(500) },
    });
    expect(parseLife({ created: true, outcome: { runId: 'r', at: 8, status: 'weird', endedAt: 9 } })).toEqual({ created: true });
    expect(parseSendEffort({ key: 'agent:hermes:main', level: 'max' })).toEqual({ key: 'agent:hermes:main', level: 'max' });
    expect(parseSendEffort({ key: 'x', level: 'max' })).toBeNull();
    // The conversations made here are tracked beyond what the session map holds (state/store.ts)
    expect(MAX_LIFE).toBeGreaterThan(MAX_PREFS);
  });
});
