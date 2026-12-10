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
 * Every params and result frame of the HS-01 methods is then checked against the published schema.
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
import { readFrameLog, validateFrames, validatePayload } from '../helpers/schema.js';

const MAIN = 'agent:hermes:main';
const COMPACTED = 'agent:hermes:direct:conf_compact';
const ROTATED = 'agent:hermes:direct:conf_rotate';

let fake: FakeHermes;
let sidecar: RunningSidecar;
let proxy: http.Server;
let proxyPort = 0;
let frameLog = '';
const created: string[] = [];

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
const rpc = (method: string, params: Record<string, unknown> = {}) => hook.result.current.rpc(method, params);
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

beforeAll(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'debug').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = NodeWebSocket;
  const dataDir = await makeTempDir('nerve-data');
  const stateDir = await makeTempDir('sessions-conformance-state');
  created.push(dataDir, stateDir);
  frameLog = path.join(dataDir, 'frames.jsonl');
  process.env.NERVE_DATA_DIR = dataDir;

  fake = await startFakeHermes();
  fake.store.stepGapMs = 2;
  seed(fake.store);
  sidecar = await startSidecar({
    config: testConfig(fake, stateDir, { HERMES_SIDECAR_FRAME_LOG: frameLog }),
    log: silentLogger,
    timing: FAST_TIMING,
  });

  // Nerve's server: its /ws proxy and its own gateway RPC client, both pointed at the sidecar
  const mutable = nerveConfig as { gatewayUrl: string; gatewayToken: string };
  mutable.gatewayUrl = `http://127.0.0.1:${sidecar.port}`;
  mutable.gatewayToken = TEST_TOKEN;
  proxy = http.createServer();
  setupWebSocketProxy(proxy);
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  proxyPort = (proxy.address() as AddressInfo).port;
  await act(async () => { await hook.result.current.connect(`ws://127.0.0.1:${sidecar.port}`, ''); });
});

afterAll(async () => {
  closeGatewayRpc({ permanent: true });
  act(() => hook.result.current.disconnect());
  hook.unmount();
  closeAllWebSockets();
  await new Promise<void>((resolve) => proxy.close(() => resolve()));
  await sidecar.close();
  await fake.close();
  for (const dir of created) await removeDir(dir);
  delete process.env.NERVE_DATA_DIR;
  vi.restoreAllMocks();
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

describe('every HS-01 frame against @openclaw/gateway-protocol 2026.12.2', () => {
  it('validates params and results of the lifecycle methods, and the core frames', async () => {
    await sidecar.close();
    const frames = readFrameLog(frameLog);
    const methodOf = new Map<string, string>();
    const failures: string[] = [];
    const check = (definition: string, value: unknown) => {
      const errors = validatePayload('hs-01', definition, value);
      if (errors.length > 0) failures.push(`${definition}: ${errors.join('; ')}`);
    };
    const params: Record<string, string> = {
      'sessions.create': 'SessionsCreateParams',
      'sessions.patch': 'SessionsPatchParams',
      'sessions.delete': 'SessionsDeleteParams',
      'sessions.reset': 'SessionsResetParams',
      'sessions.send': 'SessionsSendParams',
    };
    let checked = 0;
    for (const { dir, conn, frame } of frames) {
      if (dir === 'in' && frame.type === 'req') {
        const method = String(frame.method);
        methodOf.set(`${conn}:${String(frame.id)}`, method);
        if (params[method]) {
          check(params[method], frame.params ?? {});
          checked += 1;
        }
        continue;
      }
      if (dir !== 'out' || frame.type !== 'res' || frame.ok !== true) continue;
      const method = methodOf.get(`${conn}:${String(frame.id)}`);
      if (method === 'sessions.create') check('SessionsCreateResult', frame.payload);
      if (method === 'sessions.delete') check('SessionsDeleteResult', frame.payload);
      if (method === 'sessions.list') for (const row of (frame.payload as { sessions: unknown[] }).sessions) check('SessionRow', row);
      for (const m of ['sessions.create', 'sessions.patch', 'sessions.reset']) {
        const entry = (frame.payload as { entry?: unknown }).entry;
        if (method === m && entry) check('SessionRow', entry);
      }
    }
    expect(failures).toEqual([]);
    expect(checked).toBeGreaterThan(10);
    expect(validateFrames(frames).failures).toEqual([]);
  });
});
