// @vitest-environment jsdom
// @vitest-environment-options {"url": "http://127.0.0.1:3999/"}
/**
 * HS-09: Nerve's chat view (its real ChatProvider: ChatContext, useChatMessages, useChatRecovery
 * and the operations under them) against the sidecar and a fake Hermes. The scenarios are the
 * ones Nerve's own hardest suites play against its gateway simulator (src/contexts/
 * ChatContext.paging.sim.test.tsx, ChatContext.sim.test.tsx, src/hooks/useChatMessages.paging.
 * test.ts), here with the real thing behind the socket:
 *
 * - scrolling a long, byte-budgeted conversation back to its start;
 * - an agent answering while the reader is scrolled back;
 * - a page that fails, then Retry; a page that is slow; the connection dropping mid page walk;
 * - the conversation compacted in place, or rotated to a new session id, under the reader;
 * - the connection dropping mid run; a send whose answer was lost; answers arriving out of order;
 *   every frame delivered twice;
 * - a reply too long for history, read whole with "Show more".
 *
 * The oracle is Nerve's own: once everything settles, the rows on screen are the rows of one read
 * of the whole transcript, and the live view is what a fresh page load shows, with no run left
 * on screen and no prompt pending or shown as failed that Hermes ran.
 *
 * `useGateway()` is a real protocol v4 connection (hs09-live-gateway.ts) instead of Nerve's
 * simulator; the session and settings contexts are stubbed as the simulator suites stub them.
 * Timers are real: the sockets are.
 */
import { createElement, useEffect } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react/pure';
import type { useChat as UseChat } from '@/contexts/ChatContext';
import { keepUnsentMessages, processChatMessages, transcriptRowId } from '@/features/chat/operations';
import type { ChatMsg } from '@/features/chat/types';
import type { ChatMessage } from '@/types';
import { sleep, startHarness, type Harness } from '../helpers/harness.js';
import { LiveGateway } from './hs09-live-gateway.js';

type ChatApi = ReturnType<typeof UseChat>;

const holder: { gateway: LiveGateway | null; room: string } = { gateway: null, room: '' };

vi.mock('@/contexts/GatewayContext', () => ({
  useGateway: () => {
    const gw = holder.gateway!;
    return { connectionState: gw.connectionState, rpc: gw.rpc, subscribe: gw.subscribe };
  },
}));
vi.mock('@/contexts/SessionContext', () => ({
  useSessionContext: () => ({ currentSession: holder.room, sessions: [] }),
}));
vi.mock('@/contexts/SettingsContext', () => ({
  useSettings: () => ({ soundEnabled: false, speak: () => {} }),
}));
vi.mock('@/features/voice/audio-feedback', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  playPing: () => {},
}));

const ROOM_ID = 'long_room';
const ROOM = `agent:hermes:direct:${ROOM_ID}`;
/** Turns in a room long enough that, scrolled back a page (and Nerve's read-ahead), pages are still left to read. */
const LONG = 380;

let h: Harness | null = null;
const gateways: LiveGateway[] = [];
const apps: Array<{ unmount(): void }> = [];

beforeAll(() => {
  // React reports state set by socket frames outside act(); the frames are what is under test
  const error = console.error.bind(console);
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    if (typeof args[0] === 'string' && args[0].includes('not wrapped in act')) return;
    error(...args);
  });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'debug').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(async () => {
  for (const app of apps.splice(0)) app.unmount();
  cleanup();
  for (const gw of gateways.splice(0)) gw.close();
  holder.gateway = null;
  await h?.close();
  h = null;
});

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

async function start(turns = 140, options: { env?: Record<string, string> } = {}): Promise<Harness> {
  h = await startHarness({ env: options.env, seed: (fake) => seedRoom(fake.store, turns) });
  h.fake.store.stepGapMs = 5;
  holder.room = ROOM;
  return h;
}

async function mount(): Promise<{ gw: LiveGateway; getChat: () => ChatApi; rerender: () => void; unmount: () => void }> {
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
async function settle(gw: LiveGateway, quietMs = 350, limitMs = 15_000): Promise<void> {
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

async function until(test: () => boolean, what: string, timeoutMs = 8_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!test()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await act(async () => { await sleep(15); });
  }
}

/** The reader nears the top: loadMore until the start, or `pages` older pages were read. */
async function scrollBack(app: Awaited<ReturnType<typeof mount>>, pages = 100): Promise<void> {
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

const shape = (rows: ChatMsg[]) => rows.map((row) => ({ ...row, msgId: transcriptRowId(row) ?? '(generated)' }));

/** One read of the whole transcript, as the view would show it. */
async function wholeTranscript(): Promise<ReturnType<typeof shape>> {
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
function view(m: ChatMsg) {
  return {
    role: m.role,
    text: m.rawText,
    ...(m.toolGroup ? { tools: m.toolGroup.length } : {}),
    ...(m.intermediate ? { intermediate: true } : {}),
    ...(m.isThinking ? { thinking: true } : {}),
  };
}

/** Problems the simulator suite looks for once everything settled. */
function problems(chat: ChatApi): string[] {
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
async function expectLiveEqualsFreshLoad(app: Awaited<ReturnType<typeof mount>>): Promise<void> {
  await settle(app.gw);
  await scrollBack(app);
  await settle(app.gw);
  const chat = app.getChat();
  expect(problems(chat)).toEqual([]);
  const live = chat.messages.filter((m) => !(m.role === 'system' && m.rawText.startsWith('Send error'))).map(view);
  expect(live).toEqual((await wholeTranscript()).map(view));
}

describe('scrolling a long conversation back to its start', () => {
  it('loads page after page until the start, with no row missing or shown twice', async () => {
    await start();
    const app = await mount();
    await settle(app.gw);
    expect(app.getChat().hasMore).toBe(true);
    await scrollBack(app);
    const chat = app.getChat();
    expect(chat.hasMore).toBe(false);
    expect(chat.olderHistory).toMatchObject({ state: 'idle', start: true, reloaded: false });
    expect(shape(chat.messages)).toEqual(await wholeTranscript());
    const ids = chat.messages.map((row) => row.msgId);
    expect(new Set(ids).size).toBe(ids.length);
    // It took cursor pages, each asked with the cursor of the one before it
    const cursors = app.gw.sent('chat.history').map((p) => p.cursor).filter(Boolean);
    expect(cursors.length).toBeGreaterThan(1);
    expect(new Set(cursors).size).toBe(cursors.length);
  }, 30_000);

  it('keeps every page loaded while an agent answers, then finds the answer among the rows', async () => {
    await start();
    const app = await mount();
    await settle(app.gw);
    await scrollBack(app, 1);
    const loaded = app.getChat().messages.slice();
    h!.fake.store.scripts.push([{ delta: 'Looking. ' }, { tool: 'terminal', preview: 'ls', args: { command: 'ls' }, result: 'a b c', ms: 40 }, { delta: 'Three files.' }, { complete: 'Three files.' }]);
    await act(async () => { await app.getChat().handleSend('How many files are there?'); });
    await settle(app.gw);
    const during = app.getChat().messages;
    expect(during.at(-1)?.rawText).toContain('Three files.');
    // The rows kept are the very rows that were there, in order
    const kept = during.filter((row) => loaded.includes(row));
    expect(kept.length).toBeGreaterThan(loaded.length - 10);
    expect(kept).toEqual(loaded.slice(loaded.indexOf(kept[0])));
    expect(app.getChat().olderHistory.reloaded).toBe(false);
    await scrollBack(app);
    expect(app.getChat().olderHistory.start).toBe(true);
    expect(shape(app.getChat().messages)).toEqual(await wholeTranscript());
  }, 30_000);

  it('shows a page that failed at the top, and loads it on Retry', async () => {
    await start();
    const app = await mount();
    await settle(app.gw);
    h!.fake.failNext('GET', '/api/sessions/:id/messages', 500);
    await scrollBack(app, 1);
    await until(() => app.getChat().olderHistory.state === 'error', 'the page error');
    expect(app.getChat().olderHistory.error).toMatch(/Hermes|failed|500/);
    expect(app.getChat().hasMore).toBe(true);
    const rows = app.getChat().messages.length;
    await act(async () => { app.getChat().retryOlderHistory(); });
    await settle(app.gw);
    await until(() => app.getChat().olderHistory.state !== 'loading', 'the retry');
    await scrollBack(app);
    expect(app.getChat().olderHistory.state).toBe('idle');
    expect(app.getChat().messages.length).toBeGreaterThan(rows);
    expect(shape(app.getChat().messages)).toEqual(await wholeTranscript());
  }, 30_000);

  it('waits for a slow page, and keeps a run that ends meanwhile', async () => {
    await start();
    const app = await mount();
    await settle(app.gw);
    h!.fake.delayNext('GET', '/api/sessions/:id/messages', 900);
    h!.fake.store.scripts.push([{ delay: 100 }, { complete: 'Done while you scrolled.' }]);
    const cursors = () => app.gw.sent('chat.history').filter((p) => p.cursor).length;
    const before = cursors();
    for (let i = 0; i < 50 && cursors() === before; i++) await act(async () => { app.getChat().loadMore(); });
    expect(app.getChat().olderHistory.state).toBe('loading');
    await act(async () => { await app.getChat().handleSend('Answer while I scroll'); });
    await settle(app.gw);
    await scrollBack(app);
    expect(shape(app.getChat().messages)).toEqual(await wholeTranscript());
    expect(problems(app.getChat())).toEqual([]);
  }, 30_000);

  it('keeps every page loaded through a connection dropped in the middle of a page read', async () => {
    await start(LONG);
    const app = await mount();
    await settle(app.gw);
    await scrollBack(app, 1);
    const loaded = app.getChat().messages.slice();
    // The page's answer is on the wire, not yet read, when the connection drops
    const held = app.gw.holdNext((method, params) => method === 'chat.history' && Boolean(params.cursor));
    let arrived = false;
    void held.arrived.then(() => { arrived = true; });
    for (let i = 0; i < 50 && !arrived; i++) {
      await act(async () => { app.getChat().loadMore(); });
      await act(async () => { await sleep(10); });
    }
    expect(arrived).toBe(true);
    expect(app.getChat().olderHistory.state).toBe('loading');
    act(() => app.gw.drop());
    app.rerender();
    await act(async () => { await sleep(300); });
    await app.gw.reconnect();
    app.rerender();
    await settle(app.gw);
    const after = app.getChat().messages;
    expect(after.length).toBeGreaterThanOrEqual(loaded.length);
    expect(after.filter((row) => loaded.includes(row)).length).toBeGreaterThan(loaded.length - 10);
    expect(app.getChat().olderHistory.reloaded).toBe(false);
    if (app.getChat().olderHistory.state === 'error') await act(async () => { app.getChat().retryOlderHistory(); });
    await scrollBack(app);
    expect(shape(app.getChat().messages)).toEqual(await wholeTranscript());
  }, 30_000);
});

describe('the conversation changing under a reader', () => {
  // DEFECT (foundation, src/core/historyReader.ts readHistoryPage; the same one as in
  // hs09-compaction.test.ts): scrolled back this far, Nerve's next page is asked with a cursor that
  // ends at the edge of a 500-row Hermes window (`before: null`, Hermes' own `before_cursor`). After
  // Hermes' default in-place compaction the sidecar follows it unchecked: the fake answers an empty
  // page with no cursor, Nerve marks the start reached, and keeps the rows from before the
  // compaction (Hermes v1.0.0, whose cursor survives compaction, would hand out compacted rows
  // above them instead). The live view then differs from a fresh load. Expected to fail until the
  // foundation checks every cursor against the conversation it reads.
  it.fails('opens from the newest end again, and says so, when Hermes compacted it in place [defect: page-boundary cursor not checked]', async () => {
    await start(LONG);
    const app = await mount();
    await settle(app.gw);
    await scrollBack(app, 1);
    // Hermes v1.0.0's default compaction: same session id, the active rows written again under new ids
    h!.fake.store.compactInPlace(ROOM_ID, (row) => (row.role === 'assistant' && typeof row.content === 'string' ? row.content.slice(0, 120) : row.content));
    await scrollBack(app, 1);
    await settle(app.gw);
    expect(app.getChat().olderHistory.reloaded).toBe(true);
    await scrollBack(app);
    expect(shape(app.getChat().messages)).toEqual(await wholeTranscript());
  }, 30_000);

  it('opens from the newest end again when compression rotated it to a new session id', async () => {
    await start(LONG);
    const app = await mount();
    await settle(app.gw);
    await scrollBack(app, 1);
    // `compression.in_place: false`: a new id continues the conversation, twice in one turn
    h!.fake.store.rotate(ROOM_ID);
    const tip = h!.fake.store.rotate(ROOM_ID);
    h!.fake.store.appendRow(tip.id, { role: 'user', content: 'After the rotation' });
    h!.fake.store.appendRow(tip.id, { role: 'assistant', content: 'Still here.', finish_reason: 'stop' });
    await scrollBack(app, 1);
    await settle(app.gw);
    // The sidecar answered the stale cursor with a fresh tail. The fake's rotation keeps the rows'
    // ids, so Nerve can join that tail to what it holds and need not start over
    expect(app.gw.historyAnswers.some((a) => a.cursor && a.windowReset)).toBe(true);
    await scrollBack(app);
    expect(shape(app.getChat().messages)).toEqual(await wholeTranscript());
    // The sidecar follows the live id
    expect(h!.sidecar.ctx.state.session(ROOM)?.sessionId).toBe(tip.id);
  }, 30_000);
});

describe('a run, and the connection under it', () => {
  it('ends where a fresh load would, when the connection drops in the middle of a tool', async () => {
    await start(12);
    const app = await mount();
    await settle(app.gw);
    h!.fake.store.scripts.push([{ delta: 'On it. ' }, { tool: 'terminal', preview: 'sleep 1', args: { command: 'sleep 1' }, result: 'slept', ms: 30 }, { gate: 'mid-run' }, { delta: 'Slept well.' }, { complete: 'Slept well.' }]);
    await act(async () => { await app.getChat().handleSend('Sleep for a second'); });
    await until(() => app.getChat().isGenerating, 'the run on screen');
    await act(async () => { await sleep(150); });
    act(() => app.gw.drop());
    app.rerender();
    await act(async () => { await sleep(200); });
    h!.fake.store.openGate('mid-run');
    await act(async () => { await sleep(100); });
    await app.gw.reconnect();
    app.rerender();
    await expectLiveEqualsFreshLoad(app);
  }, 30_000);

  it('runs a send once whose answer was lost with the connection, and does not show it as failed', async () => {
    await start(12);
    const app = await mount();
    await settle(app.gw);
    // The sidecar's answer waits on Hermes; the connection drops before it comes
    h!.fake.delayNext('POST', '/v1/runs', 250);
    h!.fake.store.scripts.push([{ delta: 'Got it.' }, { complete: 'Got it.' }]);
    let sent: Promise<unknown> = Promise.resolve();
    await act(async () => { sent = app.getChat().handleSend('Did this arrive?').catch(() => {}); });
    await until(() => app.gw.sent('chat.send').length === 1, 'the send');
    act(() => app.gw.drop());
    app.rerender();
    await act(async () => { await sleep(350); });
    await app.gw.reconnect();
    app.rerender();
    await act(async () => { await sent; });
    await settle(app.gw);
    const runs = [...h!.fake.store.runs.values()].filter((run) => run.input === 'Did this arrive?');
    expect(runs).toHaveLength(1);
    const prompts = app.getChat().messages.filter((m) => m.role === 'user' && m.rawText === 'Did this arrive?');
    expect(prompts).toHaveLength(1);
    await expectLiveEqualsFreshLoad(app);
  }, 30_000);

  it('keeps the newer transcript when the history reads after a run answer out of order', async () => {
    await start(12);
    const app = await mount();
    await settle(app.gw);
    h!.fake.store.scripts.push([{ tool: 'terminal', preview: 'date', args: { command: 'date' }, result: 'today', ms: 20 }, { delay: 700 }, { delta: 'It is today.' }, { complete: 'It is today.' }]);
    await act(async () => { await app.getChat().handleSend('What day is it?'); });
    await until(() => app.getChat().isGenerating, 'the run on screen');
    // The read after the tool result answers only after the read after the run's end has
    const held = app.gw.holdNext((method) => method === 'chat.history', { untilNext: true });
    let arrived = false;
    void held.arrived.then(() => { arrived = true; });
    await until(() => arrived, 'a history read during the run', 5_000);
    await until(() => !app.gw.holding, 'the older answer let through after the newer one', 8_000);
    await expectLiveEqualsFreshLoad(app);
  }, 30_000);

  it('shows each frame once when every frame arrives twice', async () => {
    await start(12);
    const app = await mount();
    await settle(app.gw);
    // The provider subscribes again when `subscribe` changes: from now on each frame comes twice
    const subscribe = app.gw.subscribe;
    (app.gw as unknown as { subscribe: LiveGateway['subscribe'] }).subscribe = (handler) => subscribe((msg) => { handler(msg); handler(structuredClone(msg)); });
    app.rerender();
    h!.fake.store.scripts.push([{ delta: 'Twice ' }, { tool: 'terminal', preview: 'echo', args: { command: 'echo' }, result: 'x', ms: 10 }, { delta: 'once.' }, { complete: 'Twice once.' }]);
    await act(async () => { await app.getChat().handleSend('Say it once'); });
    await expectLiveEqualsFreshLoad(app);
  }, 30_000);
});

describe('rows too long for a page', () => {
  it('shows a reply history cut short, and reads it whole on "Show more"', async () => {
    await start(4);
    const app = await mount();
    await settle(app.gw);
    const long = `${'A very long reply. '.repeat(12_000)}The end.`;
    h!.fake.store.scripts.push([{ tool: 'terminal', preview: 'cat big.log', args: { command: 'cat big.log' }, result: 'log line\n'.repeat(8_000), ms: 10 }, { complete: long }]);
    await act(async () => { await app.getChat().handleSend('Write a very long reply'); });
    await settle(app.gw);
    // A fresh view reads it from history, cut short
    app.unmount();
    const fresh = await mount();
    await settle(fresh.gw);
    const row = fresh.getChat().messages.find((m) => m.role === 'assistant' && m.rawText.startsWith('A very long reply.'))!;
    expect(row.cutShort).toBe(true);
    expect(row.rawText.length).toBeLessThan(long.length);
    await act(async () => { await fresh.getChat().showFullMessage(row); });
    await settle(fresh.gw);
    const whole = fresh.getChat().messages.find((m) => m.role === 'assistant' && m.rawText.startsWith('A very long reply.'))!;
    expect(whole.rawText).toBe(long);
    expect(whole.cutShort).toBeFalsy();
    expect(fresh.gw.sent('chat.message.get')).toHaveLength(1);
  }, 30_000);
});
