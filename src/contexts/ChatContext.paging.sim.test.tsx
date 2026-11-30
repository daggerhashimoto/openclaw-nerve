/**
 * Scrolling a long conversation back to its start, against the simulated gateway
 * (src/test/sim/gatewaySim.ts) paging `chat.history` the way OpenClaw does: byte-budgeted
 * pages, an opaque cursor to the page before, no `hasMore` on a cursor page.
 *
 * The room opens on its newest entries; each `loadMore` is the reader nearing the top.
 * Along the way an agent answers, the connection drops, a page fails; none of it may drop
 * a page loaded, and the rows at the end must be the rows of one read of the whole transcript.
 *
 *   npx vitest run src/contexts/ChatContext.paging.sim.test.tsx
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, cleanup } from '@testing-library/react';
import { useEffect } from 'react';
import type { useChat as UseChat } from './ChatContext';
import type { ChatMessage } from '@/types';
import type { ChatMsg } from '@/features/chat/types';
import { keepUnsentMessages, processChatMessages, transcriptRowId } from '@/features/chat/operations';
import { SimGateway, SIM_SESSION, SIM_START } from '@/test/sim/gatewaySim';
import { T0, longTranscript } from '@/test/fixtures/historyTranscripts';

type ChatApi = ReturnType<typeof UseChat>;

const holder: { gateway: SimGateway | null } = { gateway: null };

vi.mock('./GatewayContext', () => ({
  useGateway: () => {
    const gw = holder.gateway!;
    return { connectionState: gw.connectionState, rpc: gw.rpc, subscribe: gw.subscribe };
  },
}));
vi.mock('./SessionContext', () => ({
  useSessionContext: () => ({ currentSession: SIM_SESSION, sessions: [] }),
}));
vi.mock('./SettingsContext', () => ({
  useSettings: () => ({ soundEnabled: false, speak: () => {} }),
}));
vi.mock('@/features/voice/audio-feedback', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  playPing: () => {},
}));

/** The fixture conversation, moved to the days before the simulation starts. */
function conversation(copies: number): ChatMessage[] {
  const shift = SIM_START - 20 * 86_400_000 - T0;
  return longTranscript(copies).map((entry) => ({ ...entry, timestamp: Number(entry.timestamp) + shift })) as ChatMessage[];
}

const shape = (rows: ChatMsg[]) => rows.map((row) => ({ ...row, msgId: transcriptRowId(row) ?? '(generated)' }));
/** What one read of the whole transcript shows (rows only the screen holds left out). */
const wholeTranscript = (gw: SimGateway) => shape(keepUnsentMessages([], processChatMessages(structuredClone(gw.transcript) as unknown as ChatMessage[], { sessionKey: SIM_SESSION })));

async function tick(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function mount(gateway: SimGateway) {
  holder.gateway = gateway;
  const { ChatProvider, useChat } = await import('./ChatContext');
  let chat: ChatApi | null = null;
  function Consumer() {
    const value = useChat();
    useEffect(() => {
      chat = value;
    }, [value]);
    return null;
  }
  const tree = () => (
    <ChatProvider>
      <Consumer />
    </ChatProvider>
  );
  const rendered = render(tree());
  return { getChat: () => chat!, rerender: () => rendered.rerender(tree()), unmount: () => rendered.unmount() };
}

/** Let the gateway answer everything outstanding and every timer run out. */
async function settle(gw: SimGateway) {
  for (let quietMs = 0, guard = 0; quietMs < 6_000 && guard < 5_000; guard++) {
    if (gw.canDeliver) {
      await act(async () => gw.deliverNext());
      quietMs = 0;
    } else if (gw.canAnswer) {
      gw.answerOne();
    } else if (gw.canHandle) {
      gw.handleOne();
    } else if (gw.runActive) {
      gw.stepRun();
    } else {
      await tick(500);
      quietMs += 500;
    }
  }
}

/** The reader nears the top, and the gateway answers: until `pages` were asked for or nothing is left. */
async function scrollBack(app: Awaited<ReturnType<typeof mount>>, gw: SimGateway, pages = 100) {
  for (let i = 0; i < pages && app.getChat().hasMore; i++) {
    await act(async () => { app.getChat().loadMore(); });
    await settle(gw);
  }
}

describe('scrolling a conversation back to its start', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'requestAnimationFrame', 'cancelAnimationFrame'],
    });
    vi.setSystemTime(SIM_START);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    holder.gateway = null;
  });

  function longRoom(seed: number) {
    const gw = new SimGateway(seed, [], { defaultMaxBytes: 16_000 });
    gw.transcript.push(...(conversation(6) as never[]));
    return gw;
  }

  it('loads page after page until the start, with no row missing or shown twice', async () => {
    const gw = longRoom(1);
    const app = await mount(gw);
    await settle(gw);
    const chat = app.getChat();
    expect(chat.hasMore).toBe(true);
    expect(chat.olderHistory.start).toBe(false);

    await scrollBack(app, gw);

    const end = app.getChat();
    expect(end.hasMore).toBe(false);
    expect(end.olderHistory).toMatchObject({ state: 'idle', start: true, reloaded: false });
    expect(shape(end.messages)).toEqual(wholeTranscript(gw));
    const ids = end.messages.map((row) => row.msgId);
    expect(new Set(ids).size).toBe(ids.length);
    // It took several pages, each asked for with the cursor of the one before it
    const cursors = gw.historyRequests.map((request) => request.cursor).filter(Boolean);
    expect(cursors.length).toBeGreaterThan(4);
    expect(new Set(cursors).size).toBe(cursors.length);
    // The first read was the short one; the full read of 500 was never asked for
    expect(gw.historyRequests.some((request) => request.limit === 500 && !request.cursor)).toBe(false);
    app.unmount();
  });

  it('keeps every page loaded while an agent answers, then finds the answer in the rows it scrolls back to', async () => {
    const gw = longRoom(2);
    const app = await mount(gw);
    await settle(gw);
    await scrollBack(app, gw, 3);
    const loaded = app.getChat().messages.slice();

    gw.startChannelRun();
    await settle(gw);
    gw.startChannelRun();
    await settle(gw);

    const during = app.getChat().messages;
    // The window follows the newest end: what came in is at the bottom, and the rows kept are the very rows that were there
    expect(during.at(-1)?.rawText).toContain('Reply');
    const kept = during.filter((row) => loaded.includes(row));
    expect(kept.length).toBeGreaterThan(loaded.length - 12);
    expect(kept).toEqual(loaded.slice(loaded.indexOf(kept[0])));
    expect(kept.every((row, i) => row === loaded[loaded.indexOf(kept[0]) + i])).toBe(true);
    expect(app.getChat().olderHistory.reloaded).toBe(false);
    expect(app.getChat().hasMore).toBe(true);

    await scrollBack(app, gw);
    expect(app.getChat().olderHistory.start).toBe(true);
    expect(shape(app.getChat().messages)).toEqual(wholeTranscript(gw));
    app.unmount();
  });

  it('keeps every page loaded through a dropped connection and the reads that follow it', async () => {
    const gw = longRoom(3);
    const app = await mount(gw);
    await settle(gw);
    await scrollBack(app, gw, 3);
    const loaded = app.getChat().messages.slice();

    gw.drop();
    await act(async () => app.rerender());
    await tick(2_000);
    gw.reconnect();
    await act(async () => app.rerender());
    await settle(gw);

    const after = app.getChat().messages;
    expect(after.length).toBeGreaterThanOrEqual(loaded.length);
    expect(after.slice(0, 20).every((row, i) => row === loaded[i])).toBe(true);
    expect(app.getChat().olderHistory.reloaded).toBe(false);

    await scrollBack(app, gw);
    expect(shape(app.getChat().messages)).toEqual(wholeTranscript(gw));
    app.unmount();
  });

  it('shows a failed page at the top, and loads it on Retry', async () => {
    const gw = longRoom(4);
    const app = await mount(gw);
    await settle(gw);
    await scrollBack(app, gw, 1);

    gw.failNextPages = 1;
    await scrollBack(app, gw, 1);
    expect(app.getChat().olderHistory).toMatchObject({ state: 'error', error: 'history page unavailable' });
    expect(app.getChat().hasMore).toBe(true);
    const rows = app.getChat().messages.length;

    await act(async () => { app.getChat().retryOlderHistory(); });
    await settle(gw);
    expect(app.getChat().olderHistory.state).toBe('idle');
    await scrollBack(app, gw);
    expect(app.getChat().messages.length).toBeGreaterThan(rows);
    expect(shape(app.getChat().messages)).toEqual(wholeTranscript(gw));
    app.unmount();
  });

  it('opens from the newest end again, and says so, when the conversation changed under the cursor', async () => {
    const gw = longRoom(5);
    const app = await mount(gw);
    await settle(gw);
    await scrollBack(app, gw, 2);
    const loaded = app.getChat().messages.length;

    gw.rotateSession();
    gw.transcript.splice(0, gw.transcript.length - 30);
    await scrollBack(app, gw, 1);
    await settle(gw);

    const chat = app.getChat();
    expect(chat.olderHistory.reloaded).toBe(true);
    expect(chat.messages.length).toBeLessThan(loaded);
    await scrollBack(app, gw);
    expect(shape(app.getChat().messages)).toEqual(wholeTranscript(gw));
    app.unmount();
  });
});
