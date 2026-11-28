/** Tests for the voice call state machine. */
import { describe, it, expect } from 'vitest';
import {
  initialVoiceCallState,
  mergeTranscriptLine,
  toVoiceCallError,
  voiceCallReducer,
  type VoiceCallState,
} from './callMachine';

function reduce(state: VoiceCallState, ...actions: Parameters<typeof voiceCallReducer>[1][]): VoiceCallState {
  return actions.reduce(voiceCallReducer, state);
}

const connectedState = () => reduce(
  initialVoiceCallState,
  { type: 'BEGIN' },
  { type: 'MIC_GRANTED' },
  { type: 'SESSION_CREATED' },
  { type: 'CONNECTED', at: 1_000 },
);

describe('voiceCallReducer', () => {
  it('walks idle → requesting mic → creating → connecting → connected', () => {
    const afterBegin = voiceCallReducer(initialVoiceCallState, { type: 'BEGIN' });
    expect(afterBegin.phase).toBe('requesting-mic');

    const afterMic = voiceCallReducer(afterBegin, { type: 'MIC_GRANTED' });
    expect(afterMic.phase).toBe('creating');

    const afterCreate = voiceCallReducer(afterMic, { type: 'SESSION_CREATED' });
    expect(afterCreate.phase).toBe('connecting');

    const connected = voiceCallReducer(afterCreate, { type: 'CONNECTED', at: 1_000 });
    expect(connected.phase).toBe('connected');
    expect(connected.startedAt).toBe(1_000);
  });

  it('ignores out-of-order success transitions', () => {
    const state = voiceCallReducer(initialVoiceCallState, { type: 'CONNECTED' });
    expect(state.phase).toBe('idle');
  });

  it('ends through ending and records the call duration', () => {
    const ending = voiceCallReducer(connectedState(), { type: 'END', at: 61_000 });
    expect(ending.phase).toBe('ending');
    expect(ending.endedAt).toBe(61_000);

    const ended = voiceCallReducer(ending, { type: 'CLOSED', at: 62_000 });
    expect(ended.phase).toBe('ended');
    expect(ended.endedAt).toBe(61_000);
  });

  it('shows a microphone denial as an error without losing the phase history', () => {
    const state = reduce(
      initialVoiceCallState,
      { type: 'BEGIN' },
      { type: 'FAIL', code: 'mic_denied', message: 'Permission denied' },
    );
    expect(state.phase).toBe('error');
    expect(state.error?.code).toBe('mic_denied');
    expect(state.error?.message).toBe('Permission denied');
  });

  it('keeps the transcript when a live call fails', () => {
    const withLine = voiceCallReducer(connectedState(), {
      type: 'TRANSCRIPT',
      line: { id: 'item_1', role: 'user', text: 'hello', final: true },
    });
    const failed = voiceCallReducer(withLine, {
      type: 'FAIL',
      code: 'connection_failed',
      message: 'Connection lost',
    });

    expect(failed.phase).toBe('error');
    expect(failed.transcript).toHaveLength(1);
    expect(failed.agentWorking).toBe(false);
    expect(failed.error?.message).toContain('Connection lost');
  });

  it('does not overwrite an ended call with a late failure', () => {
    const ended = reduce(connectedState(), { type: 'END' }, { type: 'CLOSED' });
    const late = voiceCallReducer(ended, { type: 'FAIL', code: 'connection_failed', message: 'late' });
    expect(late).toBe(ended);
  });

  it('tracks mute and the agent-working state', () => {
    const muted = voiceCallReducer(connectedState(), { type: 'MUTE', muted: true });
    expect(muted.muted).toBe(true);

    const working = voiceCallReducer(muted, { type: 'AGENT_WORKING', working: true });
    expect(working.agentWorking).toBe(true);

    const ended = voiceCallReducer(working, { type: 'END' });
    expect(ended.agentWorking).toBe(false);
    expect(ended.muted).toBe(false);
  });

  it('resets to a fresh call on retry', () => {
    const failed = reduce(
      connectedState(),
      { type: 'TRANSCRIPT', line: { id: 'item_1', role: 'user', text: 'hello', final: true } },
      { type: 'FAIL', code: 'connection_failed', message: 'boom' },
    );
    const retried = voiceCallReducer(failed, { type: 'BEGIN' });
    expect(retried.phase).toBe('requesting-mic');
    expect(retried.transcript).toEqual([]);
    expect(retried.error).toBeNull();
  });
});

describe('mergeTranscriptLine', () => {
  it('replaces a partial line when its final transcript arrives', () => {
    const partial = mergeTranscriptLine([], {
      id: 'item_1', role: 'assistant', text: 'The deploy is', final: false,
    });
    const final = mergeTranscriptLine(partial, {
      id: 'item_1', role: 'assistant', text: 'The deploy is green.', final: true,
    });

    expect(final).toHaveLength(1);
    expect(final[0]).toMatchObject({ text: 'The deploy is green.', final: true });
  });

  it('ignores an exact duplicate final line', () => {
    const line = { id: 'item_1', role: 'user' as const, text: 'hello', final: true };
    const once = mergeTranscriptLine([], line);
    expect(mergeTranscriptLine(once, line)).toBe(once);
  });

  it('drops blank lines and bounds the transcript', () => {
    expect(mergeTranscriptLine([], { id: 'x', role: 'user', text: '   ', final: true })).toEqual([]);

    let lines = mergeTranscriptLine([], { id: '0', role: 'user', text: 'start', final: true });
    for (let index = 1; index < 250; index += 1) {
      lines = mergeTranscriptLine(lines, {
        id: `item_${index}`, role: 'assistant', text: `line ${index}`, final: true,
      });
    }
    expect(lines).toHaveLength(200);
    expect(lines[lines.length - 1].id).toBe('item_249');
  });
});

describe('toVoiceCallError', () => {
  it('maps a denied microphone to a friendly error', () => {
    const error = toVoiceCallError(new DOMException('Permission denied', 'NotAllowedError'));
    expect(error.code).toBe('mic_denied');
    expect(error.message).toContain('Microphone access was denied');
  });

  it('maps a missing microphone', () => {
    const error = toVoiceCallError(new DOMException('Requested device not found', 'NotFoundError'));
    expect(error.code).toBe('mic_unavailable');
  });

  it('maps an insecure context', () => {
    const error = toVoiceCallError(new Error('Voice calls need a secure context (HTTPS or localhost).'));
    expect(error.code).toBe('insecure_context');
  });

  it('maps unsupported WebRTC', () => {
    const error = toVoiceCallError(new Error('WebRTC is not available in this browser'));
    expect(error.code).toBe('unsupported');
  });

  it('keeps server error codes and explains the Gateway limits', () => {
    const error = toVoiceCallError({ code: 'gateway_limit', message: 'Realtime session limit reached' });
    expect(error.code).toBe('gateway_limit');
    expect(error.message).toContain('8 concurrent calls');
    expect(error.message).toContain('Realtime session limit reached');
  });

  it('falls back to a connection failure', () => {
    expect(toVoiceCallError(new Error('socket exploded')).code).toBe('connection_failed');
  });
});
