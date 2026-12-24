/** Tests for OpenAI browser realtime readiness. */
import { describe, it, expect } from 'vitest';
import { resolveRealtimeReadiness } from './readiness';
import type { VoiceCatalog } from './types';

function catalog(overrides: Partial<VoiceCatalog['realtime']> = {}, providerOverrides: Record<string, unknown> = {}): VoiceCatalog {
  return {
    modes: ['realtime', 'stt-tts', 'transcription'],
    transports: ['webrtc', 'gateway-relay'],
    brains: ['agent-consult', 'direct-tools', 'none'],
    realtime: {
      ready: true,
      activeProvider: 'openai',
      providers: [{
        id: 'openai',
        label: 'OpenAI Realtime Voice',
        configured: true,
        modes: ['realtime'],
        transports: ['webrtc'],
        supportsBrowserSession: true,
        ...providerOverrides,
      }],
      ...overrides,
    },
  };
}

describe('resolveRealtimeReadiness', () => {
  it('accepts a configured OpenAI browser provider', () => {
    const result = resolveRealtimeReadiness(catalog());
    expect(result.ready).toBe(true);
    expect(result.provider?.id).toBe('openai');
  });

  it('finds the provider through an alias', () => {
    const result = resolveRealtimeReadiness(catalog({}, { id: 'openai-realtime', aliases: ['openai'] }));
    expect(result.ready).toBe(true);
  });

  it('refuses a Gateway whose realtime group is not ready', () => {
    const result = resolveRealtimeReadiness(catalog({ ready: false }));
    expect(result.ready).toBe(false);
    expect(result.message).toContain('is not ready');
  });

  it('refuses a missing OpenAI provider', () => {
    const result = resolveRealtimeReadiness({
      ...catalog(),
      realtime: { ready: true, providers: [{ id: 'google', configured: true }] },
    });
    expect(result.ready).toBe(false);
    expect(result.message).toContain('lists no OpenAI provider');
  });

  it('refuses an unconfigured provider', () => {
    const result = resolveRealtimeReadiness(catalog({}, { configured: false }));
    expect(result.ready).toBe(false);
    expect(result.message).toContain('not set up');
  });

  it('refuses a provider without browser sessions', () => {
    const result = resolveRealtimeReadiness(catalog({}, { supportsBrowserSession: false }));
    expect(result.ready).toBe(false);
    expect(result.message).toContain('cannot open calls from a browser');
  });

  it('refuses a provider without WebRTC', () => {
    const result = resolveRealtimeReadiness(catalog({}, { transports: ['gateway-relay'] }));
    expect(result.ready).toBe(false);
    expect(result.message).toContain('offers no WebRTC calls');
  });

  it('refuses a missing catalog', () => {
    expect(resolveRealtimeReadiness(null).ready).toBe(false);
  });
});
