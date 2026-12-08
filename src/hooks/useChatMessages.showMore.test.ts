/**
 * "Show more" on a message chat.history cut short: the room's held transcript takes the message
 * whole, as the same row, and later reads of the room keep it whole.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { ChatMessage } from '@/types';
import { clearRecoveredRows } from '@/features/chat/operations/oversizedRows';
import { useChatMessages } from './useChatMessages';

const ROOM = 'agent:main:main';
const LONG = Array.from({ length: 1000 }, (_, i) => `Paragraph ${i}.`).join('\n\n');

const prompt = { role: 'user', content: 'write it all', timestamp: 1, __openclaw: { id: 'u-1' } };
const cutReply = {
  role: 'assistant',
  content: [{ type: 'text', text: `${LONG.slice(0, 8000)}\n...(truncated)...` }],
  timestamp: 2,
  __openclaw: { id: 'a-1', truncated: true, reason: 'display-cap' },
};

function gateway(whole: () => unknown = () => ({ ok: true, message: { role: 'assistant', content: [{ type: 'text', text: LONG }], timestamp: 2, __openclaw: { id: 'a-1' } } })) {
  return vi.fn(async (method: string) => {
    if (method === 'chat.history') return { messages: structuredClone([prompt, cutReply]) as ChatMessage[], hasMore: false, sessionId: 'sid' };
    if (method === 'chat.message.get') return whole();
    throw new Error(`unexpected ${method}`);
  });
}

async function openRoom(rpc: ReturnType<typeof gateway>) {
  const hook = renderHook(() => useChatMessages({ rpc, currentSessionRef: { current: ROOM } }));
  await act(async () => { await hook.result.current.loadHistory(ROOM); });
  return hook;
}

describe('useChatMessages: Show more', () => {
  beforeEach(() => clearRecoveredRows());

  it('puts the message whole in the cut row\'s place, and later reads of the room keep it whole', async () => {
    const rpc = gateway();
    const hook = await openRoom(rpc);
    const cut = hook.result.current.messages.find((row) => row.cutShort)!;
    expect(cut.rawText.length).toBeLessThanOrEqual(8000);
    expect(cut.rawText).not.toContain('(truncated)');

    await act(async () => { await hook.result.current.showFullMessage(cut); });
    const reply = hook.result.current.messages.find((row) => row.msgId === cut.msgId)!;
    expect(reply.rawText).toBe(LONG);
    expect(reply.cutShort).toBeUndefined();
    expect(rpc).toHaveBeenCalledWith('chat.message.get', { sessionKey: ROOM, messageId: 'a-1', sessionId: 'sid' });

    // The next read hands back the cut copy; the row stays whole
    await act(async () => { await hook.result.current.loadHistory(ROOM); });
    expect(hook.result.current.messages.find((row) => row.msgId === cut.msgId)!.rawText).toBe(LONG);
    expect(rpc.mock.calls.filter(([method]) => method === 'chat.message.get')).toHaveLength(1);
  });

  it('throws when the gateway cannot give the message whole, and leaves the row cut', async () => {
    const hook = await openRoom(gateway(() => ({ ok: false, unavailableReason: 'not_visible' })));
    const cut = hook.result.current.messages.find((row) => row.cutShort)!;

    await act(async () => {
      await expect(hook.result.current.showFullMessage(cut)).rejects.toThrow('not visible');
    });
    expect(hook.result.current.messages.find((row) => row.msgId === cut.msgId)!.cutShort).toBe(true);
  });

  it('refuses a row that is not from the room\'s transcript', async () => {
    const hook = await openRoom(gateway());
    await expect(hook.result.current.showFullMessage({ role: 'assistant', html: '', rawText: 'x', timestamp: new Date(), msgId: 'local-1' }))
      .rejects.toThrow('no longer loaded');
  });

  it('evicts cached full messages for the session on discardHistory and all sessions on forgetRooms', async () => {
    const rpc = gateway();
    const hook = await openRoom(rpc);
    const cut = hook.result.current.messages.find((row) => row.cutShort)!;

    await act(async () => { await hook.result.current.showFullMessage(cut); });
    expect(hook.result.current.messages.find((row) => row.msgId === cut.msgId)!.cutShort).toBeUndefined();

    // discardHistory evicts the room's cached expanded rows so a fresh history load shows cutShort again
    act(() => { hook.result.current.discardHistory(); });
    await act(async () => { await hook.result.current.loadHistory(ROOM); });
    expect(hook.result.current.messages.find((row) => row.msgId === cut.msgId)!.cutShort).toBe(true);

    // Expand again, then forgetRooms clears the cache across reconnects
    const cutAgain = hook.result.current.messages.find((row) => row.cutShort)!;
    await act(async () => { await hook.result.current.showFullMessage(cutAgain); });
    act(() => { hook.result.current.forgetRooms(); });
    await act(async () => { await hook.result.current.loadHistory(ROOM); });
    expect(hook.result.current.messages.find((row) => row.msgId === cut.msgId)!.cutShort).toBe(true);
  });

  it('does not cache rows from an in-flight prefetch that resolves after discardHistory(room)', async () => {
    const OTHER = 'agent:linus:main';
    let resolvePrefetch!: (value: unknown) => void;
    const rpc = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'chat.history' && params?.sessionKey === OTHER) {
        return new Promise((resolve) => { resolvePrefetch = resolve; });
      }
      if (method === 'chat.history') {
        return { messages: structuredClone([prompt]) as ChatMessage[], hasMore: false, sessionId: 'sid' };
      }
      return {};
    });

    const currentSessionRef = { current: ROOM };
    const hook = renderHook(() => useChatMessages({ rpc, currentSessionRef }));
    await act(async () => { await hook.result.current.loadHistory(ROOM); });

    // Start prefetching OTHER, then discard OTHER before its read resolves
    act(() => { hook.result.current.prefetchHistory(OTHER); });
    act(() => { hook.result.current.discardHistory(OTHER); });

    // Pre-reset prefetch resolves late: it must NOT populate roomCacheRef for OTHER
    await act(async () => {
      resolvePrefetch({
        messages: [{ role: 'user', content: 'stale pre-reset row', timestamp: 1, __openclaw: { id: 'old-1' } }],
        hasMore: false,
        sessionId: 'old-sid',
      });
      await Promise.resolve();
    });

    // Opening OTHER must start empty rather than showing the discarded prefetch
    currentSessionRef.current = OTHER;
    act(() => { hook.result.current.resetMessageState(OTHER); });
    expect(hook.result.current.messages).toEqual([]);
  });
});
