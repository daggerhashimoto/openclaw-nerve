/** Tests for streamEventHandler: event classification, deltas, and activity log. */
import { describe, it, expect } from 'vitest';
import {
  isActiveAgentState,
  classifyCommittedRow,
  classifyStreamEvent,
  extractStreamDelta,
  joinStreamText,
  extractFinalMessages,
  extractFinalMessage,
  buildActivityLogEntry,
  describeToolResult,
  markToolCompleted,
  appendActivityEntry,
  deriveProcessingStage,
} from './streamEventHandler';
import type { GatewayEvent } from '@/types';

describe('isActiveAgentState', () => {
  it('returns true for active states', () => {
    for (const state of ['thinking', 'processing', 'tool_use', 'executing', 'tool', 'started', 'delta']) {
      expect(isActiveAgentState(state)).toBe(true);
    }
  });

  it('returns false for inactive states', () => {
    for (const state of ['idle', 'done', 'error', 'complete', '']) {
      expect(isActiveAgentState(state)).toBe(false);
    }
  });
});

describe('classifyStreamEvent', () => {
  it('returns null for non-chat/agent events', () => {
    const event: GatewayEvent = { type: 'event', event: 'presence' };
    expect(classifyStreamEvent(event)).toBeNull();
  });

  describe('agent events', () => {
    it('classifies lifecycle start', () => {
      const event: GatewayEvent = {
        type: 'event', event: 'agent',
        payload: { stream: 'lifecycle', data: { phase: 'start' } },
      };
      const result = classifyStreamEvent(event);
      expect(result?.type).toBe('lifecycle_start');
      expect(result?.source).toBe('agent');
    });

    it('classifies lifecycle end', () => {
      const event: GatewayEvent = {
        type: 'event', event: 'agent',
        payload: { stream: 'lifecycle', data: { phase: 'end' } },
      };
      expect(classifyStreamEvent(event)?.type).toBe('lifecycle_end');
    });

    it('classifies lifecycle error as end', () => {
      const event: GatewayEvent = {
        type: 'event', event: 'agent',
        payload: { stream: 'lifecycle', data: { phase: 'error' } },
      };
      expect(classifyStreamEvent(event)?.type).toBe('lifecycle_end');
    });

    it('classifies assistant stream', () => {
      const event: GatewayEvent = {
        type: 'event', event: 'agent',
        payload: { stream: 'assistant', data: {} },
      };
      expect(classifyStreamEvent(event)?.type).toBe('assistant_stream');
    });

    it('classifies tool start events', () => {
      const event: GatewayEvent = {
        type: 'event', event: 'agent',
        payload: {
          stream: 'tool',
          data: { phase: 'start', name: 'read', toolCallId: 'tc-1' },
        },
      };
      expect(classifyStreamEvent(event)?.type).toBe('agent_tool_start');
    });

    it('classifies tool result events', () => {
      const event: GatewayEvent = {
        type: 'event', event: 'agent',
        payload: {
          stream: 'tool',
          data: { phase: 'result', toolCallId: 'tc-1' },
        },
      };
      expect(classifyStreamEvent(event)?.type).toBe('agent_tool_result');
    });

    it('ignores tool events without required fields', () => {
      const event: GatewayEvent = {
        type: 'event', event: 'agent',
        payload: { stream: 'tool', data: { phase: 'start' } },
      };
      expect(classifyStreamEvent(event)?.type).toBe('ignore');
    });

    it('classifies a finished tool item as tool_item_end', () => {
      for (const phase of ['end', 'complete', 'completed']) {
        const event: GatewayEvent = {
          type: 'event', event: 'agent',
          payload: { stream: 'item', sessionKey: 'sk', data: { kind: 'tool', phase, name: 'message', toolCallId: 'tc-1' } },
        };
        expect(classifyStreamEvent(event)?.type).toBe('tool_item_end');
      }
    });

    it('ignores tool items that have not finished and non-tool items', () => {
      const started: GatewayEvent = {
        type: 'event', event: 'agent',
        payload: { stream: 'item', data: { kind: 'tool', phase: 'start', name: 'bash' } },
      };
      const analysis: GatewayEvent = {
        type: 'event', event: 'agent',
        payload: { stream: 'item', data: { kind: 'analysis', phase: 'end' } },
      };
      expect(classifyStreamEvent(started)?.type).toBe('ignore');
      expect(classifyStreamEvent(analysis)?.type).toBe('ignore');
    });

    it('classifies agent state changes', () => {
      const event: GatewayEvent = {
        type: 'event', event: 'agent',
        payload: { state: 'thinking', sessionKey: 'sk' },
      };
      const result = classifyStreamEvent(event);
      expect(result?.type).toBe('agent_state');
      expect(result?.sessionKey).toBe('sk');
    });

    it('extracts runId and seq from agent events', () => {
      const event: GatewayEvent = {
        type: 'event', event: 'agent', seq: 42,
        payload: { runId: 'r-1', seq: 5, stream: 'assistant' },
      };
      const result = classifyStreamEvent(event);
      expect(result?.runId).toBe('r-1');
      expect(result?.chatSeq).toBe(5);
      expect(result?.frameSeq).toBe(42);
    });
  });

  describe('chat events', () => {
    it('classifies chat started', () => {
      const event: GatewayEvent = {
        type: 'event', event: 'chat',
        payload: { state: 'started', sessionKey: 'sk1' },
      };
      const result = classifyStreamEvent(event);
      expect(result?.type).toBe('chat_started');
      expect(result?.sessionKey).toBe('sk1');
    });

    it('classifies chat delta', () => {
      const event: GatewayEvent = {
        type: 'event', event: 'chat',
        payload: { state: 'delta' },
      };
      expect(classifyStreamEvent(event)?.type).toBe('chat_delta');
    });

    it('classifies chat final', () => {
      const event: GatewayEvent = {
        type: 'event', event: 'chat',
        payload: { state: 'final' },
      };
      expect(classifyStreamEvent(event)?.type).toBe('chat_final');
    });

    it('classifies chat aborted', () => {
      const event: GatewayEvent = {
        type: 'event', event: 'chat',
        payload: { state: 'aborted' },
      };
      expect(classifyStreamEvent(event)?.type).toBe('chat_aborted');
    });

    it('classifies chat error', () => {
      const event: GatewayEvent = {
        type: 'event', event: 'chat',
        payload: { state: 'error', error: 'something broke' },
      };
      expect(classifyStreamEvent(event)?.type).toBe('chat_error');
    });

    it('classifies chat status as chat_status', () => {
      const event: GatewayEvent = {
        type: 'event', event: 'chat',
        payload: { state: 'status', sessionKey: 'sk1', runId: 'r-1', phase: 'preparing_context' },
      };
      const result = classifyStreamEvent(event);
      expect(result?.type).toBe('chat_status');
      expect(result?.runId).toBe('r-1');
    });

    it('ignores unknown chat states', () => {
      const event: GatewayEvent = {
        type: 'event', event: 'chat',
        payload: { state: 'unknown-state' },
      };
      expect(classifyStreamEvent(event)?.type).toBe('ignore');
    });
  });
});

describe('classifyCommittedRow', () => {
  it('reads the session and role of a session.message row', () => {
    const event: GatewayEvent = {
      type: 'event', event: 'session.message',
      payload: { sessionKey: 'agent:main:main', message: { role: 'user', content: 'Hi' }, messageSeq: 4 },
    };
    expect(classifyCommittedRow(event)).toEqual({ sessionKey: 'agent:main:main', role: 'user' });
  });

  it('treats a sessions.changed message phase as a committed row without one', () => {
    const event: GatewayEvent = { type: 'event', event: 'sessions.changed', payload: { sessionKey: 'agent:main:main', phase: 'message', ts: 1 } };
    expect(classifyCommittedRow(event)).toEqual({ sessionKey: 'agent:main:main' });
  });

  it('ignores other session changes and stream events', () => {
    const lifecycle: GatewayEvent = { type: 'event', event: 'sessions.changed', payload: { sessionKey: 'agent:main:main', phase: 'start' } };
    const patch: GatewayEvent = { type: 'event', event: 'sessions.changed', payload: { sessionKey: 'agent:main:main', reason: 'patch' } };
    const chat: GatewayEvent = { type: 'event', event: 'chat', payload: { sessionKey: 'agent:main:main', state: 'final' } };
    expect(classifyCommittedRow(lifecycle)).toBeNull();
    expect(classifyCommittedRow(patch)).toBeNull();
    expect(classifyCommittedRow(chat)).toBeNull();
  });
});

describe('extractStreamDelta', () => {
  it('returns null for non-delta events', () => {
    expect(extractStreamDelta({ state: 'final' })).toBeNull();
    expect(extractStreamDelta({ state: 'started' })).toBeNull();
  });

  it('returns null when message is a string', () => {
    expect(extractStreamDelta({ state: 'delta', message: 'raw text' })).toBeNull();
  });

  it('returns null when no message', () => {
    expect(extractStreamDelta({ state: 'delta' })).toBeNull();
  });

  it('extracts text from a delta with text content block', () => {
    const payload = {
      state: 'delta',
      message: {
        role: 'assistant' as const,
        content: [{ type: 'text' as const, text: 'Hello world' }],
      },
    };
    const result = extractStreamDelta(payload);
    expect(result).not.toBeNull();
    expect(result!.text).toContain('Hello world');
  });

  // Protocol v4 gateways send the append in `deltaText` and only include a
  // `message` snapshot on the first frame of a run or on a new baseline.
  describe('deltaText appends', () => {
    const snapshot = (text: string) => ({
      role: 'assistant' as const,
      content: [{ type: 'text' as const, text }],
    });

    it('appends deltaText to the previous text when no snapshot is present', () => {
      const result = extractStreamDelta({ state: 'delta', deltaText: ' world' }, 'Hello');
      expect(result?.text).toBe('Hello world');
      expect(result?.cleaned).toBe('Hello world');
    });

    it('starts from empty text when there is no previous text', () => {
      expect(extractStreamDelta({ state: 'delta', deltaText: 'Hi' })?.text).toBe('Hi');
    });

    it('treats a supplied snapshot as authoritative instead of appending deltaText', () => {
      const result = extractStreamDelta(
        { state: 'delta', deltaText: 'lo', message: snapshot('Hello') },
        'stale text',
      );
      expect(result?.text).toBe('Hello');
    });

    it('replaces the previous text when replace is set', () => {
      const result = extractStreamDelta({ state: 'delta', deltaText: 'Rewritten', replace: true }, 'Original');
      expect(result?.text).toBe('Rewritten');
    });

    it('clears the text on an empty replacement', () => {
      const result = extractStreamDelta({ state: 'delta', deltaText: '', replace: true }, 'Original');
      expect(result).not.toBeNull();
      expect(result?.text).toBe('');
    });

    it('strips a TTS marker that was split across two appends', () => {
      const first = extractStreamDelta({ state: 'delta', deltaText: 'Done. [tts:All fin' }, '');
      const second = extractStreamDelta({ state: 'delta', deltaText: 'ished]' }, first!.text);
      expect(second?.cleaned).toBe('Done.');
      expect(second?.ttsText).toBe('All finished');
    });

    it('accumulates a realistic frame sequence into the full text', () => {
      const frames = [
        { state: 'delta', deltaText: 'Fore', message: snapshot('Fore') },
        { state: 'delta', deltaText: 'sts absorb' },
        { state: 'delta', deltaText: ' carbon dioxide.' },
      ];
      let text = '';
      for (const frame of frames) text = extractStreamDelta(frame, text)?.text ?? text;
      expect(text).toBe('Forests absorb carbon dioxide.');
    });
  });
});

// A room opened mid-reply gets the live text from some point on; the run's
// snapshot, read after the first live append went out, holds the text before it.
describe('joinStreamText', () => {
  const first = ' and the disk';

  it('keeps the snapshot when it ends where the live text does', () => {
    expect(joinStreamText('Looking through the logs and the disk', first, first.length)).toBe('Looking through the logs and the disk');
  });

  it('cuts a snapshot that runs past the live text where the live text ends', () => {
    expect(joinStreamText('Looking through the logs and the disk is', first, first.length)).toBe('Looking through the logs and the disk');
    // The snapshot is ahead: its trailing " a" is not sent yet, while the live " a" is the one after "Read".
    expect(joinStreamText('Read a log', ' a', 2)).toBe('Read a');
  });

  it('goes on with live text that runs past the snapshot', () => {
    expect(joinStreamText('Looking through the logs and the disk is', `${first} is full`, first.length)).toBe('Looking through the logs and the disk is full');
  });

  it('does not mistake the same words earlier in the reply for where the live text starts', () => {
    expect(joinStreamText('We saw the disk. Then the', ' the disk', 4)).toBe('We saw the disk. Then the disk');
    expect(joinStreamText('Then the disk. Then the disk', ' the disk', 9)).toBe('Then the disk. Then the disk');
  });

  it('gives null when the snapshot does not hold the first live append', () => {
    expect(joinStreamText('Looking through the logs', first, first.length)).toBeNull();
    expect(joinStreamText('', first, first.length)).toBeNull();
  });
});

describe('extractFinalMessages', () => {
  it('returns messages array when present', () => {
    const msgs = [
      { role: 'assistant' as const, content: 'response 1' },
      { role: 'assistant' as const, content: 'response 2' },
    ];
    const result = extractFinalMessages({ state: 'final', messages: msgs });
    expect(result).toHaveLength(2);
  });

  it('wraps single message in array', () => {
    const msg = { role: 'assistant' as const, content: 'hello' };
    const result = extractFinalMessages({ state: 'final', message: msg });
    expect(result).toHaveLength(1);
  });

  it('creates synthetic message from string content', () => {
    const payload = { state: 'final', message: 'plain text' } as Record<string, unknown>;
    const result = extractFinalMessages(payload);
    expect(result).toHaveLength(1);
    expect(result[0].role).toBe('assistant');
  });

  it('creates synthetic message from content blocks', () => {
    const blocks = [{ type: 'text' as const, text: 'content block' }];
    const result = extractFinalMessages({ state: 'final', content: blocks });
    expect(result).toHaveLength(1);
  });

  it('returns empty array when no content', () => {
    expect(extractFinalMessages({ state: 'final' })).toHaveLength(0);
  });
});

describe('extractFinalMessage', () => {
  it('returns null when no messages', () => {
    expect(extractFinalMessage({ state: 'final' })).toBeNull();
  });

  it('extracts the last assistant message', () => {
    const msgs = [
      { role: 'user' as const, content: 'question' },
      { role: 'assistant' as const, content: 'answer 1' },
      { role: 'assistant' as const, content: 'answer 2' },
    ];
    const result = extractFinalMessage({ state: 'final', messages: msgs });
    expect(result).not.toBeNull();
    expect(result!.text).toContain('answer 2');
  });
});

describe('buildActivityLogEntry', () => {
  it('builds an entry from a tool start event', () => {
    const entry = buildActivityLogEntry({
      stream: 'tool',
      data: { phase: 'start', name: 'read', toolCallId: 'tc-1', args: { path: 'file.ts' } },
    });
    expect(entry).not.toBeNull();
    expect(entry!.id).toBe('tc-1');
    expect(entry!.toolName).toBe('read');
    expect(entry!.phase).toBe('running');
    expect(entry!.startedAt).toBeGreaterThan(0);
  });

  it('returns null when phase is not start', () => {
    expect(buildActivityLogEntry({
      stream: 'tool',
      data: { phase: 'result', toolCallId: 'tc-1' },
    })).toBeNull();
  });

  it('returns null when name is missing', () => {
    expect(buildActivityLogEntry({
      stream: 'tool',
      data: { phase: 'start', toolCallId: 'tc-1' },
    })).toBeNull();
  });

  it('returns null when toolCallId is missing', () => {
    expect(buildActivityLogEntry({
      stream: 'tool',
      data: { phase: 'start', name: 'read' },
    })).toBeNull();
  });

  it('returns null when data is missing', () => {
    expect(buildActivityLogEntry({})).toBeNull();
  });
});

describe('markToolCompleted', () => {
  it('marks the matching tool as completed', () => {
    const log = [
      { id: 'tc-1', toolName: 'read', description: 'Reading', explanation: 'Reading', startedAt: 1, phase: 'running' as const },
      { id: 'tc-2', toolName: 'write', description: 'Writing', explanation: 'Writing', startedAt: 2, phase: 'running' as const },
    ];
    const updated = markToolCompleted(log, 'tc-1');
    expect(updated[0].phase).toBe('completed');
    expect(updated[0].completedAt).toBeGreaterThan(0);
    expect(updated[1].phase).toBe('running');
  });

  it('returns unchanged log when id not found', () => {
    const log = [
      { id: 'tc-1', toolName: 'read', description: 'Reading', explanation: 'Reading', startedAt: 1, phase: 'running' as const },
    ];
    const updated = markToolCompleted(log, 'tc-999');
    expect(updated[0].phase).toBe('running');
  });

  it('takes better words when the result supplies them', () => {
    const log = [
      { id: 'tc-1', toolName: 'web_search', description: 'searching the web', explanation: 'searching the web', startedAt: 1, phase: 'running' as const },
    ];
    const updated = markToolCompleted(log, 'tc-1', {
      description: 'searching: OpenClaw gateway release notes',
      explanation: 'Searching the web for “OpenClaw gateway release notes”',
    });
    expect(updated[0]).toMatchObject({ phase: 'completed', description: 'searching: OpenClaw gateway release notes' });
    expect(markToolCompleted(log, 'tc-1', null)[0].description).toBe('searching the web');
  });
});

describe('describeToolResult', () => {
  it('keeps a find-in-page result that carries only its pattern', () => {
    expect(describeToolResult({
      name: 'web_search',
      phase: 'result',
      result: { status: 'completed', action: 'findInPage', pattern: 'Local embeddings' },
    } as never)?.description).toBe('finding in page: Local embeddings');
  });

  // Result frames as a 2026.9 gateway sends them with the Codex harness.
  it('names the query of a web search, which only the result carries', () => {
    expect(describeToolResult({
      phase: 'result', name: 'web_search', toolCallId: 'exec-1',
      result: { status: 'completed', query: 'OpenClaw gateway release notes' },
    })?.description).toBe('searching: OpenClaw gateway release notes');
  });

  it('names the text a find-in-page looks for', () => {
    expect(describeToolResult({
      phase: 'result', name: 'web_search', toolCallId: 'exec-4',
      result: { status: 'completed', query: "'Local embeddings' in https://docs.openclaw.ai/x", action: 'findInPage', url: 'https://docs.openclaw.ai/x', pattern: 'Local embeddings' },
    })?.description).toBe('finding in page: Local embeddings');
  });

  it('leaves other results alone', () => {
    expect(describeToolResult({
      phase: 'result', name: 'bash', toolCallId: 'exec-2',
      result: { status: 'completed', exitCode: 0, durationMs: 0 },
    })).toBeNull();
    expect(describeToolResult({ phase: 'result', name: 'web_search', toolCallId: 'exec-3', result: { status: 'failed' } })).toBeNull();
  });
});

describe('appendActivityEntry', () => {
  it('appends entry to log', () => {
    const log = [{ id: '1', toolName: 'a', description: 'a', explanation: 'a', startedAt: 1, phase: 'running' as const }];
    const entry = { id: '2', toolName: 'b', description: 'b', explanation: 'b', startedAt: 2, phase: 'running' as const };
    const result = appendActivityEntry(log, entry);
    expect(result).toHaveLength(2);
    expect(result[1].id).toBe('2');
  });

  const call = (id: number, phase: 'running' | 'completed') => ({
    id: String(id), toolName: 'x', description: 'x', explanation: 'x', startedAt: id, phase,
  });
  const ids = (log: Array<{ id: string }>) => log.map((entry) => entry.id);

  it('caps at maxEntries, dropping the oldest finished call', () => {
    const log = Array.from({ length: 6 }, (_, i) => call(i, 'completed'));
    expect(ids(appendActivityEntry(log, call(7, 'running'), 6))).toEqual(['1', '2', '3', '4', '5', '7']);
  });

  it('keeps every call still out, however many calls came after it', () => {
    const log = [call(0, 'running'), ...Array.from({ length: 5 }, (_, i) => call(i + 1, 'completed'))];
    expect(ids(appendActivityEntry(log, call(7, 'running'), 6))).toEqual(['0', '2', '3', '4', '5', '7']);
    const eight = Array.from({ length: 8 }, (_, i) => call(i, 'running'));
    expect(appendActivityEntry(eight, call(9, 'running'), 6)).toHaveLength(9);
  });

  it('stops somewhere when no result ever arrives', () => {
    const lost = Array.from({ length: 60 }, (_, i) => call(i, 'running'));
    const kept = appendActivityEntry(lost, call(99, 'running'), 6);
    expect(kept).toHaveLength(24);
    expect(kept.at(-1)?.id).toBe('99');
  });

  it('drops a call in doubt like a finished one', () => {
    const log = [{ ...call(0, 'running'), unconfirmed: true as const }, call(1, 'running'), ...[2, 3, 4, 5].map((i) => call(i, 'completed'))];
    expect(ids(appendActivityEntry(log, call(7, 'running'), 6))).toEqual(['1', '2', '3', '4', '5', '7']);
  });

  it('gives a finished id that is used again a new clock', () => {
    const again = { ...call(1, 'running'), startedAt: 50 };
    expect(appendActivityEntry([call(1, 'completed')], again)).toEqual([again]);
  });

  it('replaces a call reported started again and keeps its clock', () => {
    const again = { ...call(1, 'running'), explanation: 'Read CI result', startedAt: 50 };
    expect(appendActivityEntry([call(1, 'running'), call(2, 'running')], again)).toEqual([
      call(2, 'running'), { ...again, startedAt: 1 },
    ]);
  });
});

describe('deriveProcessingStage', () => {
  it('returns thinking for thinking state', () => {
    expect(deriveProcessingStage('thinking')).toBe('thinking');
  });

  it('returns thinking for processing state', () => {
    expect(deriveProcessingStage('processing')).toBe('thinking');
  });

  it('returns tool_use for tool states', () => {
    expect(deriveProcessingStage('tool_use')).toBe('tool_use');
    expect(deriveProcessingStage('executing')).toBe('tool_use');
    expect(deriveProcessingStage('tool')).toBe('tool_use');
  });

  it('returns null for unknown states', () => {
    expect(deriveProcessingStage('idle')).toBeNull();
    expect(deriveProcessingStage('done')).toBeNull();
  });
});
