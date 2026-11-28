/** Tests for the consult tool result mapping (no WebRTC required). */
import { describe, it, expect } from 'vitest';
import { buildConsultOutput } from './realtimeTransport';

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
