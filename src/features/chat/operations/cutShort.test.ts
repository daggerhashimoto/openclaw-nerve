/**
 * Messages chat.history cut short: their rows say so ("Show more"), and a message read whole takes
 * the cut copy's place in the transcript held, as the same row.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type { ChatMessage } from '@/types';
import { processChatMessages } from './loadHistory';
import { clearRecoveredRows, readWholeMessage, withWholeRows } from './oversizedRows';
import { absorbTail, historyRows, startHistory, withEntry } from './historyPaging';
import type { ChatHistoryRead } from './historyPaging';

const LONG = Array.from({ length: 1200 }, (_, i) => `Line ${i} of the reply.`).join('\n');
const cutText = (text: string) => `${text.slice(0, 8000)}\n...(truncated)...`;
const OPTIONS = { sessionKey: 'agent:main:main' };

const prompt: ChatMessage = { role: 'user', content: 'write it all', timestamp: 1, __openclaw: { id: 'u-1' } } as ChatMessage;
const cutReply: ChatMessage = {
  role: 'assistant',
  content: [{ type: 'text', text: cutText(LONG) }],
  timestamp: 2,
  __openclaw: { id: 'a-1', truncated: true, reason: 'display-cap' },
} as ChatMessage;
const wholeReply: ChatMessage = { role: 'assistant', content: [{ type: 'text', text: LONG }], timestamp: 2, __openclaw: { id: 'a-1' } } as ChatMessage;

function read(raw: ChatMessage[]): ChatHistoryRead {
  return { raw, complete: true, olderCursor: null, sessionId: 'sid', windowReset: false, run: { active: null, run: null }, heartbeatAt: null };
}

describe('rows of a cut message', () => {
  it('show the start without the gateway marker, and say they are cut short', () => {
    const [, reply] = processChatMessages([prompt, cutReply], OPTIONS);

    expect(reply.cutShort).toBe(true);
    expect(reply.rawText).not.toContain('(truncated)');
    expect(reply.html).not.toContain('(truncated)');
    expect(LONG.startsWith(reply.rawText)).toBe(true);
  });

  it('mark a cut prompt, and a cut reply that also called a tool, on its words alone', () => {
    const cutPrompt = { role: 'user', content: cutText(LONG), timestamp: 1, __openclaw: { id: 'u-2', truncated: true, reason: 'display-cap' } } as ChatMessage;
    const withTool = {
      role: 'assistant',
      content: [{ type: 'text', text: cutText(LONG) }, { type: 'toolCall', id: 'c1', name: 'exec', arguments: { command: 'ls' } }],
      timestamp: 2,
      __openclaw: { id: 'a-2', truncated: true, reason: 'display-cap' },
    } as ChatMessage;
    const rows = processChatMessages([cutPrompt, withTool], OPTIONS);

    expect(rows.filter((row) => row.cutShort).map((row) => row.role)).toEqual(['user', 'assistant']);
    expect(rows.every((row) => !row.rawText.endsWith('...(truncated)...'))).toBe(true);
  });

  it('are marked when a cut text block is followed by another, which joins it in one row', () => {
    // chat.history cuts each text block on its own, so the marker can sit mid-row
    const twoBlocks = (role: 'assistant' | 'user', id: string) => ({
      role,
      content: [{ type: 'text', text: cutText(LONG) }, { type: 'text', text: 'The closing words.' }],
      timestamp: 2,
      __openclaw: { id, truncated: true, reason: 'display-cap' },
    }) as ChatMessage;
    const rows = processChatMessages([twoBlocks('user', 'u-3'), twoBlocks('assistant', 'a-4')], OPTIONS);

    expect(rows.map((row) => [row.role, row.cutShort])).toEqual([['user', true], ['assistant', true]]);
    for (const row of rows) {
      expect(row.rawText).not.toContain('(truncated)');
      expect(row.html).not.toContain('(truncated)');
      expect(row.rawText.endsWith('The closing words.')).toBe(true);
      expect(LONG.startsWith(row.rawText.slice(0, -'\nThe closing words.'.length))).toBe(true);
    }
  });

  it('are left as they are when only tool output was cut, or nothing was', () => {
    const toolCut = {
      role: 'assistant',
      content: [{ type: 'text', text: 'Running it.' }, { type: 'toolCall', id: 'c1', name: 'exec', arguments: { command: 'ls' } }],
      timestamp: 2,
      __openclaw: { id: 'a-3', truncated: true, reason: 'display-cap', truncatedField: 'activity' },
    } as ChatMessage;
    const rows = processChatMessages([prompt, toolCut, wholeReply], OPTIONS);
    expect(rows.some((row) => row.cutShort)).toBe(false);
  });
});

describe('a cut message read whole', () => {
  beforeEach(() => clearRecoveredRows());

  it('takes the cut copy\'s place as the same row, and leaves the other turns\' rows the same objects', () => {
    const earlier = [
      { role: 'user', content: 'hello', timestamp: 0, __openclaw: { id: 'u-0' } },
      { role: 'assistant', content: [{ type: 'text', text: 'hi' }], timestamp: 0, __openclaw: { id: 'a-0' } },
    ] as ChatMessage[];
    const held = startHistory(read([...earlier, prompt, cutReply]), OPTIONS);
    const before = historyRows(held);
    const next = withEntry(held, { ...wholeReply, __openclaw: { id: 'a-1' } }, OPTIONS);
    const after = historyRows(next);

    expect(held.rows).toHaveLength(2);
    expect(after).toHaveLength(before.length);
    expect(after[3].msgId).toBe(before[3].msgId);
    expect(after[3].rawText).toBe(LONG);
    expect(after[3].cutShort).toBeUndefined();
    expect(next.rows[0]).toBe(held.rows[0]);
    expect(withEntry(held, { ...wholeReply, __openclaw: { id: 'gone' } }, OPTIONS)).toBe(held);
  });

  it('stays whole when the next history read hands back the cut copy', async () => {
    const rpc = async (method: string) => {
      if (method === 'chat.message.get') return { ok: true, message: wholeReply };
      throw new Error(method);
    };
    const held = startHistory(read([prompt, cutReply]), OPTIONS);
    const expanded = withEntry(held, await readWholeMessage(rpc, OPTIONS.sessionKey, 'sid', cutReply), OPTIONS);

    const again = await withWholeRows(rpc, OPTIONS.sessionKey, 'sid', [prompt, cutReply]);
    const { history } = absorbTail(expanded, read(again), OPTIONS);
    const reply = historyRows(history)[1];
    expect(reply.rawText).toBe(LONG);
    expect(reply.cutShort).toBeUndefined();
  });

  it('leaves an unanswered toolResult row untouched even when its entry carries the cut marker', () => {
    const cutToolResult = {
      role: 'assistant',
      content: [
        { type: 'tool_result', tool_use_id: 'call-orphan', name: 'exec', content: `${'x'.repeat(200)}\n...(truncated)...` },
      ],
      timestamp: 0,
      __openclaw: { id: 'tr-1', truncated: true, truncationReason: 'display-cap' },
    } as ChatMessage;
    const rows = historyRows(startHistory(read([prompt, cutToolResult]), OPTIONS));
    const toolRow = rows.find((r) => r.role === 'toolResult' || r.role === 'tool');
    expect(toolRow).toBeDefined();
    expect(toolRow!.cutShort).toBeUndefined();
    expect(toolRow!.rawText).toContain('...(truncated)...');
  });
});
