import { describe, it, expect } from 'vitest';
import type { ChatMessage } from '@/types';
import { processChatMessages } from '@/features/chat/operations/loadHistory';
import { longTranscript, mixedTranscript } from './historyTranscripts';

const callIds = (entries: ChatMessage[]) => entries.flatMap((entry) => (Array.isArray(entry.content) ? entry.content : [])
  .filter((block) => ['toolcall', 'toolCall', 'tool_use'].includes(String(block.type)))
  .map((block) => String(block.id)));

describe('longTranscript', () => {
  it('gives each copy tool calls of its own, so the results of one copy answer its own calls', () => {
    const one = mixedTranscript();
    const copies = longTranscript(3);
    const ids = callIds(copies);
    expect(ids).toHaveLength(callIds(one).length * 3);
    expect(new Set(ids).size).toBe(ids.length);

    const answered = (rows: ReturnType<typeof processChatMessages>) => rows.reduce((sum, row) => (
      sum + (row.toolGroup ? row.toolGroup.filter((entry) => entry.result !== undefined).length : row.toolResult !== undefined ? 1 : 0)
    ), 0);
    expect(answered(processChatMessages(copies))).toBe(answered(processChatMessages(one)) * 3);
  });
});
