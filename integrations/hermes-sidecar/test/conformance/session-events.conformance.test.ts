// @vitest-environment jsdom
// @vitest-environment-options {"url": "http://127.0.0.1:3999/"}
/**
 * Conformance for events: Nerve's own chat code, two tabs of it, against the sidecar and a fake
 * Hermes.
 *
 * Each tab is Nerve's real `GatewayProvider` (its `useWebSocket` hook, through Nerve's real `/ws`
 * proxy, server/lib/ws-proxy.ts, which injects the token and signs a device block) and Nerve's real
 * `ChatProvider`, which subscribes to the session the tab shows and draws what it reads. Only the
 * session list, the settings and the speaker are stood in for: `currentSession` comes from the test.
 *
 * What it shows:
 * - a turn sent from tab A shows in tab B, on the same session, while it runs: the prompt before the
 *   tool has ended, then the tool rows, then the answer, each once, the way an OpenClaw gateway
 *   makes it (the end-to-end run found tab B blank until the tool ended);
 * - a turn made in Hermes by someone else (its CLI) shows in a tab on that session within the
 *   poll interval, once, in order, with no reload;
 * - a session deleted in Hermes empties the tab showing it, and the sidecar stops reading it;
 * - every `session.message` and `sessions.changed` payload sent here reads in Nerve's own handler
 *   (src/features/chat/operations/streamEventHandler.ts) as the gateway event it stands for. The
 *   published schema has no definition of either payload, so this is the check of their shape.
 *
 * The CLI session is shaped like test/fixtures/events-cli-session-messages.json (captured from Hermes
 * v1.0.0 at commit 2e0157dd on 2026-12-09). As in nerve-client.conformance.test.ts, the global
 * WebSocket is the `ws` client pointed at the proxy.
 */
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, render, waitFor } from '@testing-library/react/pure';
import { createElement, useEffect, type Context, type ReactNode } from 'react';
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

// The tab's open session comes from the test; the rest of SessionContext is not used by the chat
vi.mock('@/contexts/SessionContext', async () => {
  const React = await import('react');
  const RoomContext = React.createContext('agent:hermes:main');
  return {
    RoomContext,
    useSessionContext: () => ({ currentSession: React.useContext(RoomContext), sessions: [] }),
  };
});
vi.mock('@/contexts/SettingsContext', () => ({
  useSettings: () => ({ soundEnabled: false, speak: () => {} }),
}));
vi.mock('@/features/voice/audio-feedback', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  playPing: () => {},
}));

import { config as nerveConfig } from '../../../../server/lib/config.js';
import { closeAllWebSockets, setupWebSocketProxy } from '../../../../server/lib/ws-proxy.js';
import { GatewayProvider, useGateway } from '@/contexts/GatewayContext';
import { ChatProvider, useChat } from '@/contexts/ChatContext';
import { HeartbeatRuns } from '@/features/chat/operations/heartbeatRuns';
import { classifyCommittedRow, classifyStreamEvent, extractFinalMessage } from '@/features/chat/operations/streamEventHandler';
import { isFrameOfRoom } from '@/features/sessions/sessionKeys';
import type { ChatEventPayload, GatewayEvent } from '@/types';
import * as SessionModule from '@/contexts/SessionContext';
import { asMessagesPage } from '../../src/hermes/types.js';
import { silentLogger } from '../../src/log.js';
import { startSidecar, type RunningSidecar } from '../../src/server.js';
import { startFakeHermes, type FakeHermes } from '../fake-hermes/index.js';
import { FAST_TIMING, makeTempDir, removeDir, TEST_TOKEN, testConfig } from '../helpers/harness.js';
import { readFrameLog, validateFrames } from '../helpers/schema.js';
import { sessionEventsOf } from '../../src/methods/events.js';

const MAIN = 'agent:hermes:main';
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures');
const CLI_PAGE = asMessagesPage(
  (JSON.parse(readFileSync(path.join(FIXTURES, 'events-cli-session-messages.json'), 'utf8')) as { response: { body: unknown } }).response.body,
  'requested',
);
const CLI_ID = CLI_PAGE.sessionId;
const CLI_KEY = `agent:hermes:direct:${CLI_ID}`;
const RoomContext = (SessionModule as unknown as { RoomContext: Context<string> }).RoomContext;

let fake: FakeHermes | undefined;
let sidecar: RunningSidecar | undefined;
let proxy: http.Server | undefined;
let proxyPort = 0;
const dirs: string[] = [];
let frameLog = '';

class NodeWebSocket extends WsClient {
  constructor(url: string) {
    const target = new URL(url);
    target.host = `127.0.0.1:${proxyPort}`;
    super(target.toString(), { origin: 'http://127.0.0.1:3999' });
  }
}

interface Tab {
  gateway: ReturnType<typeof useGateway>;
  chat: ReturnType<typeof useChat>;
  /** Every event the tab's gateway connection got, as Nerve's handlers get it. */
  events: GatewayEvent[];
  unmount: () => void;
}

/** Hands the tab's gateway and chat to the test after every render. */
function Probe({ report }: { report: (gateway: Tab['gateway'], chat: Tab['chat']) => void }): null {
  const gateway = useGateway();
  const chat = useChat();
  useEffect(() => {
    report(gateway, chat);
  });
  return null;
}

/** One Nerve tab showing `room`, connected to the sidecar through Nerve's proxy. */
async function openTab(room: string): Promise<Tab> {
  const tab: Partial<Tab> = { events: [] };
  const tree = (children: ReactNode) => createElement(RoomContext.Provider, { value: room },
    createElement(GatewayProvider, null, createElement(ChatProvider, null, children)));
  const report = (gateway: Tab['gateway'], chat: Tab['chat']) => {
    tab.gateway = gateway;
    tab.chat = chat;
  };
  const view = render(tree(createElement(Probe, { report })));
  let mounted = true;
  let stopListening = () => {};
  tab.unmount = () => {
    if (!mounted) return;
    mounted = false;
    stopListening();
    view.unmount();
  };
  open.push(tab as Tab);
  await waitFor(() => expect(tab.gateway).toBeDefined());
  stopListening = tab.gateway!.subscribe((msg) => { tab.events!.push(msg); });
  const subscribers = () => sessionEventsOf(sidecar!.ctx)?.watched().find((w) => w.key === room)?.subscribers ?? 0;
  const before = subscribers();
  await act(async () => { await tab.gateway!.connect(`ws://127.0.0.1:${sidecar!.port}`, ''); });
  await waitFor(() => expect(tab.chat?.historyLoaded).toBe(true), { timeout: 10_000, interval: 20 });
  // The history read and the subscription go out on their own (ChatContext): rows stored before the
  // subscription took its start are the history read's, so a scenario waits for the subscription
  await waitFor(() => expect(subscribers()).toBeGreaterThan(before), { timeout: 10_000, interval: 20 });
  return tab as Tab;
}

/** Tabs still mounted: unmounted after each test whatever its outcome, so a failure leaves no socket behind. */
const open: Tab[] = [];
afterEach(async () => {
  for (const tab of open.splice(0)) tab.unmount();
  // Their connections are closed by the time the next test counts subscriptions
  if (sidecar) await waitFor(() => expect(sidecar!.ctx.hub.readyCount).toBe(0), { timeout: 5_000, interval: 20 });
});

/**
 * The `session.message` and `sessions.changed` events a tab got, through Nerve's own readers
 * (src/features/chat/operations/streamEventHandler.ts, heartbeatRuns.ts, sessionKeys.ts). The
 * published schema has no definition of either payload, so this is the check of their shape: a row
 * is a committed row of its room, never a stream or heartbeat frame; a read-again notice is a
 * committed row without one; a list notice is neither. Returns the events by kind.
 */
function expectNerveReads(tab: Tab): { rows: GatewayEvent[]; notices: GatewayEvent[]; listed: GatewayEvent[] } {
  const frames = tab.events.filter((f) => f.event === 'session.message' || f.event === 'sessions.changed');
  const rows = frames.filter((f) => f.event === 'session.message');
  const notices = frames.filter((f) => f.event === 'sessions.changed' && (f.payload as { phase?: string }).phase === 'message' && !(f.payload as { runId?: string }).runId);
  const listed = frames.filter((f) => f.event === 'sessions.changed' && typeof (f.payload as { reason?: string }).reason === 'string');
  const heartbeats = new HeartbeatRuns();
  for (const frame of frames) {
    expect(classifyStreamEvent(frame)).toBeNull();
    expect(heartbeats.observe(frame)).toBeNull();
  }
  for (const frame of rows) {
    const payload = frame.payload as { sessionKey: string; message: { role: string; content: unknown[] }; messageId: string };
    const committed = classifyCommittedRow(frame);
    expect(committed).toEqual({ sessionKey: payload.sessionKey, role: payload.message.role });
    expect(isFrameOfRoom(committed?.sessionKey, payload.sessionKey)).toBe(true);
    expect(['user', 'assistant', 'toolResult']).toContain(committed?.role);
    expect(payload.messageId).toMatch(/^h\d+$/);
    // An assistant row goes through extractFinalMessage for speech
    if (payload.message.role === 'assistant' && payload.message.content.some((b) => (b as { type?: string }).type === 'text')) {
      expect(extractFinalMessage({ state: 'final', message: payload.message } as unknown as ChatEventPayload)?.text).toBeTruthy();
    }
  }
  for (const frame of notices) expect(classifyCommittedRow(frame)).toEqual({ sessionKey: (frame.payload as { sessionKey: string }).sessionKey });
  // A list notice is not about a transcript: ChatContext does not read history for it
  for (const frame of listed) expect(classifyCommittedRow(frame)).toBeNull();
  return { rows, notices, listed };
}

const texts = (tab: Tab) => tab.chat.messages.filter((m) => m.role === 'user' || m.role === 'assistant').map((m) => m.rawText).filter(Boolean);

beforeAll(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'debug').mockImplementation(() => {});
  // Updates come from live sockets, not from test actions: React's act() checks do not apply
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = NodeWebSocket;
  // Each directory is registered as soon as it is made, so a later failure still removes it
  const dataDir = await makeTempDir('events-nerve-data');
  dirs.push(dataDir);
  const stateDir = await makeTempDir('events-state');
  dirs.push(stateDir);
  frameLog = path.join(dataDir, 'frames.jsonl');
  process.env.NERVE_DATA_DIR = dataDir;

  fake = await startFakeHermes();
  fake.store.stepGapMs = 2;
  const cli = fake.store.createSession({ id: CLI_ID, title: 'hsr0-cli-seed', source: 'local', lastActive: 1_796_851_881 });
  for (const row of CLI_PAGE.rows) fake.store.appendRow(cli.id, { role: row.role, content: row.content, finish_reason: row.finish_reason ?? null });

  sidecar = await startSidecar({
    config: testConfig(fake, stateDir, { HERMES_SIDECAR_FRAME_LOG: frameLog }),
    log: silentLogger,
    timing: FAST_TIMING,
    env: { HERMES_SIDECAR_EVENTS_POLL_MS: '250', HERMES_SIDECAR_EVENTS_LIST_POLL_MS: '1000' },
  });
  const mutable = nerveConfig as { gatewayUrl: string; gatewayToken: string };
  mutable.gatewayUrl = `http://127.0.0.1:${sidecar.port}`;
  mutable.gatewayToken = TEST_TOKEN;
  const server = http.createServer();
  proxy = server;
  setupWebSocketProxy(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  proxyPort = (server.address() as AddressInfo).port;
});

// Whatever part of the setup was made is released, every step tried; the first failure is reported
afterAll(async () => {
  const server = proxy;
  const steps: Array<() => unknown> = [
    () => closeAllWebSockets(),
    () => (server ? new Promise<void>((resolve) => server.close(() => resolve())) : undefined),
    () => sidecar?.close(),
    () => fake?.close(),
    ...dirs.map((dir) => () => removeDir(dir)),
  ];
  const results: PromiseSettledResult<unknown>[] = [];
  for (const step of steps) results.push(...await Promise.allSettled([Promise.resolve().then(step)]));
  delete process.env.NERVE_DATA_DIR;
  vi.restoreAllMocks();
  const failed = results.find((x): x is PromiseRejectedResult => x.status === 'rejected');
  if (failed) throw failed.reason;
});

/** The fake Hermes, once the setup made it. */
function hermes(): FakeHermes {
  if (!fake) throw new Error('the fake Hermes did not start');
  return fake;
}

describe('Nerve\'s chat in two tabs on one session', () => {
  it('shows a turn sent from tab A in tab B while it runs: prompt, tool rows, answer, each once', async () => {
    const a = await openTab(MAIN);
    const b = await openTab(MAIN);
    expect(a.gateway.methods?.has('sessions.messages.subscribe')).toBe(true);
    // Both tabs subscribed to the session they show
    await waitFor(() => expect(sidecar!.ctx.hub.ready().length).toBe(2));
    const prompt = 'Run sleep 6 with the terminal tool, then say done.';
    hermes().store.scripts.push([
      // The tool starts only once tab B shows the prompt, so a slow render cannot make the prompt late
      { gate: 'two-tabs-tool' },
      { tool: 'terminal', preview: 'sleep 6', args: { command: 'sleep 6' }, result: 'slept', ms: 1_500 },
      { gate: 'two-tabs-answer' },
      { delta: 'Done, it slept.' },
      { complete: 'Done, it slept.' },
    ]);
    await act(async () => { await a.chat.handleSend(prompt); });

    // Tab B: the prompt and a run going, before the tool has ended
    await waitFor(() => expect(texts(b)).toContain(prompt), { timeout: 5_000, interval: 20 });
    const toolEnded = hermes().store.runs.size > 0 && [...hermes().store.runs.values()].some((r) => r.backlog.some((e) => e.payload.event === 'tool.completed'));
    expect(toolEnded).toBe(false);
    await waitFor(() => expect(b.chat.isGenerating).toBe(true), { timeout: 5_000, interval: 20 });
    await act(async () => { hermes().store.openGate('two-tabs-tool'); });

    // The finished tool, while the run still waits for its answer. Nerve keeps a running turn's rows
    // out of the transcript until its final (src/contexts/ChatContext.tsx, "Rows of a run on screen
    // are reconciled by its final") and shows the tool as done in its activity log; the stored tool
    // result has reached tab B as a session.message row
    const resultRow = () => b.events.some((f) => f.event === 'session.message'
      && (f.payload as { message: { role: string; content: Array<{ text?: string }> } }).message.role === 'toolResult'
      && (f.payload as { message: { content: Array<{ text?: string }> } }).message.content.some((block) => block.text?.includes('slept')));
    await waitFor(() => expect(b.chat.activityLog.some((entry) => entry.phase === 'completed')).toBe(true), { timeout: 8_000, interval: 20 });
    await waitFor(() => expect(resultRow()).toBe(true), { timeout: 8_000, interval: 20 });
    expect(b.chat.isGenerating).toBe(true);

    await act(async () => { hermes().store.openGate('two-tabs-answer'); });
    await waitFor(() => expect(texts(b)).toContain('Done, it slept.'), { timeout: 8_000, interval: 20 });
    await waitFor(() => expect(b.chat.isGenerating).toBe(false), { timeout: 8_000, interval: 20 });
    await new Promise((resolve) => setTimeout(resolve, 800));
    // Once over, history holds the call and its result under one tool call id, as Nerve reads a tool
    // turn (a top-level toolResult entry answers the call its toolCallId names)
    const read = await b.gateway.rpc('chat.history', { sessionKey: MAIN, limit: 20 }) as { messages: Array<{ role: string; toolCallId?: string; content: Array<{ type: string; id?: string; text?: string }> }> };
    const call = read.messages.find((m) => m.role === 'assistant' && m.content.some((x) => x.type === 'toolCall'));
    const callId = call?.content.find((x) => x.type === 'toolCall')?.id;
    expect(callId).toBeTruthy();
    expect(read.messages.find((m) => m.role === 'toolResult' && m.toolCallId === callId)?.content.map((x) => x.text ?? '').join('')).toContain('slept');
    for (const tab of [a, b]) {
      expect(texts(tab).filter((t) => t === prompt)).toHaveLength(1);
      expect(texts(tab).filter((t) => t === 'Done, it slept.')).toHaveLength(1);
      expect(texts(tab).indexOf(prompt)).toBeLessThan(texts(tab).indexOf('Done, it slept.'));
    }
    // Tab B got the turn's rows as session.message, each read by Nerve as a committed row of main
    const { rows } = expectNerveReads(b);
    expect(rows.map((f) => (f.payload as { message: { role: string } }).message.role)).toEqual(['user', 'assistant', 'toolResult', 'assistant']);
    expectNerveReads(a);
  }, 30_000);
});

describe('Nerve\'s chat on a session someone else uses in Hermes', () => {
  it('shows a CLI turn within the poll interval, once, in order, with no reload', async () => {
    const c = await openTab(CLI_KEY);
    await waitFor(() => expect(texts(c)).toEqual(['Reply with the single word: cli-one', 'cli-one']), { timeout: 5_000, interval: 20 });
    hermes().store.scripts.push([
      { tool: 'terminal', preview: 'uname -sr', args: { command: 'uname -sr' }, result: 'Linux 6.8', ms: 50 },
      { complete: 'Linux 6.8' },
    ]);
    const t0 = Date.now();
    const run = hermes().store.startRun(CLI_ID, 'Reply with the kernel version.');
    await waitFor(() => expect(texts(c)).toContain('Reply with the kernel version.'), { timeout: 5_000, interval: 20 });
    await run.done;
    await waitFor(() => expect(texts(c).at(-1)).toBe('Linux 6.8'), { timeout: 5_000, interval: 20 });
    // Within a few poll intervals (250 ms here), not on Nerve's own 30 s session poll
    expect(Date.now() - t0).toBeLessThan(5_000);
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(texts(c)).toEqual(['Reply with the single word: cli-one', 'cli-one', 'Reply with the kernel version.', 'Linux 6.8']);
    const { rows } = expectNerveReads(c);
    expect(rows.length).toBe(4);
  }, 30_000);

  it('empties the tab when Hermes deletes the session, and the sidecar stops reading it', async () => {
    const c = await openTab(CLI_KEY);
    await waitFor(() => expect(texts(c).length).toBeGreaterThan(0), { timeout: 5_000, interval: 20 });
    // The list's first read is the start the changes are told against: wait until it is in
    await waitFor(() => expect(sessionEventsOf(sidecar!.ctx)?.listStarted).toBe(true), { timeout: 5_000, interval: 20 });
    // A session made in Hermes meanwhile, for a create notice
    hermes().store.createSession({ id: 'events_conf_new', title: 'Made in Hermes' });
    await act(async () => { hermes().store.deleteSession(CLI_ID); });
    await waitFor(() => expect(texts(c)).toEqual([]), { timeout: 8_000, interval: 20 });
    const reads = () => hermes().requests.filter((r) => r.path.includes(CLI_ID)).map((r) => `${r.method} ${r.path}`);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const after = reads().length;
    // Several head and list intervals (250 ms and 1 s here): nothing more is asked about it
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(reads().slice(after)).toEqual([]);
    const { notices, listed } = expectNerveReads(c);
    expect(notices.length).toBe(1);
    expect(listed.map((f) => (f.payload as { reason: string }).reason)).toEqual(expect.arrayContaining(['create', 'delete']));
  }, 30_000);
});

describe('every frame of these sessions against @openclaw/gateway-protocol 2026.12.2', () => {
  // Last in the file: it closes the sidecar. It makes its own rows first, so it also runs on its own
  it('validates, except agent events for the sessionKey/agentId Nerve needs', async () => {
    const id = 'events_conf_frames';
    hermes().store.createSession({ id, title: 'Frames' });
    const tab = await openTab(`agent:hermes:direct:${id}`);
    hermes().store.appendRow(id, { role: 'user', content: 'a row for the frame log' });
    await waitFor(() => expect(tab.events.some((f) => f.event === 'session.message')).toBe(true), { timeout: 5_000, interval: 20 });
    expectNerveReads(tab);
    await sidecar!.close();
    const report = validateFrames(readFrameLog(frameLog));
    expect(report.failures).toEqual([]);
    const events = readFrameLog(frameLog).map((f) => f.frame as { type?: string; event?: string });
    expect(events.some((f) => f.type === 'event' && f.event === 'session.message')).toBe(true);
  }, 30_000);
});
