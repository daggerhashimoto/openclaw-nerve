// @vitest-environment jsdom
// @vitest-environment-options {"url": "http://127.0.0.1:3999/"}
/**
 * Conformance: Nerve's own client code against the sidecar and a fake Hermes.
 *
 * The browser side is Nerve's real `useWebSocket` hook (src/hooks/useWebSocket.ts), which always
 * goes through Nerve's `/ws` proxy: here that is Nerve's real server/lib/ws-proxy.ts on an
 * ephemeral port, which injects GATEWAY_TOKEN and signs a real ed25519 device block
 * (server/lib/device-identity.ts, identity in a temp NERVE_DATA_DIR). Only Nerve's config module is
 * mocked, to point GATEWAY_URL at the sidecar. History is read with Nerve's `readChatHistory`,
 * `startHistory`, `historyRecordsSend` and `rowsHoldSendReply` (src/features/chat/operations/
 * historyPaging.ts), and frames are classified with Nerve's stream handler.
 *
 * The checks cover the handshake, method gating, history paging (the byte budget included), a
 * streamed run, both kinds of abort and reading a cut reply whole. Every frame of the session is
 * then validated against the published schema.
 *
 * jsdom/undici's WebSocket and jsdom's Event come from different realms ("The event argument must
 * be an instance of Event"), so the global WebSocket is the `ws` client, which has the surface the
 * hook uses; it sends the page's Origin as a browser would, and connects to the proxy's real port.
 */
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
import { closeAllWebSockets, setupWebSocketProxy } from '../../../../server/lib/ws-proxy.js';
import { useWebSocket } from '@/hooks/useWebSocket';
import { GatewayRequestError } from '@/lib/gatewayRequestError';
import { historyRecordsSend, readChatHistory, rowsHoldSendReply, startHistory } from '@/features/chat/operations/historyPaging';
import { classifyCommittedRow, classifyStreamEvent, extractStreamDelta } from '@/features/chat/operations/streamEventHandler';
import type { ChatEventPayload, ChatMessage, GatewayEvent } from '@/types';
import { silentLogger } from '../../src/log.js';
import { implementedMethods } from '../../src/manifest.js';
import { startSidecar, type RunningSidecar } from '../../src/server.js';
import { CANNED_STOP_REPLY, startFakeHermes, type FakeHermes } from '../fake-hermes/index.js';
import { FAST_TIMING, makeTempDir, removeDir, TEST_TOKEN, testConfig } from '../helpers/harness.js';
import { readFrameLog, validateFrames } from '../helpers/schema.js';

const MAIN = 'agent:hermes:main';
const SEEDED = 'agent:hermes:direct:conf_seed';

let fake: FakeHermes;
let sidecar: RunningSidecar;
let proxy: http.Server;
let proxyPort = 0;
let dataDir = '';
let stateDir = '';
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
  const session = store.createSession({ id: 'conf_seed', title: 'Seeded before the sidecar', lastActive: 1_796_000_000 });
  store.appendRow(session.id, { role: 'user', content: 'List the files here.' });
  store.appendRow(session.id, {
    role: 'assistant',
    content: '',
    reasoning_content: 'I should run ls.',
    tool_calls: [{ id: 'call_seed_1', call_id: 'call_seed_1', type: 'function', function: { name: 'terminal', arguments: '{"command":"ls -la"}' } }],
    finish_reason: 'tool_calls',
  });
  store.appendRow(session.id, { role: 'tool', content: '{"output": "hello.txt", "exit_code": 0, "error": null}', tool_call_id: 'call_seed_1', tool_name: 'terminal' });
  store.appendRow(session.id, { role: 'assistant', content: 'There is one file, hello.txt.', finish_reason: 'stop' });
  store.appendRow(session.id, { role: 'session_meta' });
  for (let i = 1; i <= 6; i++) {
    store.appendRow(session.id, { role: 'user', content: `Question ${i}: ünïcödé ✓ 漢字 🚀` });
    store.appendRow(session.id, { role: 'assistant', content: `Answer ${i}: ${'résumé 🚀 '.repeat(i * 12)}`, finish_reason: 'stop' });
  }
}

const hook = renderHook(() => useWebSocket());
const events: GatewayEvent[] = [];
hook.result.current.onEvent.current = (msg) => { events.push(msg); };
const rpc = (method: string, params: Record<string, unknown> = {}) => hook.result.current.rpc(method, params);
const ofRun = (runId: string) => events.filter((e) => (e.payload as { runId?: string } | undefined)?.runId === runId);
const kindsOf = (runId: string) => ofRun(runId).map((e) => {
  const p = e.payload as { stream?: string; state?: string; data?: { phase?: string } };
  if (e.event === 'agent') return `agent:${p.stream}:${p.data?.phase}`;
  return e.event === 'chat' ? `chat:${p.state}` : e.event;
});

beforeAll(async () => {
  // Nerve's proxy and hook log every connection; keep the test output to results
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'debug').mockImplementation(() => {});
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = NodeWebSocket;
  dataDir = await makeTempDir('nerve-data');
  stateDir = await makeTempDir('conformance-state');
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

  // Nerve's server: its /ws proxy, configured for the sidecar as its gateway
  const mutable = nerveConfig as { gatewayUrl: string; gatewayToken: string };
  mutable.gatewayUrl = `http://127.0.0.1:${sidecar.port}`;
  mutable.gatewayToken = TEST_TOKEN;
  proxy = http.createServer();
  setupWebSocketProxy(proxy);
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  proxyPort = (proxy.address() as AddressInfo).port;
});

afterAll(async () => {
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

describe('useWebSocket through Nerve\'s /ws proxy to the sidecar', () => {
  it('completes the v4 connect handshake; the proxy injects the token and a device block the sidecar keeps', async () => {
    await act(async () => { await hook.result.current.connect(`ws://127.0.0.1:${sidecar.port}`, ''); });
    expect(hook.result.current.connectionState).toBe('connected');
    expect(hook.result.current.connectError).toBe('');
    // The block Nerve's proxy signed parses, and when the connection holds it, it holds it with the
    // challenge's nonce. Whether it counts as verified, or is refused so that the proxy connects
    // with the token alone, is the device verifier's to say
    const [conn] = sidecar.ctx.hub.ready();
    expect(conn.device.status).not.toBe('malformed');
    const held = (conn.device as { device?: { nonce?: string } }).device;
    expect(conn.device.status === 'absent' || held?.nonce === conn.nonce).toBe(true);
  });

  it('keeps exactly the methods hello-ok lists, so method-gated features stay off', () => {
    const methods = hook.result.current.methods;
    expect(methods && [...methods].sort()).toEqual(sidecar.registry.methods());
    expect(implementedMethods()).toEqual(expect.arrayContaining(sidecar.registry.methods()));
    expect(methods?.has('better-prompt.session.v1')).toBe(false);
  });

  it('has no attachment policy (useWebSocket.policy "older Gateway" case)', () => {
    expect(hook.result.current.attachmentPolicy).toBeNull();
  });

  it('rejects an unsupported method with a GatewayRequestError Nerve\'s fallbacks recognise', async () => {
    // A method v1 leaves out (manifest `v1-out`), so no card makes it known
    const err = await rpc('agents.create', {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GatewayRequestError);
    expect((err as Error).message).toBe('unknown method: agents.create');
    expect((err as Error).message).toMatch(/unknown method|method not found|unsupported method|not implemented/i);
  });
});

describe('chat.history paging (gatewaySim.paging contracts)', () => {
  it('always gives an entry, walks back by cursor, and has no cursor exactly at the start', async () => {
    const full = await readChatHistory({ rpc, sessionKey: SEEDED, limit: 500 });
    expect(full.raw.length).toBe(16);
    expect(full.complete).toBe(true);
    const walked: ChatMessage[] = [];
    let page = await readChatHistory({ rpc, sessionKey: SEEDED, limit: 2 });
    expect(page.raw.length).toBeGreaterThan(0);
    walked.unshift(...page.raw);
    let guard = 0;
    while (page.olderCursor && guard++ < 50) {
      page = await readChatHistory({ rpc, sessionKey: SEEDED, limit: 2, cursor: page.olderCursor });
      expect(page.raw.length).toBeGreaterThan(0);
      walked.unshift(...page.raw);
    }
    expect(page.olderCursor).toBeNull();
    expect(page.complete).toBe(true);
    const ids = walked.map((m) => m.__openclaw?.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(full.raw.map((m) => m.__openclaw?.id));
    expect(full.sessionId).toBe('conf_seed');
  });

  it('honours the UTF-8 page budget (maxBytes) like OpenClaw 2026.11', async () => {
    for (const maxBytes of [450, 1024, 3000]) {
      const page = await readChatHistory({ rpc, sessionKey: SEEDED, limit: 100, maxBytes });
      const bytes = new TextEncoder().encode(JSON.stringify(page.raw)).length;
      expect(page.raw.length).toBeGreaterThan(0);
      expect(page.raw.length === 1 || bytes <= maxBytes).toBe(true);
      expect(page.olderCursor).not.toBeNull();
    }
  });

  it('walks a byte-budgeted transcript back to its start with the same ids as a full read', async () => {
    const full = await readChatHistory({ rpc, sessionKey: SEEDED, limit: 500 });
    const walked: ChatMessage[] = [];
    let page = await readChatHistory({ rpc, sessionKey: SEEDED, limit: 100, maxBytes: 700 });
    walked.unshift(...page.raw);
    while (page.olderCursor) {
      page = await readChatHistory({ rpc, sessionKey: SEEDED, limit: 100, maxBytes: 700, cursor: page.olderCursor });
      expect(page.raw.length).toBeGreaterThan(0);
      walked.unshift(...page.raw);
    }
    expect(walked.map((m) => m.__openclaw?.id)).toEqual(full.raw.map((m) => m.__openclaw?.id));
  });

  it('maps a pre-sidecar tool turn into rows Nerve builds a tool group from', async () => {
    const read = await readChatHistory({ rpc, sessionKey: SEEDED, limit: 500 });
    const call = read.raw.find((m) => m.role === 'assistant' && Array.isArray(m.content) && m.content.some((b) => b.type === 'toolCall'));
    expect(call).toBeDefined();
    expect(read.raw.some((m) => m.role === 'toolResult' && (m as { toolCallId?: string }).toolCallId === 'call_seed_1')).toBe(true);
    const room = startHistory(read, { sessionKey: SEEDED });
    expect(room.rows.flat().length).toBeGreaterThan(0);
  });
});

describe('a Hermes run through the sidecar', () => {
  it('streams lifecycle, tool start/result, text and final in order; the read after it satisfies Nerve\'s send/reply checks', async () => {
    fake.store.scripts.push([
      { delay: 20 },
      { tool: 'terminal', preview: 'echo conformance-ok', args: { command: 'echo conformance-ok' }, result: 'conformance-ok', ms: 30 },
      { delta: 'conformance' },
      { delta: '-ok' },
      { complete: 'conformance-ok' },
    ]);
    const key = `conf-${Date.now()}`;
    const ack = await rpc('chat.send', { sessionKey: MAIN, message: 'Run echo conformance-ok and reply with the output.', idempotencyKey: key }) as { runId: string; status: string };
    expect(ack).toEqual({ runId: key, status: 'started' });
    await waitFor(() => expect(kindsOf(key)).toContain('chat:final'), { timeout: 10_000, interval: 20 });
    const kinds = kindsOf(key);
    const at = (k: string) => kinds.indexOf(k);
    expect(at('agent:lifecycle:start')).toBe(0);
    expect(at('agent:tool:start')).toBeGreaterThan(0);
    expect(at('agent:tool:result')).toBeGreaterThan(at('agent:tool:start'));
    expect(at('chat:final')).toBeGreaterThan(at('agent:tool:result'));
    const seqs = ofRun(key).filter((e) => e.event !== 'sessions.changed').map((e) => (e.payload as { seq: number }).seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));

    // Nerve's own classifier reads every frame as the gateway frame it stands for
    const types = ofRun(key).map((e) => classifyStreamEvent(e)?.type ?? (classifyCommittedRow(e) ? 'committed' : null));
    expect(types).toEqual(expect.arrayContaining(['lifecycle_start', 'chat_status', 'agent_tool_start', 'agent_tool_result', 'chat_delta', 'lifecycle_end', 'chat_final', 'committed']));
    let text = '';
    for (const e of ofRun(key)) {
      const delta = e.event === 'chat' ? extractStreamDelta(e.payload as ChatEventPayload, text) : null;
      if (delta) text = delta.text;
    }
    expect(text).toBe('conformance-ok');

    await waitFor(() => expect(kindsOf(key)).toContain('sessions.changed'), { timeout: 5_000, interval: 20 });
    const read = await readChatHistory({ rpc, sessionKey: MAIN, limit: 50 });
    expect(historyRecordsSend(read.raw, key)).toBe(true);
    const room = startHistory(read, { sessionKey: MAIN });
    expect(rowsHoldSendReply(room.rows.flat(), key)).toBe(true);
    expect(read.run.active).toBe(false);
  }, 20_000);

  it('aborts a run mid-tool: chat.abort answers, the run ends as aborted, and the read after it holds the aborted tool row', async () => {
    fake.store.scripts.push([{ tool: 'terminal', preview: 'sleep 30 && echo late', args: { command: 'sleep 30 && echo late' }, ms: 30_000 }]);
    const key = `conf-abort-${Date.now()}`;
    await rpc('chat.send', { sessionKey: MAIN, message: 'Run sleep 30 && echo late, then report the output.', idempotencyKey: key });
    await waitFor(() => expect(kindsOf(key)).toContain('agent:tool:start'), { timeout: 5_000, interval: 20 });

    // A read while it runs reports the run, with its tool call, as Nerve restores it
    const during = await readChatHistory({ rpc, sessionKey: MAIN, limit: 50 });
    expect(during.run.active).toBe(true);
    expect(during.run.run?.runId).toBe(key);
    expect(during.run.run?.toolRunning).toBe(true);
    expect(historyRecordsSend(during.raw, key)).toBe(true);

    const t0 = Date.now();
    const answer = await rpc('chat.abort', { sessionKey: MAIN }) as { aborted: boolean; runIds: string[] };
    expect(answer).toMatchObject({ aborted: true, runIds: [key] });
    await waitFor(() => expect(kindsOf(key)).toContain('chat:aborted'), { timeout: 5_000, interval: 20 });
    expect(Date.now() - t0).toBeLessThan(5_000);
    const kinds = kindsOf(key);
    // The lifecycle end comes first: Nerve reads history for a run it has not finalized
    expect(kinds.indexOf('agent:lifecycle:end')).toBeLessThan(kinds.indexOf('chat:aborted'));
    await waitFor(() => expect(kindsOf(key)).toContain('sessions.changed'), { timeout: 5_000, interval: 20 });
    const nudge = ofRun(key).find((e) => e.event === 'sessions.changed')!;
    expect(classifyCommittedRow(nudge)).toEqual({ sessionKey: MAIN });

    const read = await readChatHistory({ rpc, sessionKey: MAIN, limit: 50 });
    const toolId = (ofRun(key).find((e) => e.event === 'agent' && (e.payload as { stream: string }).stream === 'tool')!.payload as { data: { toolCallId: string } }).data.toolCallId;
    expect(read.raw.some((m) => m.role === 'assistant' && Array.isArray(m.content) && m.content.some((b) => b.type === 'toolCall' && (b as { id?: string }).id === toolId))).toBe(true);
    expect(read.raw.some((m) => m.role === 'toolResult' && (m as { toolCallId?: string; isError?: boolean }).toolCallId === toolId && (m as { isError?: boolean }).isError === true)).toBe(true);
    expect(read.run.active).toBe(false);
  }, 20_000);

  it('aborts before any tool ran: the aborted frame carries Hermes\' canned reply, and the read holds it as the run\'s end', async () => {
    fake.store.scripts.push([{ hang: true }]);
    const key = `conf-early-${Date.now()}`;
    await rpc('chat.send', { sessionKey: MAIN, message: 'Think about it for a long time.', idempotencyKey: key });
    await waitFor(() => expect(kindsOf(key)).toContain('chat:status'), { timeout: 5_000, interval: 20 });
    await rpc('chat.abort', { sessionKey: MAIN });
    await waitFor(() => expect(kindsOf(key)).toContain('chat:aborted'), { timeout: 5_000, interval: 20 });
    const aborted = ofRun(key).find((e) => e.event === 'chat' && (e.payload as { state: string }).state === 'aborted')!;
    const message = (aborted.payload as { message?: { content: Array<{ text: string }> } }).message;
    expect(message?.content[0].text).toBe(CANNED_STOP_REPLY);
    const read = await readChatHistory({ rpc, sessionKey: MAIN, limit: 50 });
    const room = startHistory(read, { sessionKey: MAIN });
    expect(rowsHoldSendReply(room.rows.flat(), key)).toBe(true);
  }, 20_000);

  it('reads a reply whole with chat.message.get when chat.history cut it', async () => {
    const long = `${'long reply '.repeat(1_000)}end`;
    fake.store.scripts.push([{ complete: long }]);
    const key = `conf-long-${Date.now()}`;
    await rpc('chat.send', { sessionKey: MAIN, message: 'Write a long reply.', idempotencyKey: key });
    await waitFor(() => expect(kindsOf(key)).toContain('chat:final'), { timeout: 5_000, interval: 20 });
    const read = await readChatHistory({ rpc, sessionKey: MAIN, limit: 5 });
    const reply = read.raw[read.raw.length - 1];
    expect(reply.__openclaw?.truncated).toBe(true);
    const whole = await rpc('chat.message.get', { sessionKey: MAIN, messageId: reply.__openclaw?.id }) as { ok: boolean; message: ChatMessage };
    expect(whole.ok).toBe(true);
    const block = (whole.message.content as Array<{ type: string; text?: string }>).find((b) => b.type === 'text');
    expect(block?.text).toBe(long);
  }, 20_000);
});

describe('every frame of this session against @openclaw/gateway-protocol 2026.12.2', () => {
  it('validates, except agent events for the sessionKey/agentId Nerve needs', async () => {
    await sidecar.close();
    const report = validateFrames(readFrameLog(frameLog));
    // Nerve's own client sends params the schema allows, except this test's maxBytes under 1024
    const failures = report.failures.filter((f) => !(f.check === 'params:chat.history' && /maxBytes|>= 1024/.test(f.errors)));
    expect(failures).toEqual([]);
    expect(report.tally['frame:out'].ok).toBeGreaterThan(20);
    expect(report.tally['result:connect']).toEqual({ ok: 1, fail: 0 });
    expect(report.tally['event:chat'].fail).toBe(0);
    expect(report.agentSessionKeyOnly).toBeGreaterThan(0);
  });
});
