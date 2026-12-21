import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useTTSConfig } from './useTTSConfig';

describe('useTTSConfig', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('does not overwrite pending debounced text edits when an immediate dropdown save completes', async () => {
    const initial = {
      qwen: { mode: 'voice_design', language: 'English', speaker: 'Serena', voiceDescription: '', styleInstruction: '' },
      openai: { model: 'gpt-4o-mini-tts', voice: 'nova', realtimeVoice: 'marin', instructions: 'Initial instructions' },
      edge: { voice: 'en-US-AriaNeural' },
      xiaomi: { model: 'mimo-v2-tts', voice: 'mimo_default', style: '' },
    };

    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        const patch = JSON.parse(String(init.body)) as { openai?: Record<string, string> };
        const merged = {
          ...initial,
          openai: { ...initial.openai, ...patch.openai },
        };
        return Promise.resolve({ ok: true, json: () => Promise.resolve(merged) } as Response);
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve(initial) } as Response);
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useTTSConfig());
    await waitFor(() => expect(result.current.loading).toBe(false));

    act(() => {
      result.current.updateField('openai', 'instructions', 'Unsaved draft instructions');
      result.current.updateField('openai', 'voice', 'alloy');
    });

    await waitFor(() => expect(result.current.saved).toBe(true));

    expect(result.current.config?.openai.voice).toBe('alloy');
    expect(result.current.config?.openai.instructions).toBe('Unsaved draft instructions');
  });
});
