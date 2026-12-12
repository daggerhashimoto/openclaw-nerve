// @vitest-environment jsdom
// @vitest-environment-options {"url": "http://127.0.0.1:3997/"}
/**
 * Conformance: Nerve's own approval code against the sidecar and a fake Hermes.
 *
 * As in test/conformance/nerve-client.conformance.test.ts, the browser side is Nerve's real
 * `useWebSocket` hook through Nerve's real `/ws` proxy (server/lib/ws-proxy.ts) to the sidecar. On
 * top of it run Nerve's real approval code: the `useExecApprovals` hook (src/features/attention/
 * execApprovals.ts) reading `exec.approval.list` and following `exec.approval.requested` /
 * `exec.approval.resolved`, `buildAttention` turning an approval into an Attention item,
 * `actionsFor` choosing its buttons, and `postAction` sending the decision with
 * `exec.approval.resolve`. Only Nerve's config module is mocked (to point at the sidecar), and the
 * gateway context, which hands the hook the same `rpc` and events the app's provider would.
 *
 * Every frame of the session is then checked: the params Nerve sent and the entries the sidecar
 * answered, against the published schema's ExecApproval* definitions.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react/pure';
import WsClient from 'ws';

const bridge = vi.hoisted(() => ({
  rpc: null as null | ((method: string, params?: Record<string, unknown>) => Promise<unknown>),
  handlers: new Set<(event: unknown) => void>(),
}));

vi.mock('../../../../server/lib/config.js', () => ({
  config: {
    auth: false,
    host: '127.0.0.1',
    port: 3997,
    sslPort: 3996,
    sessionSecret: 'conformance-secret',
    gatewayToken: '',
    gatewayUrl: 'http://127.0.0.1:1',
  },
  WS_ALLOWED_HOSTS: new Set(['localhost', '127.0.0.1', '::1']),
  SESSION_COOKIE_NAME: 'nerve_session_3997',
}));

// What GatewayProvider hands its children: the socket's rpc and a subscription to its events
vi.mock('@/contexts/GatewayContext', () => ({
  useGateway: () => ({
    rpc: (method: string, params?: Record<string, unknown>) => bridge.rpc!(method, params),
    subscribe: (handler: (event: unknown) => void) => {
      bridge.handlers.add(handler);
      return () => { bridge.handlers.delete(handler); };
    },
  }),
}));

import { config as nerveConfig } from '../../../../server/lib/config.js';
import { closeAllWebSockets, setupWebSocketProxy } from '../../../../server/lib/ws-proxy.js';
import { useWebSocket } from '@/hooks/useWebSocket';
import { GatewayRequestError } from '@/lib/gatewayRequestError';
import { buildAttention } from '@/features/attention/buildAttention';
import { isUnsupportedError, normalizeApproval, useExecApprovals } from '@/features/attention/execApprovals';
import { actionsFor, postAction } from '@/features/attention/useAttentionActions';
import type { AttentionItem, AttentionSources } from '@/features/attention/types';
import type { GatewayEvent } from '@/types';
import { silentLogger } from '../../src/log.js';
import { warningText } from '../../src/methods/approvals.js';
import { startSidecar, type RunningSidecar } from '../../src/server.js';
import { approvalStep, CAPTURED_PROMPT_FIELDS } from '../fake-hermes/approvals.js';
import { startFakeHermes, type FakeHermes } from '../fake-hermes/index.js';
import { FAST_TIMING, makeTempDir, removeDir, TEST_TOKEN, testConfig } from '../helpers/harness.js';
import { expectValidPayload, readFrameLog } from '../helpers/schema.js';

const MAIN = 'agent:hermes:main';
/** What Nerve shows under the command by default: Hermes' description and what Allow always does. */
const WARNING = warningText(CAPTURED_PROMPT_FIELDS.description, ['allow-once', 'allow-always', 'deny'], 'session');

let fake: FakeHermes;
let sidecar: RunningSidecar;
let proxy: http.Server;
let proxyPort = 0;
let dataDir = '';
let stateDir = '';
let frameLog = '';

class NodeWebSocket extends WsClient {
  constructor(url: string) {
    const target = new URL(url);
    target.host = `127.0.0.1:${proxyPort}`;
    super(target.toString(), { origin: 'http://127.0.0.1:3997' });
  }
}

const socket = renderHook(() => useWebSocket());
const events: GatewayEvent[] = [];
socket.result.current.onEvent.current = (msg) => {
  events.push(msg);
  for (const handler of [...bridge.handlers]) handler(msg);
};
const rpc = (method: string, params: Record<string, unknown> = {}) => socket.result.current.rpc(method, params);
bridge.rpc = rpc;

const ended = (runId: string) => events.some((e) => e.event === 'chat' && (e.payload as { runId?: string; state?: string }).runId === runId
  && ['final', 'aborted', 'error'].includes((e.payload as { state: string }).state));

function live(): AttentionSources {
  const now = Date.now();
  return {
    tasks: { state: 'live', checkedAt: now },
    proposals: { state: 'live', checkedAt: now },
    crons: { state: 'live', checkedAt: now },
    sessions: { state: 'live', checkedAt: now },
  };
}

/** The Attention item Nerve's board builds from what the approvals hook holds. */
function approvalItem(approvals: ReturnType<typeof useExecApprovals>): AttentionItem {
  const now = Date.now();
  const brief = buildAttention({
    now,
    lastLook: now - 3_600_000,
    seen: new Set<string>(),
    tasks: [],
    proposals: [],
    crons: [],
    sessions: [],
    agentStatus: {},
    busyState: {},
    approvals: approvals.approvals,
    sources: { ...live(), approvals: approvals.status },
  });
  const item = brief.decide.find((i) => i.kind === 'approval');
  if (!item) throw new Error('no approval item on the board');
  return item;
}

beforeAll(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'debug').mockImplementation(() => {});
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = NodeWebSocket;
  dataDir = await makeTempDir('nerve-data-approvals');
  stateDir = await makeTempDir('state-approvals');
  frameLog = path.join(dataDir, 'frames.jsonl');
  process.env.NERVE_DATA_DIR = dataDir;
  fake = await startFakeHermes();
  fake.store.stepGapMs = 2;
  sidecar = await startSidecar({
    config: testConfig(fake, stateDir, { HERMES_SIDECAR_FRAME_LOG: frameLog }),
    log: silentLogger,
    timing: FAST_TIMING,
  });
  const mutable = nerveConfig as { gatewayUrl: string; gatewayToken: string };
  mutable.gatewayUrl = `http://127.0.0.1:${sidecar.port}`;
  mutable.gatewayToken = TEST_TOKEN;
  proxy = http.createServer();
  setupWebSocketProxy(proxy);
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  proxyPort = (proxy.address() as AddressInfo).port;
  await act(async () => { await socket.result.current.connect(`ws://127.0.0.1:${sidecar.port}`, ''); });
});

afterAll(async () => {
  act(() => socket.result.current.disconnect());
  socket.unmount();
  closeAllWebSockets();
  await new Promise<void>((resolve) => proxy.close(() => resolve()));
  await sidecar.close();
  await fake.close();
  await removeDir(dataDir);
  await removeDir(stateDir);
  delete process.env.NERVE_DATA_DIR;
  vi.restoreAllMocks();
});

describe('Nerve\'s approval code against the sidecar', () => {
  it('connects, and Nerve sees the approval methods', () => {
    expect(socket.result.current.connectionState).toBe('connected');
    expect(socket.result.current.methods?.has('exec.approval.list')).toBe(true);
    expect(socket.result.current.methods?.has('exec.approval.resolve')).toBe(true);
  });

  it('shows a Hermes approval on the board with its command, description and session, and Allow once reaches Hermes', async () => {
    const approvals = renderHook(() => useExecApprovals({ active: true, connected: true }));
    await waitFor(() => expect(approvals.result.current.status.state).toBe('live'), { timeout: 5_000, interval: 20 });
    expect(approvals.result.current.approvals).toEqual([]);

    fake.store.scripts.push([approvalStep(), { delta: 'Deleted.' }, { complete: 'Deleted.' }]);
    await rpc('chat.send', { sessionKey: MAIN, message: 'Delete the test directory.', idempotencyKey: 'conf-appr-1' });
    await waitFor(() => expect(approvals.result.current.approvals).toHaveLength(1), { timeout: 5_000, interval: 20 });
    const [approval] = approvals.result.current.approvals;
    expect(approval).toMatchObject({
      command: CAPTURED_PROMPT_FIELDS.command,
      warning: WARNING,
      agentId: 'hermes',
      sessionKey: MAIN,
      decisions: ['allow-once', 'allow-always', 'deny'],
    });
    expect(WARNING).toMatch(/Allow always lets .* for the rest of this Hermes session only\.$/);
    // The deadline is Hermes' default approvals.timeout from when it asked
    expect(approval.expiresAt).toBe(approval.createdAt + 300_000);

    const item = approvalItem(approvals.result.current);
    expect(item).toMatchObject({
      sourceId: approval.id,
      title: CAPTURED_PROMPT_FIELDS.command,
      ownerId: 'hermes',
      open: { type: 'session', key: MAIN },
      deadline: approval.expiresAt,
      detail: { command: CAPTURED_PROMPT_FIELDS.command, warning: WARNING, sessionKey: MAIN, expiresAt: approval.expiresAt },
    });
    expect(actionsFor(item, false)).toEqual({ primary: 'allow-once', secondary: 'deny', more: ['allow-always'] });

    await act(async () => { await postAction(item, 'allow-once', undefined, rpc); });
    await waitFor(() => expect(approvals.result.current.approvals).toEqual([]), { timeout: 5_000, interval: 20 });
    await waitFor(() => expect(ended('conf-appr-1')).toBe(true), { timeout: 5_000, interval: 20 });
    const hermesRun = sidecar.ctx.state.send('conf-appr-1')!.hermesRunId!;
    expect(fake.store.runs.get(hermesRun)!.answers.map((a) => a.value)).toEqual(['once']);
    approvals.unmount();
  }, 20_000);

  it('Allow always is Hermes\' session choice, never its durable allow-list', async () => {
    const approvals = renderHook(() => useExecApprovals({ active: true, connected: true }));
    fake.store.scripts.push([approvalStep(), { complete: 'Deleted.' }]);
    await rpc('chat.send', { sessionKey: MAIN, message: 'Delete it again.', idempotencyKey: 'conf-appr-2' });
    await waitFor(() => expect(approvals.result.current.approvals).toHaveLength(1), { timeout: 5_000, interval: 20 });
    const item = approvalItem(approvals.result.current);
    await act(async () => { await postAction(item, 'allow-always', undefined, rpc); });
    await waitFor(() => expect(ended('conf-appr-2')).toBe(true), { timeout: 5_000, interval: 20 });
    const hermesRun = sidecar.ctx.state.send('conf-appr-2')!.hermesRunId!;
    expect(fake.store.runs.get(hermesRun)!.answers.map((a) => a.value)).toEqual(['session']);
    await waitFor(() => expect(approvals.result.current.approvals).toEqual([]), { timeout: 5_000, interval: 20 });
    approvals.unmount();
  }, 20_000);

  it('an answer to an approval whose run was stopped fails with a clear error, and the source stays on', async () => {
    const approvals = renderHook(() => useExecApprovals({ active: true, connected: true }));
    fake.store.scripts.push([approvalStep(), { complete: 'never' }]);
    await rpc('chat.send', { sessionKey: MAIN, message: 'Delete it, then stop.', idempotencyKey: 'conf-appr-3' });
    await waitFor(() => expect(approvals.result.current.approvals).toHaveLength(1), { timeout: 5_000, interval: 20 });
    // The board still shows it when the operator acts: the stop lands first
    const item = approvalItem(approvals.result.current);
    await rpc('chat.abort', { sessionKey: MAIN });
    await waitFor(() => expect(ended('conf-appr-3')).toBe(true), { timeout: 5_000, interval: 20 });
    const err = await postAction(item, 'deny', undefined, rpc).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GatewayRequestError);
    expect((err as Error).message).toMatch(/^approval expired or not found: /);
    expect(isUnsupportedError(err)).toBe(false);
    await waitFor(() => expect(approvals.result.current.approvals).toEqual([]), { timeout: 5_000, interval: 20 });
    expect(approvals.result.current.status.state).toBe('live');
    const hermesRun = sidecar.ctx.state.send('conf-appr-3')!.hermesRunId!;
    expect(fake.store.runs.get(hermesRun)!.answers).toEqual([]);
    approvals.unmount();
  }, 20_000);

  it('sent params and answered entries match the published ExecApproval definitions and Nerve\'s reader', async () => {
    // A scenario of its own, so the audit holds when this test runs alone: an approval raised,
    // listed and answered through Nerve's rpc
    fake.store.scripts.push([approvalStep(), { complete: 'Deleted.' }]);
    await rpc('chat.send', { sessionKey: MAIN, message: 'Delete it for the audit.', idempotencyKey: 'conf-appr-audit' });
    let listed: Array<{ id: string }> = [];
    await waitFor(async () => {
      listed = await rpc('exec.approval.list', {}) as Array<{ id: string }>;
      expect(listed).toHaveLength(1);
    }, { timeout: 5_000, interval: 20 });
    await rpc('exec.approval.resolve', { id: listed[0].id, decision: 'deny' });
    await waitFor(() => expect(ended('conf-appr-audit')).toBe(true), { timeout: 5_000, interval: 20 });
    await sidecar.close();
    const frames = readFrameLog(frameLog);
    const listIds = new Set<string>();
    let resolves = 0;
    let entries = 0;
    let resolved = 0;
    for (const { dir, conn, frame } of frames) {
      if (dir === 'in' && frame.type === 'req' && frame.method === 'exec.approval.resolve') {
        expectValidPayload('approvals', 'ExecApprovalResolveParams', frame.params);
        resolves += 1;
      }
      if (dir === 'in' && frame.type === 'req' && frame.method === 'exec.approval.list') listIds.add(`${conn}:${String(frame.id)}`);
      const answered = dir === 'out' && frame.type === 'res' && frame.ok === true && listIds.has(`${conn}:${String(frame.id)}`);
      const requested = dir === 'out' && frame.type === 'event' && frame.event === 'exec.approval.requested';
      const payloads = answered ? frame.payload as unknown[] : requested ? [frame.payload] : [];
      if (dir === 'out' && frame.type === 'event' && frame.event === 'exec.approval.resolved') {
        // Nerve reads its `id` only (execApprovals.ts), and drops the entry by it
        expect(typeof (frame.payload as { id?: unknown }).id).toBe('string');
        resolved += 1;
      }
      for (const raw of payloads) {
        // Nerve's reader takes every entry the sidecar sent, with the deadline it carries
        const read = normalizeApproval(raw);
        expect(read).not.toBeNull();
        expect(read?.expiresAt).toBe((raw as { expiresAtMs?: number }).expiresAtMs);
        const entry = raw as { request: Record<string, unknown> & { command: string; warningText?: string; agentId: string; allowedDecisions: string[] } };
        const { allowedDecisions, ...request } = entry.request;
        expectValidPayload('approvals', 'ExecApprovalRequestParams', request);
        expectValidPayload('approvals', 'ExecApprovalPresentation', { kind: 'exec', commandText: entry.request.command, warningText: entry.request.warningText ?? null, agentId: entry.request.agentId, allowedDecisions });
        entries += 1;
      }
    }
    // At least this test's own scenario; more when the tests before it ran
    expect(resolves).toBeGreaterThanOrEqual(1);
    expect(entries).toBeGreaterThanOrEqual(2);
    expect(resolved).toBeGreaterThanOrEqual(1);
  });
});
