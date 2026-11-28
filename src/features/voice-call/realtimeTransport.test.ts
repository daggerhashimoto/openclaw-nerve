/** Tests for the consult tool result mapping (no WebRTC required). */
import { describe, it, expect, vi } from 'vitest';
import { buildConsultOutput, buildContextMessageEvents, RealtimeCallTransport } from './realtimeTransport';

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
});
