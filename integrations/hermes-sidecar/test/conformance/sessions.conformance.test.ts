// @vitest-environment jsdom
// @vitest-environment-options {"url": "http://127.0.0.1:3999/"}
/**
 * Conformance (HS-01): Nerve's own code drives the session lifecycle against the sidecar and a
 * fake Hermes.
 *
 * - Browser: Nerve's real `useWebSocket` through Nerve's real `/ws` proxy (as in
 *   nerve-client.conformance.test.ts), sending what useModelEffort.ts, SessionContext.tsx and
 *   ChatContext.tsx send; the rows and answers are read with Nerve's own helpers
 *   (`thinkingLevelsForSession`, `getSessionDeleteRefusal`, `readRuntimeRestriction`, and the
 *   history paging of src/features/chat/operations/historyPaging.ts: `absorbTail`, `joinsHeld`,
 *   `prependPage`, as useChatMessages.ts walks them).
 * - Server: Nerve's real `launchKanbanFallbackSubagentViaRpc` and `spawnSubagent` (with its
 *   completion monitor) over Nerve's real gateway RPC client (server/lib/gateway-rpc.ts), and the
 *   checks server/routes/kanban.ts makes on the child's row and history.
 * - Compaction and rotation from the fake's scripts: what Nerve holds is replaced, never duplicated.
 *
 * Every HS-01 call the browser makes has its params, its result and the rows it carries checked
 * against the published schema as it happens; the teardown then checks every frame of the run (the
 * server's calls too) against the schema, whichever tests ran.
 */
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react/pure';
import WsClient from 'ws';

vi.mock('../../../../server/lib/config.js', () => ({
  config: {
    auth: false,
    host: '127.0.0.1',
    port: 3999,
    sslPort: 3998,
    sessionSecret: 'conformance-secret',
    gatewayToken: '',
    gatewayUrl: 'http://127.0.0.1:1',
  },
  WS_ALLOWED_HOSTS: new Set(['localhost', '127.0.0.1', '::1']),
  SESSION_COOKIE_NAME: 'nerve_session_3999',
}));

import { config as nerveConfig } from '../../../../server/lib/config.js';
import { closeGatewayRpc, gatewayRpcCall } from '../../../../server/lib/gateway-rpc.js';
import { launchKanbanFallbackSubagentViaRpc } from '../../../../server/lib/kanban-subagent-fallback.js';
import { spawnSubagent } from '../../../../server/lib/subagent-spawn.js';
import { closeAllWebSockets, setupWebSocketProxy } from '../../../../server/lib/ws-proxy.js';
import { useWebSocket } from '@/hooks/useWebSocket';
import { GatewayRequestError } from '@/lib/gatewayRequestError';
import { nativePermissionsPatch, readRuntimeRestriction } from '@/lib/nativeModelSelection';
import { thinkingLevelsForSession } from '@/lib/thinkingLevels';
import { getSessionDeleteRefusal } from '@/features/sessions/sessionDeletion';
import { getChatRoomNames, getSessionDisplayLabel } from '@/features/sessions/sessionKeys';
import { readAgentIdentityNames } from '@/contexts/SessionContext';
import { absorbTail, joinsHeld, prependPage, readChatHistory, startHistory, type ChatHistoryRead } from '@/features/chat/operations/historyPaging';
import type { Session } from '@/types';
import { silentLogger } from '../../src/log.js';
import { startSidecar, type RunningSidecar } from '../../src/server.js';
import { startFakeHermes, type FakeHermes } from '../fake-hermes/index.js';
import { FAST_TIMING, makeTempDir, removeDir, TEST_TOKEN, testConfig } from '../helpers/harness.js';
import { expectValidPayload, readFrameLog, validateFrames, validatePayload, type LoggedFrame } from '../helpers/schema.js';

const MAIN = 'agent:hermes:main';
const COMPACTED = 'agent:hermes:direct:conf_compact';
const ROTATED = 'agent:hermes:direct:conf_rotate';

let fake: FakeHermes;
let sidecar: RunningSidecar;
let proxyPort = 0;
/** Undo what setup did, last first: each step is added once what it undoes exists. */
const cleanups: Array<() => unknown> = [];

class NodeWebSocket extends WsClient {
  constructor(url: string) {
    const target = new URL(url);
    target.host = `127.0.0.1:${proxyPort}`;
    super(target.toString(), { origin: 'http://127.0.0.1:3999' });
  }
}

function seed(store: FakeHermes['store']): void {
  for (const id of ['conf_compact', 'conf_rotate']) {
    const session = store.createSession({ id, title: `Seeded ${id}`, lastActive: 1_796_000_000 });
    for (let i = 1; i <= 6; i++) store.seedTurn(session.id, `Question ${i} for ${id}`, `Answer ${i} for ${id}`);
  }
}

const hook = renderHook(() => useWebSocket());
/** The schema definitions of a session call's params and result (no published definition: null). */
const SCHEMAS: Record<string, [string, string | null]> = {
  'sessions.create': ['SessionsCreateParams', 'SessionsCreateResult'],
  'sessions.patch': ['SessionsPatchParams', null],
  'sessions.delete': ['SessionsDeleteParams', 'SessionsDeleteResult'],
  'sessions.reset': ['SessionsResetParams', null],
  'sessions.send': ['SessionsSendParams', null],
};

/** Nerve's own rpc, with every session payload checked against the published schema on the way. */
async function rpc(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
  const schemas = SCHEMAS[method];
  if (schemas) expectValidPayload('sessions', schemas[0], params);
  const result = await hook.result.current.rpc(method, params);
  if (schemas?.[1]) expectValidPayload('sessions', schemas[1], result);
  if (method === 'sessions.list') for (const row of (result as { sessions: unknown[] }).sessions) expectValidPayload('sessions', 'SessionRow', row);
  const entry = method.startsWith('sessions.') ? (result as { entry?: unknown } | null)?.entry : undefined;
  if (entry) expectValidPayload('sessions', 'SessionRow', entry);
  return result;
}
const rows = async (params: Record<string, unknown> = {}) => ((await rpc('sessions.list', { limit: 200, ...params })) as { sessions: Session[] }).sessions;
const rowOf = async (key: string) => (await rows()).find((s) => s.key === key);
const runBodies = () => fake.requests.filter((r) => r.method === 'POST' && r.path === '/v1/runs').map((r) => r.body as Record<string, unknown>);
const ids = (read: { raw: Array<{ __openclaw?: { id?: string } }> }) => read.raw.map((m) => m.__openclaw?.id);

/** useChatMessages.ts readTail: walk older pages until the read joins what is held, or starts the conversation. */
async function readTailAsNerve(sessionKey: string, held: ReturnType<typeof startHistory>, limit: number): Promise<{ read: ChatHistoryRead; pages: number }> {
  let read = await readChatHistory({ rpc, sessionKey, limit });
  let pages = 0;
  const needsWalk = () => Boolean(read.olderCursor) && !joinsHeld(held, read.raw)
    && !(held.sessionId && read.sessionId && held.sessionId !== read.sessionId);
  while (pages < 20 && needsWalk()) {
    const page = await readChatHistory({ rpc, sessionKey, limit, cursor: read.olderCursor! });
    pages += 1;
    if (page.windowReset) break;
    const known = new Set(ids(read));
    read = { ...read, raw: [...page.raw.filter((m) => !known.has(m.__openclaw?.id)), ...read.raw], olderCursor: page.olderCursor, complete: page.olderCursor === null };
  }
  return { read, pages };
}

/**
 * Session payloads in a frame log against its schema: the params of each call in SCHEMAS, its
 * result, and every row it answers. The shared checker (validateFrames) knows only the chat
 * core's payloads; this sees the server's calls (Kanban, subagents) too, which `rpc` does not.
 * Answers the failures and how many payloads of each kind were checked.
 */
function sessionPayloads(frames: readonly LoggedFrame[]): { failures: string[]; checked: Record<string, number> } {
  const failures: string[] = [];
  const checked: Record<string, number> = {};
  const check = (definition: string, value: unknown, method: string) => {
    checked[`${method} ${definition}`] = (checked[`${method} ${definition}`] ?? 0) + 1;
    const errors = validatePayload('sessions', definition, value);
    if (errors.length > 0) failures.push(`${method} ${definition}: ${errors.slice(0, 3).join('; ')}`);
  };
  const methodOf = new Map<string, string>();
  for (const { dir, conn, frame } of frames) {
    if (dir === 'in') {
      if (frame.type !== 'req' || typeof frame.id !== 'string' || typeof frame.method !== 'string') continue;
      methodOf.set(`${conn}:${frame.id}`, frame.method);
      const schemas = SCHEMAS[frame.method];
      if (schemas) check(schemas[0], frame.params ?? {}, frame.method);
      continue;
    }
    if (frame.type !== 'res' || frame.ok !== true || typeof frame.id !== 'string') continue;
    const method = methodOf.get(`${conn}:${frame.id}`);
    if (!method?.startsWith('sessions.')) continue;
    const payload = frame.payload as { sessions?: unknown[]; entry?: unknown } | null | undefined;
    const result = SCHEMAS[method]?.[1];
    if (result) check(result, payload, method);
    if (method === 'sessions.list') for (const row of payload?.sessions ?? []) check('SessionRow', row, method);
    if (payload?.entry) check('SessionRow', payload.entry, method);
  }
  return { failures, checked };
}

/**
 * Each server call a server scenario expects in the log, matched to its child: for every key, a
 * `sessions.create` answered with that key and a `sessions.send` to it, on one connection (the
 * server's: the browser never makes these keys). Answers what is missing.
 */
function missingServerCalls(frames: readonly LoggedFrame[], childKeys: readonly string[]): string[] {
  const methodOf = new Map<string, string>();
  const created = new Map<string, Set<string>>();
  const sent = new Map<string, Set<string>>();
  const add = (map: Map<string, Set<string>>, key: string, conn: string) => {
    const conns = map.get(key) ?? new Set<string>();
    conns.add(conn);
    map.set(key, conns);
  };
  for (const { dir, conn, frame } of frames) {
    if (dir === 'in') {
      if (frame.type !== 'req' || typeof frame.id !== 'string' || typeof frame.method !== 'string') continue;
      methodOf.set(`${conn}:${frame.id}`, frame.method);
      const key = (frame.params as { key?: unknown } | undefined)?.key;
      if (frame.method === 'sessions.send' && typeof key === 'string') add(sent, key, conn);
      continue;
    }
    if (frame.type !== 'res' || frame.ok !== true || methodOf.get(`${conn}:${String(frame.id)}`) !== 'sessions.create') continue;
    const key = (frame.payload as { key?: unknown } | null | undefined)?.key;
    if (typeof key === 'string') add(created, key, conn);
  }
  const missing: string[] = [];
  for (const key of childKeys) {
    const conns = created.get(key);
    if (!conns) missing.push(`no sessions.create answered with ${key}`);
    else if (![...conns].some((conn) => sent.get(key)?.has(conn))) missing.push(`no sessions.send to ${key} on the connection that created it`);
  }
  return missing;
}

/** The children the server scenarios that ran launched (a run of some tests only launches fewer). */
const serverChildren: string[] = [];

/**
 * Every frame of the run against the schema, once the sidecar has closed its frame log: the
 * server's calls (Kanban, subagents) included, which the browser's checks do not see.
 */
function checkFrameLog(file: string): void {
  // A log that cannot be read or parsed fails the suite: nothing in it would be checked
  const frames = readFrameLog(file);
  const failures = validateFrames(frames).failures;
  if (failures.length > 0) throw new Error(`frames off the schema: ${JSON.stringify(failures.slice(0, 3))}`);
  const sessionCheck = sessionPayloads(frames);
  if (sessionCheck.failures.length > 0) throw new Error(`session payloads off the schema: ${JSON.stringify(sessionCheck.failures.slice(0, 3))}`);
  // The server's calls are in the log, checked above: each child a server scenario launched was
  // created and sent to on the server's connection
  const missing = missingServerCalls(frames, serverChildren);
  if (missing.length > 0) throw new Error(`server calls missing from the frame log: ${missing.join('; ')}`);
}

beforeAll(async () => {
  cleanups.push(() => vi.restoreAllMocks());
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'debug').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = NodeWebSocket;
  const dataDir = await makeTempDir('nerve-data');
  cleanups.push(() => removeDir(dataDir));
  const stateDir = await makeTempDir('sessions-conformance-state');
  cleanups.push(() => removeDir(stateDir));
  const frameLog = path.join(dataDir, 'frames.jsonl');
  // Checked once the sidecar has closed its log (this runs after the sidecar's own cleanup), and
  // only when the sidecar started: before that there is no log to check
  let logged = false;
  cleanups.push(() => { if (logged) checkFrameLog(frameLog); });
  process.env.NERVE_DATA_DIR = dataDir;
  cleanups.push(() => { delete process.env.NERVE_DATA_DIR; });

  fake = await startFakeHermes();
  cleanups.push(() => fake.close());
  fake.store.stepGapMs = 2;
  seed(fake.store);
  sidecar = await startSidecar({
    config: testConfig(fake, stateDir, { HERMES_SIDECAR_FRAME_LOG: frameLog }),
    log: silentLogger,
    timing: FAST_TIMING,
  });
  cleanups.push(() => sidecar.close());
  logged = true;

  // Nerve's server: its /ws proxy and its own gateway RPC client, both pointed at the sidecar
  const mutable = nerveConfig as { gatewayUrl: string; gatewayToken: string };
  mutable.gatewayUrl = `http://127.0.0.1:${sidecar.port}`;
  mutable.gatewayToken = TEST_TOKEN;
  const proxy = http.createServer();
  setupWebSocketProxy(proxy);
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise<void>((resolve) => proxy.close(() => resolve())));
  cleanups.push(() => closeAllWebSockets());
  proxyPort = (proxy.address() as AddressInfo).port;
  cleanups.push(() => closeGatewayRpc({ permanent: true }));
  cleanups.push(() => {
    act(() => hook.result.current.disconnect());
    hook.unmount();
  });
  await act(async () => { await hook.result.current.connect(`ws://127.0.0.1:${sidecar.port}`, ''); });
});

afterAll(async () => {
  // Every step is tried, last acquired first; the first failure is reported after all of them
  let failure: unknown = null;
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup();
    } catch (err) {
      failure ??= err;
    }
  }
  if (failure) throw failure;
});

describe('the frame check', () => {
  it('checks the session payloads of every connection, which the shared checker does not', () => {
    // A create answered without `ok` on a connection the browser's rpc never sees (Nerve's server)
    const frames: LoggedFrame[] = [
      { dir: 'in', conn: 'server', frame: { type: 'req', id: '1', method: 'sessions.create', params: { key: 'agent:hermes:subagent:x', label: 'Task' } } },
      { dir: 'out', conn: 'server', frame: { type: 'res', id: '1', ok: true, payload: { key: 'agent:hermes:subagent:x', sessionId: 'x' } } },
      { dir: 'in', conn: 'server', frame: { type: 'req', id: '2', method: 'sessions.send', params: { message: 'go' } } },
    ];
    expect(validateFrames(frames).failures).toEqual([]);
    // The browser's creates do not stand in for a server child's: each is matched by its key
    expect(missingServerCalls([
      ...frames,
      { dir: 'in', conn: 'browser', frame: { type: 'req', id: '7', method: 'sessions.create', params: { key: 'agent:hermes:subagent:y' } } },
      { dir: 'out', conn: 'browser', frame: { type: 'res', id: '7', ok: true, payload: { ok: true, key: 'agent:hermes:subagent:y', sessionId: 'y' } } },
      { dir: 'in', conn: 'server', frame: { type: 'req', id: '8', method: 'sessions.send', params: { key: 'agent:hermes:subagent:z', message: 'go' } } },
    ], ['agent:hermes:subagent:x', 'agent:hermes:subagent:z'])).toEqual([
      'no sessions.send to agent:hermes:subagent:x on the connection that created it',
      'no sessions.create answered with agent:hermes:subagent:z',
    ]);
    const { failures } = sessionPayloads(frames);
    expect(failures).toEqual([
      expect.stringMatching(/^sessions\.create SessionsCreateResult: .*ok/),
      expect.stringMatching(/^sessions\.send SessionsSendParams: .*key/),
    ]);
  });
});

describe('the browser: new chats, model and effort, rename, delete', () => {
  it('advertises the lifecycle methods Nerve gates on', () => {
    const methods = hook.result.current.methods;
    for (const method of ['sessions.create', 'sessions.patch', 'sessions.delete', 'sessions.reset', 'sessions.get', 'sessions.send']) {
      expect(methods?.has(method)).toBe(true);
    }
  });

  it('names the main conversation after the agent the roster gives, as Nerve names a root session with no label', async () => {
    const main = await rowOf(MAIN);
    expect(main?.label).toBeUndefined();
    // SessionContext puts the roster's name on the root row (identityName); Nerve's naming code does the rest
    const sidecarRoster = readAgentIdentityNames(await rpc('agents.list', {}));
    const anotherRoster = readAgentIdentityNames({ agents: [{ id: 'hermes', identity: { name: 'Atlas' } }] });
    for (const names of [sidecarRoster, anotherRoster]) {
      const shown: Session = { ...main, identityName: names.hermes };
      expect(getSessionDisplayLabel(shown, 'Agent')).toBe(`${names.hermes} (hermes)`);
      expect(getChatRoomNames(MAIN, [shown], 'Agent').agentName).toBe(`${names.hermes} (hermes)`);
    }
    // A label the operator gives it is its name, as on OpenClaw
    await rpc('sessions.patch', { key: MAIN, label: 'Ops desk' });
    const renamed: Session = { ...(await rowOf(MAIN)), identityName: 'Atlas' };
    expect(getSessionDisplayLabel(renamed, 'Agent')).toBe('Ops desk');
    await rpc('sessions.patch', { key: MAIN, label: null });
    expect((await rowOf(MAIN))?.label).toBeUndefined();
  });

  it('starts a new chat on a model (useModelEffort startNewChatOnModel) and lists it with Hermes\' efforts', async () => {
    const requestedKey = `agent:hermes:subagent:${randomUUID()}`;
    const created = await rpc('sessions.create', { key: requestedKey, parentSessionKey: MAIN, model: 'opencode-go/glm-5.3' }) as { key?: unknown };
    expect(created.key).toBe(requestedKey);
    const row = await rowOf(requestedKey);
    expect(row).toMatchObject({ model: 'glm-5.3', modelProvider: 'opencode-go', modelSelectionLocked: false, parentSessionKey: MAIN });
    // What the effort picker offers for this session: Hermes' levels, nothing else
    expect(thinkingLevelsForSession(row).map((l) => l.id)).toEqual(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
    expect(row?.thinkingDefault).toBeUndefined();
  });

  it('picks a model and an effort for a chat (handleModelChange, handleEffortChange); its next turn uses both', async () => {
    const room = `agent:hermes:subagent:${randomUUID()}`;
    await rpc('sessions.create', { key: room, parentSessionKey: MAIN });
    await rpc('sessions.patch', { key: room, model: 'opencode-go/deepseek-v4.1-flash' });
    await rpc('sessions.patch', { key: room, thinkingLevel: 'high' });
    expect(await rowOf(room)).toMatchObject({ model: 'deepseek-v4.1-flash', modelProvider: 'opencode-go', thinkingLevel: 'high' });
    await rpc('chat.send', { sessionKey: room, message: 'go', idempotencyKey: `pick-${Date.now()}` });
    await waitFor(() => expect(runBodies().at(-1)).toMatchObject({ model: 'deepseek-v4.1-flash', provider: 'opencode-go', model_options: { reasoning: { enabled: true, effort: 'high' } } }));
    // The inherited choices again: model null (or the primary), effort null
    await rpc('sessions.patch', { key: room, model: null });
    await rpc('sessions.patch', { key: room, thinkingLevel: null });
    const row = await rowOf(room);
    expect(row?.thinkingLevel).toBeUndefined();
    expect(row?.modelProvider).toBeUndefined();
  });

  it('refuses a native-permissions patch in a way the picker shows as a plain error', async () => {
    const room = `agent:hermes:subagent:${randomUUID()}`;
    await rpc('sessions.create', { key: room });
    const params = nativePermissionsPatch(room, 'acp-x/model-y', {
      runtimeId: 'acp-x',
      runtimeLabel: 'X',
      reason: 'sandbox',
      recovery: { action: 'use-native-permissions', sessionId: 'sid', expectedPermissionMode: null, expectedSandboxMode: null, expectedNativeRuntimeConsent: null },
    });
    const err = await rpc('sessions.patch', params).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GatewayRequestError);
    expect((err as Error).message).toBe('sessions.patch: the Hermes sidecar cannot set agentRuntime, nativeRuntimeConsent, permissionMode, sandboxMode');
    expect(readRuntimeRestriction(err)).toBeNull();
  });

  it('renames (SessionContext renameSession) and deletes a chat; the main conversation cannot be deleted', async () => {
    const room = `agent:hermes:subagent:${randomUUID()}`;
    await rpc('sessions.create', { key: room, parentSessionKey: MAIN, label: 'Before' });
    await rpc('sessions.patch', { key: room, label: 'After' });
    expect(await rowOf(room)).toMatchObject({ label: 'After', displayName: 'After' });
    expect(getSessionDeleteRefusal([room])).toBeNull();
    expect(await rpc('sessions.delete', { key: room, deleteTranscript: true })).toEqual({ ok: true, key: room, deleted: true, archived: [] });
    expect(await rowOf(room)).toBeUndefined();
    // Nerve refuses before asking; the sidecar refuses too, with OpenClaw's words
    expect(getSessionDeleteRefusal([MAIN])).toMatch(/agent main session/);
    await expect(rpc('sessions.delete', { key: MAIN, deleteTranscript: true })).rejects.toThrow('Cannot delete the main session (agent:hermes:main).');
  });
});

describe('reset, compaction and rotation: what Nerve holds never doubles, and a stale view is replaced', () => {
  it('resets the main conversation (ChatContext confirmReset): the next read replaces what was held', async () => {
    const key = `reset-${Date.now()}`;
    await rpc('chat.send', { sessionKey: MAIN, message: 'remember this', idempotencyKey: key });
    await waitFor(async () => expect((await readChatHistory({ rpc, sessionKey: MAIN, limit: 50 })).raw.length).toBeGreaterThan(1));
    const before = await readChatHistory({ rpc, sessionKey: MAIN, limit: 1 });
    const held = startHistory(before, { sessionKey: MAIN });
    await rpc('sessions.reset', { key: MAIN });
    const after = await readChatHistory({ rpc, sessionKey: MAIN, limit: 50 });
    expect(after.sessionId).not.toBe(before.sessionId);
    const absorbed = absorbTail(held, after, { sessionKey: MAIN });
    expect(absorbed.replaced).toBe(true);
    expect(absorbed.history.raw).toEqual([]);
    // A tab paging back from before the reset is told the conversation changed
    const stale = await readChatHistory({ rpc, sessionKey: MAIN, limit: 50, cursor: before.olderCursor! });
    expect(stale.windowReset).toBe(true);
  });

  it('in-place compaction: the new view shares no entry, so Nerve walks back and replaces; nothing doubles', async () => {
    const first = await readChatHistory({ rpc, sessionKey: COMPACTED, limit: 4 });
    const held = startHistory(first, { sessionKey: COMPACTED });
    expect(first.olderCursor).not.toBeNull();
    // Hermes' default compaction: same session id, every active row written again under a new id
    fake.store.compactInPlace('conf_compact', (row) => (typeof row.content === 'string' ? `${row.content} (summary)` : row.content));
    fake.store.seedTurn('conf_compact', 'Question 7 for conf_compact', 'Answer 7 for conf_compact');
    const { read, pages } = await readTailAsNerve(COMPACTED, held, 4);
    expect(read.sessionId).toBe(first.sessionId);
    expect(pages).toBeGreaterThan(0);
    expect(read.complete).toBe(true);
    const absorbed = absorbTail(held, read, { sessionKey: COMPACTED });
    expect(absorbed.replaced).toBe(true);
    const got = ids(absorbed.history);
    expect(new Set(got).size).toBe(got.length);
    expect(got.some((id) => ids(first).includes(id))).toBe(false);
    expect(absorbed.history.raw).toHaveLength(14);
    // The cursor Nerve held from before the compaction: a fresh tail, marked
    const stale = await readChatHistory({ rpc, sessionKey: COMPACTED, limit: 4, cursor: first.olderCursor! });
    expect(stale.windowReset).toBe(true);
    // Paging the new view from its own cursor is whole and gap-free
    let page = await readChatHistory({ rpc, sessionKey: COMPACTED, limit: 3 });
    let joined = startHistory(page, { sessionKey: COMPACTED });
    while (joined.cursor) {
      page = await readChatHistory({ rpc, sessionKey: COMPACTED, limit: 3, cursor: joined.cursor });
      expect(page.windowReset).toBe(false);
      joined = prependPage(joined, page, { sessionKey: COMPACTED })!;
    }
    expect(ids(joined)).toEqual(ids(absorbed.history));
  });

  it('rotation: the session id Nerve reads changes, so it replaces what it held; the lineage reads whole', async () => {
    const first = await readChatHistory({ rpc, sessionKey: ROTATED, limit: 50 });
    const held = startHistory(first, { sessionKey: ROTATED });
    const tip = fake.store.rotate('conf_rotate');
    fake.store.seedTurn(tip.id, 'Question 7 after rotation', 'Answer 7 after rotation');
    const { read } = await readTailAsNerve(ROTATED, held, 50);
    expect(read.sessionId).toBe(tip.id);
    const absorbed = absorbTail(held, read, { sessionKey: ROTATED });
    expect(absorbed.replaced).toBe(true);
    const got = ids(absorbed.history);
    expect(new Set(got).size).toBe(got.length);
    expect(got).toEqual([...ids(first), ...got.slice(ids(first).length)]);
    expect(got).toHaveLength(14);
    // A cursor from before the rotation is told the conversation moved
    const page = await readChatHistory({ rpc, sessionKey: ROTATED, limit: 2 });
    fake.store.rotate(tip.id);
    expect((await readChatHistory({ rpc, sessionKey: ROTATED, limit: 2, cursor: page.olderCursor! })).windowReset).toBe(true);
  });
});

describe('the server: Kanban runs and subagent launches over Nerve\'s gateway RPC client', () => {
  it('launches a Kanban run (launchKanbanFallbackSubagentViaRpc) and sees it finish as server/routes/kanban.ts does', async () => {
    fake.store.scripts.push([{ delay: 50 }, { complete: 'Task done. [kanban:none]' }]);
    const launch = await launchKanbanFallbackSubagentViaRpc({
      label: `kb-fix-login-fix-login-v1-${Date.now()}`,
      task: 'Fix the login.',
      parentSessionKey: MAIN,
      model: 'opencode-go/glm-5.3',
      thinking: 'low',
    });
    expect(launch.childSessionKey).toMatch(/^agent:hermes:subagent:/);
    serverChildren.push(launch.childSessionKey);
    expect(launch.runId).toEqual(expect.any(String));
    expect(runBodies().at(-1)).toMatchObject({ input: 'Fix the login.', model: 'glm-5.3', provider: 'opencode-go', model_options: { reasoning: { effort: 'low' } } });
    // pollFallbackSessionCompletion: the child's row in sessions.list says done
    let child: Record<string, unknown> | undefined;
    await waitFor(async () => {
      const listed = await gatewayRpcCall('sessions.list', { activeMinutes: 24 * 60, limit: 200 }) as { sessions: Array<Record<string, unknown>> };
      child = listed.sessions.find((s) => s.sessionKey === launch.childSessionKey);
      expect(child?.status).toBe('done');
    }, { timeout: 10_000, interval: 50 });
    expect(child).toMatchObject({ parentSessionKey: MAIN, label: expect.stringMatching(/^kb-fix-login/) });
    // readFallbackChildMessages and endsWithFinalReply
    const history = await gatewayRpcCall('sessions.get', { key: launch.childSessionKey, limit: 3, includeTools: true }) as { messages: Array<Record<string, unknown>> };
    const last = history.messages.at(-1)!;
    expect(last.role).toBe('assistant');
    expect((last.__openclaw as { runTerminal?: boolean }).runTerminal).toBe(true);
  }, 20_000);

  it('spawns a subagent (spawnSubagent): it runs, its result goes to the parent, and the child is deleted', async () => {
    fake.store.scripts.push([{ delay: 30 }, { complete: 'Child result: 7 files.' }]);
    const result = await spawnSubagent({ parentSessionKey: MAIN, task: 'Count the files.', label: 'Counter', cleanup: 'delete' });
    expect(result.mode).toBe('direct');
    serverChildren.push(result.sessionKey);
    const childId = sidecar.ctx.state.session(result.sessionKey)?.sessionId;
    expect(childId).toEqual(expect.any(String));
    // The completion monitor reads the child's row and history, reports to the parent, then deletes the child
    await waitFor(() => {
      const report = runBodies().find((b) => typeof b.input === 'string' && b.input.startsWith('Subagent child session completion report.'));
      expect(report?.input).toContain('Child result: 7 files.');
      expect(fake.store.sessions.has(childId!)).toBe(false);
    }, { timeout: 15_000, interval: 100 });
    expect(sidecar.ctx.state.session(result.sessionKey)).toBeNull();
  }, 25_000);
});
