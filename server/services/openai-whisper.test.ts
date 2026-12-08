import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

describe('openai-whisper transcribe', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.doMock('../lib/config.js', () => ({
      config: { openaiApiKey: 'sk-test', language: 'en' },
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('passes a 60s AbortSignal timeout to fetch when transcribing audio', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const fetchMock = vi.fn<typeof fetch>(async () => ({
      ok: true,
      json: async () => ({ text: 'hello world' }),
    } as Response));
    vi.stubGlobal('fetch', fetchMock);

    const { transcribe } = await import('./openai-whisper.js');
    const result = await transcribe(Buffer.from('audio-bytes'), 'clip.webm', 'audio/webm');

    expect(result).toEqual({ ok: true, text: 'hello world' });
    expect(timeoutSpy).toHaveBeenCalledWith(60_000);
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });
});
