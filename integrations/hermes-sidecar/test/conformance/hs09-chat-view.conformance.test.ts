// @vitest-environment jsdom
// @vitest-environment-options {"url": "http://127.0.0.1:3999/"}
/**
 * HS-09: Nerve's chat view (its real ChatProvider: ChatContext, useChatMessages, useChatRecovery
 * and the operations under them) against the sidecar and a fake Hermes, scrolling back through a
 * long conversation. The scenarios are the ones Nerve's own paging suites play against its gateway
 * simulator (src/contexts/ChatContext.paging.sim.test.tsx, src/hooks/useChatMessages.paging.test.ts),
 * here with the real thing behind the socket:
 *
 * - scrolling a long, byte-budgeted conversation back to its start;
 * - an agent answering while the reader is scrolled back;
 * - a page that fails, then Retry; a page that is slow; the connection dropping mid page read;
 * - the conversation compacted in place, or rotated to a new session id, under the reader.
 *
 * The oracle is Nerve's own: once everything settles, the rows on screen are the rows of one read
 * of the whole transcript. Runs and the connection under them are in hs09-chat-run.conformance.test.ts;
 * the shared setup is hs09-chat-support.ts. Timers are real: the sockets are.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act } from '@testing-library/react/pure';
import { sleep } from '../helpers/harness.js';
import { cleanUp, harness, holder, LONG, mount, problems, quietConsole, ROOM, ROOM_ID, scrollBack, settle, shape, start, until, wholeTranscript } from './hs09-chat-support.js';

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

beforeAll(() => quietConsole());
afterEach(async () => { await cleanUp(); });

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
    harness().fake.store.scripts.push([{ delta: 'Looking. ' }, { tool: 'terminal', preview: 'ls', args: { command: 'ls' }, result: 'a b c', ms: 40 }, { delta: 'Three files.' }, { complete: 'Three files.' }]);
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
    harness().fake.failNext('GET', '/api/sessions/:id/messages', 500);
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
    harness().fake.delayNext('GET', '/api/sessions/:id/messages', 900);
    harness().fake.store.scripts.push([{ delay: 100 }, { complete: 'Done while you scrolled.' }]);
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
    harness().fake.store.compactInPlace(ROOM_ID, (row) => (row.role === 'assistant' && typeof row.content === 'string' ? row.content.slice(0, 120) : row.content));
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
    harness().fake.store.rotate(ROOM_ID);
    const tip = harness().fake.store.rotate(ROOM_ID);
    harness().fake.store.appendRow(tip.id, { role: 'user', content: 'After the rotation' });
    harness().fake.store.appendRow(tip.id, { role: 'assistant', content: 'Still here.', finish_reason: 'stop' });
    await scrollBack(app, 1);
    await settle(app.gw);
    // The sidecar answered the stale cursor with a fresh tail. The fake's rotation keeps the rows'
    // ids, so Nerve can join that tail to what it holds and need not start over
    expect(app.gw.historyAnswers.some((a) => a.cursor && a.windowReset)).toBe(true);
    await scrollBack(app);
    expect(shape(app.getChat().messages)).toEqual(await wholeTranscript());
    // The sidecar follows the live id
    expect(harness().sidecar.ctx.state.session(ROOM)?.sessionId).toBe(tip.id);
  }, 30_000);
});
