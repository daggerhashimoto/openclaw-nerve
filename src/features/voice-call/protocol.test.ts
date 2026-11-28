/** Tests for the OpenAI Realtime event parser. */
import { describe, it, expect } from 'vitest';
import { extractToolCalls, parseRealtimeMessage } from './protocol';

function parse(value: unknown) {
  return parseRealtimeMessage(JSON.stringify(value));
}

describe('parseRealtimeMessage', () => {
  it('parses final user transcription with its item id', () => {
    const events = parse({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'item_user_1',
      transcript: 'Is the deploy green?',
    });

    expect(events).toEqual([{
      kind: 'transcript',
      role: 'user',
      id: 'item_user_1',
      text: 'Is the deploy green?',
      final: true,
    }]);
  });

  it('parses the newer input transcription delta events', () => {
    const events = parse({
      type: 'conversation.item.input_audio_transcription.delta',
      item_id: 'item_user_2',
      delta: 'Is the',
    });

    expect(events[0]).toMatchObject({ kind: 'transcript', role: 'user', text: 'Is the', final: false });
  });

  it('parses assistant audio transcript deltas and completion', () => {
    const delta = parse({
      type: 'response.audio_transcript.delta',
      item_id: 'item_assistant_1',
      delta: 'The deploy is',
    });
    const done = parse({
      type: 'response.audio_transcript.done',
      item_id: 'item_assistant_1',
      transcript: 'The deploy is green.',
    });

    expect(delta[0]).toMatchObject({ kind: 'transcript', role: 'assistant', final: false });
    expect(done[0]).toMatchObject({ kind: 'transcript', role: 'assistant', final: true, text: 'The deploy is green.' });
  });

  it('extracts completed function calls from a finished response', () => {
    const events = parse({
      type: 'response.done',
      response: {
        status: 'completed',
        output: [{
          type: 'function_call',
          id: 'item_call',
          call_id: 'call_123',
          name: 'openclaw_agent_consult',
          arguments: '{"question":"Is the deploy green?"}',
          status: 'completed',
        }],
      },
    });

    expect(events).toEqual([
      {
        kind: 'tool-calls',
        calls: [{
          itemId: 'item_call',
          callId: 'call_123',
          name: 'openclaw_agent_consult',
          args: '{"question":"Is the deploy green?"}',
        }],
      },
      { kind: 'response-done', status: 'completed' },
    ]);
  });

  it('does not dispatch function calls from failed responses', () => {
    const events = parse({
      type: 'response.done',
      response: {
        status: 'failed',
        status_details: { error: { message: 'Provider exploded' } },
        output: [{
          type: 'function_call',
          call_id: 'call_123',
          name: 'openclaw_agent_consult',
          arguments: '{}',
          status: 'completed',
        }],
      },
    });

    expect(events).toEqual([{
      kind: 'response-done',
      status: 'failed',
      message: 'Provider exploded',
    }]);
  });

  it('reports provider errors without making them fatal', () => {
    const events = parse({ type: 'error', error: { message: 'Audio decode failed' } });
    expect(events).toEqual([{ kind: 'error', message: 'Audio decode failed', fatal: false }]);
  });

  it('ignores malformed and unknown payloads', () => {
    expect(parseRealtimeMessage('not json')).toEqual([{ kind: 'ignored' }]);
    expect(parse({ type: 'rate_limits.updated' })).toEqual([{ kind: 'ignored' }]);
  });
});

describe('extractToolCalls', () => {
  it('skips incomplete calls and accepts object arguments', () => {
    const calls = extractToolCalls({
      response: {
        status: 'completed',
        output: [
          { type: 'function_call', call_id: 'a', name: 'openclaw_agent_control', arguments: '{}', status: 'in_progress' },
          { type: 'function_call', call_id: 'b', name: 'openclaw_agent_control', arguments: { text: 'status', mode: 'status' } },
          { type: 'message', role: 'assistant' },
        ],
      },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ callId: 'b', name: 'openclaw_agent_control' });
    expect(JSON.parse(calls[0].args)).toEqual({ text: 'status', mode: 'status' });
  });
});
