import { describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { systemNotice } from '@/features/chat/types';
import type { ChatMsg } from '@/features/chat/types';
import type { ChatMessage } from '@/types';
import { FIRST_PAGE_LIMIT, HISTORY_LIMIT, useChatMessages } from './useChatMessages';

const T0 = Date.UTC(2026, 10, 28, 12, 0, 0);

/** `count` recorded messages of `room`, alternating prompt and reply, the last `offset` ones newest. */
function transcript(room: string, count: number, offset = 0): ChatMessage[] {
  return Array.from({ length: count }, (_, i) => {
    const n = offset + i;
    const id = `${room}-${n}`;
    return n % 2 === 0
      ? { role: 'user', content: `prompt ${id}`, timestamp: T0 + n * 1000, __openclaw: { id } }
      : { role: 'assistant', content: [{ type: 'text', text: `reply ${id}` }], timestamp: T0 + n * 1000, __openclaw: { id } };
  }) as ChatMessage[];
}

interface Read {
  sessionKey: string;
  limit: number;
  answer: (messages: ChatMessage[], hasMore?: boolean) => Promise<void>;
}

/** A gateway whose chat.history reads wait until the test answers them. */
function gateway() {
  const reads: Read[] = [];
  const rpc = vi.fn((method: string, params?: Record<string, unknown>) => {
    if (method !== 'chat.history') return Promise.resolve({});
    return new Promise((resolve) => {
      reads.push({
        sessionKey: String(params?.sessionKey),
        limit: Number(params?.limit),
        answer: async (messages, hasMore) => {
          await act(async () => { resolve({ messages, hasMore }); });
        },
      });
    });
  });
  return { rpc, reads };
}

function setup(room: string) {
  const { rpc, reads } = gateway();
  const currentSessionRef = { current: room };
  const hook = renderHook(() => useChatMessages({ rpc, currentSessionRef }));
  /** Switch to `next` the way ChatContext does: reset for the room, then load it. */
  const open = (next: string) => {
    act(() => {
      currentSessionRef.current = next;
      hook.result.current.resetMessageState(next);
    });
    let load!: Promise<void>;
    act(() => { load = hook.result.current.loadHistory(next); });
    return load;
  };
  const texts = () => hook.result.current.messages.map((m: ChatMsg) => m.rawText);
  return { hook, reads, open, texts };
}

describe('useChatMessages: opening rooms', () => {
  it('keeps visited rooms fast through a long list of hovers and caps reads in flight', async () => {
    const { hook, reads, open, texts } = setup('a');
    void open('a');
    await reads[0].answer(transcript('a', 2), false);
    void open('b');
    await reads[1].answer(transcript('b', 2), false);
    for (let i = 0; i < 15; i++) {
      act(() => hook.result.current.prefetchHistory('other' + i));
      await reads.at(-1)!.answer(transcript('other' + i, 2), false);
    }
    const before = reads.length;
    for (let i = 0; i < 10; i++) act(() => hook.result.current.prefetchHistory('waiting' + i));
    expect(reads.length - before).toBeLessThanOrEqual(2);
    void open('a');
    expect(texts()).toEqual(['prompt a-0', 'reply a-1']);
    expect(reads.at(-1)?.sessionKey).toBe('a');
  });

  it('opens a room shown before with the rows it had, before history answers, then brings it up to date', async () => {
    const { reads, open, texts } = setup('a');
    void open('a');
    await reads[0].answer(transcript('a', 4), false);
    expect(texts()).toEqual(['prompt a-0', 'reply a-1', 'prompt a-2', 'reply a-3']);

    void open('b');
    expect(texts()).toEqual([]);
    await reads[1].answer(transcript('b', 2), false);

    void open('a');
    // Shown at once from what was kept, and read again in full
    expect(texts()).toEqual(['prompt a-0', 'reply a-1', 'prompt a-2', 'reply a-3']);
    expect(reads[2]).toMatchObject({ sessionKey: 'a', limit: HISTORY_LIMIT });
    await reads[2].answer(transcript('a', 6), false);
    expect(texts()).toEqual(['prompt a-0', 'reply a-1', 'prompt a-2', 'reply a-3', 'prompt a-4', 'reply a-5']);
  });

  it('reads a short first page for a room with nothing on screen, shows it, then reads the full window', async () => {
    const { hook, reads, open } = setup('a');
    void open('a');
    expect(reads.map((r) => r.limit)).toEqual([FIRST_PAGE_LIMIT]);

    await reads[0].answer(transcript('a', FIRST_PAGE_LIMIT, 200), true);
    expect(hook.result.current.historyLoaded).toBe(true);
    expect(hook.result.current.messages.at(-1)?.rawText).toBe('reply a-299');
    expect(reads.map((r) => r.limit)).toEqual([FIRST_PAGE_LIMIT, HISTORY_LIMIT]);

    await reads[1].answer(transcript('a', 300), true);
    expect(hook.result.current.getAllMessages()).toHaveLength(300);
    // The newest rows stay where they were; the older ones are there to scroll back to
    expect(hook.result.current.messages.at(-1)?.rawText).toBe('reply a-299');
    expect(hook.result.current.hasMore).toBe(true);
  });

  it('reads the full window after a first page cut short, while the gateway says older messages exist', async () => {
    const { reads, open, texts } = setup('a');
    void open('a');
    await reads[0].answer(transcript('a', 12, 288), true);
    expect(texts()).toHaveLength(12);
    expect(reads.map((r) => r.limit)).toEqual([FIRST_PAGE_LIMIT, HISTORY_LIMIT]);
  });

  it('loads more from the rows shown after a room kept with a few rows gets its full read', async () => {
    const { hook, reads, open } = setup('a');
    void open('a');
    await reads[0].answer(transcript('a', 4), false);
    void open('b');
    await reads[1].answer(transcript('b', 2), false);

    void open('a');
    await reads[2].answer(transcript('a', 300), true);
    expect(hook.result.current.messages).toHaveLength(50);
    act(() => { hook.result.current.loadMore(); });
    expect(hook.result.current.messages).toHaveLength(80);
  });

  it('forgets every kept room, and reads still out, when told to (a new connection)', async () => {
    const { hook, reads, open, texts } = setup('a');
    void open('a');
    await reads[0].answer(transcript('a', 4), false);
    act(() => { hook.result.current.prefetchHistory('c'); });
    void open('b');
    await reads[2].answer(transcript('b', 2), false);

    act(() => { hook.result.current.forgetRooms(); });
    await reads[1].answer(transcript('c', 2), false);

    void open('a');
    expect(texts()).toEqual([]);
    void open('c');
    expect(texts()).toEqual([]);
    expect(reads.at(-1)).toMatchObject({ sessionKey: 'c', limit: FIRST_PAGE_LIMIT });
  });

  it('does not keep the rows on screen when a new connection starts and the room is left before it reloads', async () => {
    const { hook, reads, open, texts } = setup('a');
    void open('a');
    await reads[0].answer(transcript('a', 4), false);

    act(() => { hook.result.current.forgetRooms(); });
    void open('b');
    await reads[1].answer(transcript('b', 2), false);

    void open('a');
    expect(texts()).toEqual([]);
  });

  it('does not keep the answer of a hover read for a room opened since it started', async () => {
    const { hook, reads, open, texts } = setup('a');
    void open('a');
    await reads[0].answer(transcript('a', 2), false);

    act(() => { hook.result.current.prefetchHistory('b'); });
    // B opens, is reset and left while the hover read is still out
    void open('b');
    void open('c');
    await reads[1].answer(transcript('b', 4), false);

    void open('b');
    expect(texts()).toEqual([]);
  });

  it('reads nothing more when the first page holds the whole transcript', async () => {
    const { reads, open, texts } = setup('a');
    void open('a');
    await reads[0].answer(transcript('a', 3));
    expect(texts()).toHaveLength(3);
    expect(reads).toHaveLength(1);
  });

  it('opens a room with the first page a hover started, without reading it again', async () => {
    const { hook, reads, open, texts } = setup('a');
    void open('a');
    await reads[0].answer(transcript('a', 2), false);

    act(() => { hook.result.current.prefetchHistory('b'); });
    expect(reads[1]).toMatchObject({ sessionKey: 'b', limit: FIRST_PAGE_LIMIT });

    void open('b');
    expect(reads).toHaveLength(2);
    await reads[1].answer(transcript('b', 2), false);
    expect(texts()).toEqual(['prompt b-0', 'reply b-1']);
    expect(reads).toHaveLength(2);
  });

  it('opens a room a hover read at once, then reads it in full', async () => {
    const { hook, reads, open, texts } = setup('a');
    void open('a');
    await reads[0].answer(transcript('a', 2), false);

    act(() => { hook.result.current.prefetchHistory('b'); });
    await reads[1].answer(transcript('b', 2), true);

    void open('b');
    expect(texts()).toEqual(['prompt b-0', 'reply b-1']);
    expect(reads[2]).toMatchObject({ sessionKey: 'b', limit: HISTORY_LIMIT });
  });

  it('does not read the open room, or one being read, on hover', async () => {
    const { hook, reads, open } = setup('a');
    void open('a');
    act(() => {
      hook.result.current.prefetchHistory('a');
      hook.result.current.prefetchHistory('b');
      hook.result.current.prefetchHistory('b');
    });
    expect(reads.map((r) => r.sessionKey)).toEqual(['a', 'b']);
  });

  it('forgets a room left with nothing worth keeping, such as one just reset', async () => {
    const { hook, reads, open, texts } = setup('a');
    void open('a');
    await reads[0].answer(transcript('a', 4), false);
    act(() => {
      const notice = systemNotice('Session reset. Starting fresh.');
      hook.result.current.setAllMessages([notice]);
      hook.result.current.applyMessageWindow([notice], true);
    });

    void open('b');
    await reads[1].answer(transcript('b', 2), false);
    void open('a');
    expect(texts()).toEqual([]);
  });

  it('does not keep a prompt still sending with the rows of the room left', async () => {
    const { hook, reads, open, texts } = setup('a');
    void open('a');
    await reads[0].answer(transcript('a', 2), false);
    act(() => {
      const sending: ChatMsg = {
        role: 'user', html: 'next', rawText: 'next', timestamp: new Date(T0 + 60_000), tempId: 'k1', pending: true,
      };
      const all = [...hook.result.current.getAllMessages(), sending];
      hook.result.current.applyMessageWindow(all, false);
    });
    expect(texts()).toContain('next');

    void open('b');
    await reads[1].answer(transcript('b', 2), false);
    void open('a');
    expect(texts()).toEqual(['prompt a-0', 'reply a-1']);
  });
});
