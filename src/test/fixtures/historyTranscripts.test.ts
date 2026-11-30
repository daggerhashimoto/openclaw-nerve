import { describe, it, expect } from 'vitest';
import type { ChatMessage } from '@/types';
import { processChatMessages } from '@/features/chat/operations/loadHistory';
import { longTranscript, mixedTranscript } from './historyTranscripts';

const callIds = (entries: ChatMessage[]) => entries.flatMap((entry) => (Array.isArray(entry.content) ? entry.content : [])
  .filter((block) => ['toolcall', 'toolCall', 'tool_use'].includes(String(block.type)))
  .map((block) => String(block.id)));

/** Every tool call row of a rendered transcript with the result it got: the call's own id (the fixture puts it in the call's arguments) and the result text. */
function callsWithResults(rows: ReturnType<typeof processChatMessages>) {
  const entries = rows.flatMap((row) => row.toolGroup ?? (row.role === 'tool' ? [{ rawText: row.rawText, result: row.toolResult }] : []));
  return entries.map((entry) => ({ callId: /"callId": "([^"]+)"/.exec(entry.rawText)?.[1], result: entry.result }));
}

describe('longTranscript', () => {
  it('gives each copy tool calls of its own, so the results of one copy answer its own calls', () => {
    const one = mixedTranscript();
    const copies = longTranscript(3);
    const ids = callIds(copies);
    expect(ids).toHaveLength(callIds(one).length * 3);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('gives each call the result of its own copy: the result text names the call it answers', () => {
    const calls = callsWithResults(processChatMessages(longTranscript(3)));
    // Every call that has a result got the one that names it, and no result went to a call of another copy
    const answered = calls.filter((call) => call.result?.includes('['));
    expect(answered.length).toBeGreaterThanOrEqual(callsWithResults(processChatMessages(mixedTranscript())).length);
    for (const call of answered) {
      expect(call.callId, call.result).toBeDefined();
      expect(call.result, call.callId).toContain(`[${call.callId}]`);
    }
    // Each copy's calls are all there
    const perCopy = new Map<string, number>();
    for (const call of answered) {
      const copy = /^(c\d)-/.exec(call.callId!)?.[1] ?? 'none';
      perCopy.set(copy, (perCopy.get(copy) ?? 0) + 1);
    }
    expect([...perCopy.keys()].sort()).toEqual(['c0', 'c1', 'c2']);
    expect(new Set(perCopy.values()).size).toBe(1);
  });

  it('gives each copy runs and send keys of its own, so replies and prompts of different copies are told apart', () => {
    const copies = longTranscript(3);
    const runs = new Set(copies.map((entry) => entry.__openclaw?.runId).filter(Boolean));
    const keys = copies.map((entry) => entry.idempotencyKey ?? entry.__openclaw?.idempotencyKey).filter(Boolean) as string[];
    // 3 copies: every run and every key comes three times over, once for each copy, and none is shared
    const single = longTranscript(1);
    const runsOfOne = new Set(single.map((entry) => entry.__openclaw?.runId).filter(Boolean));
    expect(runs.size).toBe(runsOfOne.size * 3);
    const keysOfOne = single.map((entry) => entry.idempotencyKey ?? entry.__openclaw?.idempotencyKey).filter(Boolean);
    expect(new Set(keys).size).toBe(new Set(keysOfOne).size * 3);
    // The key of a final stays the run's: cli-assistant:<runId>
    for (const entry of copies) {
      const key = entry.idempotencyKey as string | undefined;
      if (key?.startsWith('cli-assistant:')) expect(key).toBe(`cli-assistant:${entry.__openclaw?.runId}`);
    }
  });
});
