/**
 * HS-09: what the chat-view conformance files share (hs09-chat-view.conformance.test.ts,
 * hs09-chat-run.conformance.test.ts): a seeded long conversation, Nerve's ChatProvider mounted on a
 * real connection (hs09-live-gateway.ts), and the waits and oracles of Nerve's own simulator suites.
 *
 * Each test file mocks Nerve's gateway, session and settings contexts itself (`vi.mock` is hoisted
 * per file); the mocks read `holder`.
 */
import { createElement, useEffect } from 'react';
import { expect, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react/pure';
import type { useChat as UseChat } from '@/contexts/ChatContext';
import { keepUnsentMessages, processChatMessages, transcriptRowId } from '@/features/chat/operations';
import type { ChatMsg } from '@/features/chat/types';
import type { ChatMessage } from '@/types';
import { sleep, startHarness, type Harness } from '../helpers/harness.js';
import { LiveGateway } from './hs09-live-gateway.js';

export type ChatApi = ReturnType<typeof UseChat>;

export const holder: { gateway: LiveGateway | null; room: string } = { gateway: null, room: '' };

export const ROOM_ID = 'long_room';
export const ROOM = `agent:hermes:direct:${ROOM_ID}`;
/** Turns in a room long enough that, scrolled back a page (and Nerve's read-ahead), pages are still left to read. */
export const LONG = 380;

let h: Harness | null = null;

/** The harness of the test running now. */
export function harness(): Harness {
  return h!;
}
const gateways: LiveGateway[] = [];
const apps: Array<{ unmount(): void }> = [];

/** Quiet the console of what the view logs, keeping real errors. Call from `beforeAll`. */
export function quietConsole(): void {
  // React reports state set by socket frames outside act(); the frames are what is under test
  const error = console.error.bind(console);
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    if (typeof args[0] === 'string' && args[0].includes('not wrapped in act')) return;
    error(...args);
  });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'debug').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
}

/** Unmount what is mounted, close the connections and the harness. Call from `afterEach`. */
export async function cleanUp(): Promise<void> {
  for (const app of apps.splice(0)) app.unmount();
  cleanup();
  for (const gw of gateways.splice(0)) gw.close();
  holder.gateway = null;
  await h?.close();
  h = null;
}

/** A conversation longer than one page holds, by bytes and by count, with tool turns among the replies. */
function seedRoom(store: Harness['fake']['store'], turns: number): void {
  store.createSession({ id: ROOM_ID, title: 'A long conversation', lastActive: 1_796_000_000 });
  for (let i = 1; i <= turns; i++) {
    store.appendRow(ROOM_ID, { role: 'user', content: `Question ${i}: ${'ü'.repeat(i % 7)} what about part ${i}?`, display_kind: 'internal_notification' });
    if (i % 5 === 0) {
      const id = `call_seed_${i}`;
      store.appendRow(ROOM_ID, { role: 'assistant', content: `Checking part ${i}.`, tool_calls: [{ id, call_id: id, type: 'function', function: { name: 'terminal', arguments: JSON.stringify({ command: `ls part-${i}` }) } }], finish_reason: 'tool_calls' });
      store.appendRow(ROOM_ID, { role: 'tool', content: JSON.stringify({ output: `part-${i}.txt\n`.repeat(20), exit_code: 0, error: null }), tool_call_id: id, tool_name: 'terminal' });
    }
    // Replies of 0.2 to 6 KB, some with multi-byte characters: a page fills by bytes before it fills by count
    const size = 200 + ((i * 2_731) % 5_800);
    store.appendRow(ROOM_ID, { role: 'assistant', content: `Answer ${i}: ${(i % 3 === 0 ? 'résumé 🚀 ' : 'plain words ').repeat(Math.ceil(size / 12)).slice(0, size)}`, finish_reason: 'stop' });
    if (i === 1) store.appendRow(ROOM_ID, { role: 'session_meta' });
  }
}

export async function start(turns = 140, options: { env?: Record<string, string> } = {}): Promise<Harness> {
  h = await startHarness({ env: options.env, seed: (fake) => seedRoom(fake.store, turns) });
  h.fake.store.stepGapMs = 5;
  holder.room = ROOM;
  return h;
}

export async function mount(): Promise<{ gw: LiveGateway; getChat: () => ChatApi; rerender: () => void; unmount: () => void }> {
  const gw = new LiveGateway(h!.sidecar.url);
  gateways.push(gw);
  await gw.connect();
  holder.gateway = gw;
  const { ChatProvider, useChat } = await import('@/contexts/ChatContext');
  let chat: ChatApi | null = null;
  function Consumer() {
    const value = useChat();
    useEffect(() => {
      chat = value;
    }, [value]);
    return null;
  }
  const tree = () => createElement(ChatProvider, null, createElement(Consumer));
  let rendered!: ReturnType<typeof render>;
  act(() => { rendered = render(tree()); });
  const app = {
    gw,
    getChat: () => chat!,
    rerender: () => act(() => { rendered.rerender(tree()); }),
    unmount: () => {
      act(() => rendered.unmount());
      const at = apps.indexOf(app);
      if (at >= 0) apps.splice(at, 1);
    },
  };
  apps.push(app);
  return app;
}

/**
 * Let the sidecar, Hermes and the view finish what they are doing: no request out, no run, nothing
 * new for a while (longer than ChatContext's 300 ms history refresh, so one it scheduled has gone out).
 */
export async function settle(gw: LiveGateway, quietMs = 350, limitMs = 15_000): Promise<void> {
  const end = Date.now() + limitMs;
  let seen = gw.activity;
  let quietSince = Date.now();
  while (Date.now() - quietSince < quietMs) {
    if (Date.now() > end) throw new Error('the view did not settle');
    await act(async () => { await sleep(25); });
    const busy = gw.inFlight > 0 || (h?.sidecar.ctx.runs.activeRuns().length ?? 0) > 0 || h?.sidecar.ctx.runs.isBusy(ROOM);
    if (busy || gw.activity !== seen) {
      seen = gw.activity;
      quietSince = Date.now();
    }
  }
}

export async function until(test: () => boolean, what: string, timeoutMs = 8_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!test()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await act(async () => { await sleep(15); });
  }
}

/** The reader nears the top: loadMore until the start, or `pages` older pages were read. */
export async function scrollBack(app: Awaited<ReturnType<typeof mount>>, pages = 100): Promise<void> {
  const startPages = app.gw.sent('chat.history').filter((p) => p.cursor).length;
  for (let i = 0; i < 200 && app.getChat().hasMore; i++) {
    if (app.gw.sent('chat.history').filter((p) => p.cursor).length - startPages >= pages) break;
    const before = app.gw.activity;
    await act(async () => { app.getChat().loadMore(); });
    await act(async () => { await sleep(15); });
    if (app.gw.activity !== before || app.gw.inFlight > 0) await settle(app.gw, 150);
    if (app.getChat().olderHistory.state === 'error') break;
  }
}

export const shape = (rows: ChatMsg[]) => rows.map((row) => ({ ...row, msgId: transcriptRowId(row) ?? '(generated)' }));

/** One read of the whole transcript, as the view would show it. */
export async function wholeTranscript(): Promise<ReturnType<typeof shape>> {
  const gw = new LiveGateway(h!.sidecar.url);
  gateways.push(gw);
  await gw.connect();
  const messages: ChatMessage[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 20; i++) {
    const read = await gw.rpc('chat.history', { sessionKey: ROOM, limit: 1000, maxBytes: 16 * 1024 * 1024, ...(cursor ? { cursor } : {}) }) as { messages: ChatMessage[]; olderCursor?: string };
    messages.unshift(...read.messages);
    cursor = read.olderCursor;
    if (!cursor) break;
  }
  gw.close();
  return shape(keepUnsentMessages([], processChatMessages(messages, { sessionKey: ROOM })));
}

/** What a person sees of a row. */
export function view(m: ChatMsg) {
  return {
    role: m.role,
    text: m.rawText,
    ...(m.toolGroup ? { tools: m.toolGroup.length } : {}),
    ...(m.intermediate ? { intermediate: true } : {}),
    ...(m.isThinking ? { thinking: true } : {}),
  };
}

/** Problems the simulator suite looks for once everything settled. */
export function problems(chat: ChatApi): string[] {
  const out: string[] = [];
  if (chat.isGenerating) out.push('a run is still on screen (isGenerating)');
  if (chat.stream.html) out.push(`a stream is still showing: ${JSON.stringify(chat.stream.html.slice(0, 60))}`);
  const pending = chat.messages.filter((m) => m.pending);
  if (pending.length > 0) out.push(`prompts still pending: ${pending.map((m) => m.rawText).join(', ')}`);
  const failed = chat.messages.filter((m) => m.failed);
  if (failed.length > 0) out.push(`prompts shown as failed: ${failed.map((m) => m.rawText).join(', ')}`);
  return out;
}

/**
 * The live view, scrolled to the start, against what a fresh page load scrolled to the start shows:
 * the whole transcript as Nerve processes it (the first paging test shows a fresh view ends exactly there).
 */
export async function expectLiveEqualsFreshLoad(app: Awaited<ReturnType<typeof mount>>): Promise<void> {
  await settle(app.gw);
  await scrollBack(app);
  await settle(app.gw);
  const chat = app.getChat();
  expect(problems(chat)).toEqual([]);
  const live = chat.messages.filter((m) => !(m.role === 'system' && m.rawText.startsWith('Send error'))).map(view);
  expect(live).toEqual((await wholeTranscript()).map(view));
}
