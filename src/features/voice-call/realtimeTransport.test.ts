/** Tests for the consult tool result mapping (no WebRTC required). */
import { describe, it, expect, vi } from 'vitest';
import { voiceCallApi } from './api';
import {
  buildConsultOutput,
  buildContextMessageEvents,
  RealtimeCallTransport,
  type RealtimeCallCallbacks,
} from './realtimeTransport';

vi.mock('./api', () => ({
  voiceCallApi: {
    toolCall: vi.fn(),
    waitAgent: vi.fn(),
    steer: vi.fn(),
  },
}));

function makeTransport() {
  const callbacks = {
    onTranscript: vi.fn(),
    onAgentWorking: vi.fn(),
    onStatus: vi.fn(),
    onNotice: vi.fn(),
    onPlaybackBlocked: vi.fn(),
    onFatal: vi.fn(),
    onProviderClosed: vi.fn(),
  } satisfies RealtimeCallCallbacks;
  const transport = new RealtimeCallTransport({
    sessionKey: 'agent:linus:main',
    voiceSessionId: 'voice-1',
    callToken: 'token',
    stream: {} as MediaStream,
    callbacks,
  });
  const receive = (event: unknown) =>
    (transport as unknown as { handleRawMessage(data: string): void }).handleRawMessage(JSON.stringify(event));
  return { transport, callbacks, receive };
}

const consultCall = (callId: string) => ({
  type: 'response.done',
  response: {
    status: 'completed',
    output: [{ type: 'function_call', name: 'openclaw_agent_consult', call_id: callId, arguments: '{"question":"status"}' }],
  },
});

describe('RealtimeCallTransport transcripts', () => {
  it('accumulates deltas per item and lets the final transcript replace them', () => {
    const { callbacks, receive } = makeTransport();
    receive({ type: 'response.audio_transcript.delta', item_id: 'a1', delta: 'Hello' });
    receive({ type: 'response.audio_transcript.delta', item_id: 'a1', delta: ' world' });
    receive({ type: 'response.audio_transcript.delta', item_id: 'a2', delta: 'Other' });
    receive({ type: 'response.audio_transcript.done', item_id: 'a1', transcript: 'Hello, world.' });

    expect(callbacks.onTranscript.mock.calls.map(([line]) => [line.id, line.text, line.final])).toEqual([
      ['a1', 'Hello', false],
      ['a1', 'Hello world', false],
      ['a2', 'Other', false],
      ['a1', 'Hello, world.', true],
    ]);
  });
});

describe('RealtimeCallTransport consult indicator', () => {
  it('keeps the working indicator until the last overlapping consult finishes', async () => {
    const { callbacks, receive } = makeTransport();
    const resolvers: Array<() => void> = [];
    vi.mocked(voiceCallApi.toolCall).mockImplementation(async (body: { callId: string }) => ({ runId: `run-${body.callId}` }) as never);
    vi.mocked(voiceCallApi.waitAgent).mockImplementation(() => new Promise((resolve) => {
      resolvers.push(() => resolve({ status: 'ok', terminalReply: { disposition: 'visible', text: 'done' } } as never));
    }));

    receive(consultCall('call-1'));
    receive(consultCall('call-2'));
    await vi.waitFor(() => expect(resolvers).toHaveLength(2));
    expect(callbacks.onAgentWorking).toHaveBeenCalledTimes(2);
    expect(callbacks.onAgentWorking).toHaveBeenLastCalledWith(true);

    resolvers[0]();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(callbacks.onAgentWorking).not.toHaveBeenCalledWith(false);

    resolvers[1]();
    await vi.waitFor(() => expect(callbacks.onAgentWorking).toHaveBeenLastCalledWith(false));
  });

  it('does not clear the indicator when an unrelated tool call finishes first', async () => {
    const { callbacks, receive } = makeTransport();
    let finish: () => void = () => undefined;
    vi.mocked(voiceCallApi.toolCall).mockResolvedValue({ runId: 'run-1' } as never);
    vi.mocked(voiceCallApi.waitAgent).mockImplementation(() => new Promise((resolve) => {
      finish = () => resolve({ status: 'ok', terminalReply: { disposition: 'visible', text: 'done' } } as never);
    }));

    receive(consultCall('call-1'));
    await vi.waitFor(() => expect(voiceCallApi.waitAgent).toHaveBeenCalled());
    receive({
      type: 'response.done',
      response: { status: 'completed', output: [{ type: 'function_call', name: 'mystery_tool', call_id: 'call-2', arguments: '{}' }] },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(callbacks.onAgentWorking).not.toHaveBeenCalledWith(false);

    finish();
    await vi.waitFor(() => expect(callbacks.onAgentWorking).toHaveBeenLastCalledWith(false));
  });
});

describe('buildConsultOutput', () => {
  it('returns the visible terminal reply to the realtime model', () => {
    expect(buildConsultOutput({
      status: 'ok',
      terminalReply: { disposition: 'visible', text: 'The deploy is green.' },
    })).toEqual({ result: 'The deploy is green.' });
  });

  it('treats a silent or empty result as done', () => {
    expect(buildConsultOutput({ status: 'ok', terminalReply: { disposition: 'silent' } }))
      .toEqual({ result: 'Done.' });
    expect(buildConsultOutput({ status: 'ok', terminalReply: { disposition: 'empty' } }))
      .toEqual({ result: 'Done.' });
  });

  it('surfaces a failed run as a tool error', () => {
    expect(buildConsultOutput({ status: 'error', error: 'Agent crashed' }))
      .toEqual({ error: 'Agent crashed' });
  });

  it('tells the model the agent is still working after a wait timeout', () => {
    expect(buildConsultOutput({ status: 'timeout' })).toEqual({
      error: 'The OpenClaw agent is still working. Ask again in a moment for the result.',
    });
  });

  it('does not invent a spoken answer when the run ended without text', () => {
    expect(buildConsultOutput({ status: 'ok' })).toEqual({
      error: 'The OpenClaw agent finished without a spoken answer.',
    });
  });
});

describe('opening context', () => {
  it('builds the same item + response pair OpenClaw uses for spoken control text', () => {
    expect(buildContextMessageEvents('Why I called')).toEqual([
      {
        type: 'conversation.item.create',
        item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Why I called' }] },
      },
      { type: 'response.create' },
    ]);
  });

  it('sends the context on an open channel and asks the model to speak', () => {
    const transport = new RealtimeCallTransport({
      sessionKey: 'agent:linus:main',
      voiceSessionId: 'voice-1',
      callToken: 'token-token-token-token',
      stream: {} as MediaStream,
      callbacks: {
        onTranscript: vi.fn(),
        onAgentWorking: vi.fn(),
        onStatus: vi.fn(),
        onNotice: vi.fn(),
        onPlaybackBlocked: vi.fn(),
        onFatal: vi.fn(),
        onProviderClosed: vi.fn(),
      },
    });
    expect(transport.sendContextMessage('Why I called')).toBe(false);

    const sent: unknown[] = [];
    (transport as unknown as { channel: unknown }).channel = {
      readyState: 'open',
      send: (data: string) => sent.push(JSON.parse(data)),
    };
    expect(transport.sendContextMessage('  ')).toBe(false);
    expect(transport.sendContextMessage(' Why I called ')).toBe(true);
    expect(sent).toEqual(buildContextMessageEvents('Why I called'));
  });

  it('resets responseState to idle on provider error while requested so subsequent response.create calls are not stuck', () => {
    const onNotice = vi.fn();
    const transport = new RealtimeCallTransport({
      sessionKey: 'agent:linus:main',
      voiceSessionId: 'voice-1',
      callToken: 'token-token-token-token',
      stream: {} as MediaStream,
      callbacks: {
        onTranscript: vi.fn(),
        onAgentWorking: vi.fn(),
        onStatus: vi.fn(),
        onNotice,
        onPlaybackBlocked: vi.fn(),
        onFatal: vi.fn(),
        onProviderClosed: vi.fn(),
      },
    });
    const sent: Array<{ type: string }> = [];
    (transport as unknown as { channel: unknown }).channel = {
      readyState: 'open',
      send: (data: string) => sent.push(JSON.parse(data) as { type: string }),
    };

    // First request puts responseState into 'requested'
    expect(transport.sendContextMessage('Opening context')).toBe(true);
    expect(sent.filter((e) => e.type === 'response.create')).toHaveLength(1);

    // Provider responds with an error instead of response.created
    (transport as unknown as { handleRawMessage: (raw: string) => void }).handleRawMessage(
      JSON.stringify({ type: 'error', error: { message: 'rate limited' } }),
    );
    expect(onNotice).toHaveBeenCalledWith('rate limited');

    // A subsequent response.create must be sent immediately (not stuck in 'requested')
    expect(transport.sendContextMessage('Follow-up context')).toBe(true);
    expect(sent.filter((e) => e.type === 'response.create')).toHaveLength(2);
  });

  it('does not reset responseState or send a duplicate response.create on input transcription failure', () => {
    const onNotice = vi.fn();
    const transport = new RealtimeCallTransport({
      sessionKey: 'agent:linus:main',
      voiceSessionId: 'voice-1',
      callToken: 'token-token-token-token',
      stream: {} as MediaStream,
      callbacks: {
        onTranscript: vi.fn(),
        onAgentWorking: vi.fn(),
        onStatus: vi.fn(),
        onNotice,
        onPlaybackBlocked: vi.fn(),
        onFatal: vi.fn(),
        onProviderClosed: vi.fn(),
      },
    });
    const sent: Array<{ type: string }> = [];
    (transport as unknown as { channel: unknown }).channel = {
      readyState: 'open',
      send: (data: string) => sent.push(JSON.parse(data) as { type: string }),
    };

    // Request a response and queue a second response while the first is requested
    expect(transport.sendContextMessage('Opening context')).toBe(true);
    expect(transport.sendContextMessage('Queued follow-up')).toBe(true);
    expect(sent.filter((e) => e.type === 'response.create')).toHaveLength(1);

    // An async input transcription failure must only notify, never release responseState
    (transport as unknown as { handleRawMessage: (raw: string) => void }).handleRawMessage(
      JSON.stringify({
        type: 'conversation.item.input_audio_transcription.failed',
        error: { message: 'Whisper failed on background noise' },
      }),
    );
    expect(onNotice).toHaveBeenCalledWith('Whisper failed on background noise');
    expect(sent.filter((e) => e.type === 'response.create')).toHaveLength(1);

    // When the in-flight response finishes, the queued response.create is sent
    (transport as unknown as { handleRawMessage: (raw: string) => void }).handleRawMessage(
      JSON.stringify({ type: 'response.done', response: { status: 'completed' } }),
    );
    expect(sent.filter((e) => e.type === 'response.create')).toHaveLength(2);
  });

  it('aborts in-flight waitAgent requests when stop() is called', async () => {
    const { transport, receive } = makeTransport();
    let capturedSignal: AbortSignal | undefined;
    vi.mocked(voiceCallApi.toolCall).mockResolvedValueOnce({ runId: 'run-abort' } as never);
    vi.mocked(voiceCallApi.waitAgent).mockImplementationOnce((_runId, _timeout, options) => {
      capturedSignal = options?.signal;
      return new Promise(() => {});
    });

    receive(consultCall('call-abort'));
    await vi.waitFor(() => expect(capturedSignal).toBeDefined());
    expect(capturedSignal?.aborted).toBe(false);

    transport.stop();
    expect(capturedSignal?.aborted).toBe(true);
  });

  it('notifies and fails after grace timeout on sustained disconnected state', () => {
    vi.useFakeTimers();
    try {
      const { transport, callbacks } = makeTransport();
      const fakePeer = {
        connectionState: 'disconnected',
        iceConnectionState: 'disconnected',
        close: vi.fn(),
        ontrack: null,
        onconnectionstatechange: null,
        oniceconnectionstatechange: null,
      };
      (transport as unknown as { peer: unknown }).peer = fakePeer;
      (transport as unknown as { handleConnectionState: (s: string) => void }).handleConnectionState('disconnected');

      expect(callbacks.onNotice).toHaveBeenCalledWith('The connection was interrupted. Reconnecting.');
      expect(callbacks.onFatal).not.toHaveBeenCalled();

      vi.advanceTimersByTime(10_000);
      expect(callbacks.onFatal).toHaveBeenCalledWith('The realtime connection dropped');
    } finally {
      vi.useRealTimers();
    }
  });
});
