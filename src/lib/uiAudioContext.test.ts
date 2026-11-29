/** UI sounds stay off Android's shared low-latency output, so calls keep their own voice stream. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UI_AUDIO_CONTEXT_OPTIONS } from './uiAudioContext';

describe('UI audio context options', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('asks for playback latency', () => {
    expect(UI_AUDIO_CONTEXT_OPTIONS).toEqual({ latencyHint: 'playback' });
  });

  it('builds the shared call-tone context with those options', async () => {
    const created: unknown[] = [];
    class FakeAudioContext {
      state = 'running';
      currentTime = 0;
      destination = {};
      constructor(options?: unknown) { created.push(options); }
      createGain() { return {}; }
      createOscillator() { return {}; }
      resume() { return Promise.resolve(); }
    }
    vi.stubGlobal('AudioContext', FakeAudioContext);
    vi.resetModules();
    const { getSharedAudioContext } = await import('@/features/calls/tones');
    expect(getSharedAudioContext()).not.toBeNull();
    expect(created).toEqual([{ latencyHint: 'playback' }]);
  });
});
