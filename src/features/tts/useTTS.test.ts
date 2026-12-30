import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { extractTTSMarkers, migrateTTSProvider, splitTTSChunks, useTTS } from './useTTS';
import { setUiSoundVolume } from '@/features/voice/audio-feedback';
import { setVoiceCallActive } from '@/features/voice-call/voiceCallActive';

describe('extractTTSMarkers', () => {
  it('should extract a single TTS marker', () => {
    const result = extractTTSMarkers('Hello [tts:world] there');
    expect(result.cleaned).toBe('Hello  there');
    expect(result.ttsText).toBe('world');
  });

  it('should extract only the first TTS marker text', () => {
    const result = extractTTSMarkers('[tts:first] and [tts:second]');
    expect(result.ttsText).toBe('first');
  });

  it('should remove all TTS markers from cleaned text', () => {
    const result = extractTTSMarkers('[tts:one] some [tts:two] text');
    expect(result.cleaned).toBe('some  text');
  });

  it('should return null ttsText when no markers present', () => {
    const result = extractTTSMarkers('No markers here');
    expect(result.cleaned).toBe('No markers here');
    expect(result.ttsText).toBeNull();
  });

  it('should handle empty string', () => {
    const result = extractTTSMarkers('');
    expect(result.cleaned).toBe('');
    expect(result.ttsText).toBeNull();
  });

  it('should handle marker at start of string', () => {
    const result = extractTTSMarkers('[tts:hello] world');
    expect(result.cleaned).toBe('world');
    expect(result.ttsText).toBe('hello');
  });

  it('should handle marker at end of string', () => {
    const result = extractTTSMarkers('hello [tts:world]');
    expect(result.cleaned).toBe('hello');
    expect(result.ttsText).toBe('world');
  });

  it('should handle marker with spaces in content', () => {
    const result = extractTTSMarkers('[tts:hello world] text');
    expect(result.ttsText).toBe('hello world');
  });

  it('should handle marker with special characters', () => {
    const result = extractTTSMarkers('[tts:say "hello!"] text');
    expect(result.ttsText).toBe('say "hello!"');
  });

  it('hides an incomplete streaming marker without speaking it yet', () => {
    const result = extractTTSMarkers('[tts:unclosed text');
    expect(result.cleaned).toBe('');
    expect(result.ttsText).toBeNull();
  });

  it('hides an unfinished long marker while preserving preceding reply text', () => {
    const result = extractTTSMarkers('Story text.\n\n[tts:Story text and more');
    expect(result.cleaned).toBe('Story text.');
    expect(result.ttsText).toBeNull();
  });

  it('should handle string that is only a marker', () => {
    const result = extractTTSMarkers('[tts:entire string]');
    expect(result.cleaned).toBe('');
    expect(result.ttsText).toBe('entire string');
  });
});

describe('splitTTSChunks', () => {
  it('splits a long reply into complete, request-sized pieces', () => {
    const story = Array.from({ length: 120 }, (_, i) => `Sentence ${i} has enough words to be read aloud.`).join(' ');
    const chunks = splitTTSChunks(story);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every(chunk => chunk.length > 0 && chunk.length <= 800)).toBe(true);
    expect(chunks.join(' ')).toBe(story);
  });

  it('handles an unbroken string without looping or exceeding the request size', () => {
    const chunks = splitTTSChunks('x'.repeat(1700));
    expect(chunks.map(chunk => chunk.length)).toEqual([800, 800, 100]);
  });
});

describe('migrateTTSProvider', () => {
  it('should migrate "qwen" to "replicate"', () => {
    expect(migrateTTSProvider('qwen')).toBe('replicate');
  });

  it('should keep "openai" as-is', () => {
    expect(migrateTTSProvider('openai')).toBe('openai');
  });

  it('should keep "replicate" as-is', () => {
    expect(migrateTTSProvider('replicate')).toBe('replicate');
  });

  it('should keep "edge" as-is', () => {
    expect(migrateTTSProvider('edge')).toBe('edge');
  });

  it('should keep "xiaomi" as-is', () => {
    expect(migrateTTSProvider('xiaomi')).toBe('xiaomi');
  });

  it('should default unknown values to "openai"', () => {
    expect(migrateTTSProvider('unknown')).toBe('openai');
    expect(migrateTTSProvider('')).toBe('openai');
  });
});

function stubMediaSession() {
  const actions = new Map<MediaSessionAction, MediaSessionActionHandler>();
  const session = {
    metadata: null,
    playbackState: 'none',
    setActionHandler(action: MediaSessionAction, handler: MediaSessionActionHandler | null) {
      if (handler) actions.set(action, handler);
      else actions.delete(action);
    },
  };
  vi.stubGlobal('navigator', { mediaSession: session });
  vi.stubGlobal('MediaMetadata', class {
    constructor(data: MediaMetadataInit) {
      Object.assign(this, data);
    }
  });
  return { session, actions };
}

describe('useTTS and the UI sound volume', () => {
  afterEach(() => {
    setVoiceCallActive(false);
    setUiSoundVolume(1);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each(['ended', 'stop', 'call', 'unmount'])('releases system media controls on %s', async (reason) => {
    const { session, actions } = stubMediaSession();
    const audio = Object.assign(new EventTarget(), {
      play: vi.fn().mockResolvedValue(undefined),
      pause: vi.fn(),
    });
    const signals: AbortSignal[] = [];
    vi.stubGlobal('Audio', class { constructor() { return audio; } });
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      if (init.signal) signals.push(init.signal);
      return new Response('audio');
    });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:tts');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    const { result, unmount } = renderHook(() => useTTS(true));
    expect(actions.size).toBe(0);
    await act(() => result.current.speak('Private answer. '.repeat(reason === 'stop' ? 80 : 1)));
    expect(session.metadata).toEqual({ title: 'Spoken reply', artist: 'Nerve' });
    expect(session.playbackState).toBe('playing');
    actions.get('pause')?.({ action: 'pause' });
    expect(audio.pause).toHaveBeenCalledOnce();
    expect(session.playbackState).toBe('paused');
    await actions.get('play')?.({ action: 'play' });
    expect(audio.play).toHaveBeenCalledTimes(2);
    expect(session.playbackState).toBe('playing');

    if (reason === 'stop') {
      actions.get('stop')?.({ action: 'stop' });
      expect(signals[1].aborted).toBe(true);
      expect(audio.pause).toHaveBeenCalledTimes(2);
    } else if (reason === 'call') {
      act(() => setVoiceCallActive(true));
    } else if (reason === 'unmount') {
      unmount();
    } else {
      audio.dispatchEvent(new Event('ended'));
    }
    expect(actions.size).toBe(0);
    expect(session.metadata).toBeNull();
    expect(session.playbackState).toBe('none');
  });

  it('keeps Stop registered while the next clip buffers and releases after the last', async () => {
    const { session, actions } = stubMediaSession();
    const players: FakeAudio[] = [];
    const signals: AbortSignal[] = [];
    class FakeAudio extends EventTarget {
      src: string;
      constructor() { super(); this.src = 'blob:tts'; players.push(this); }
      play = vi.fn().mockResolvedValue(undefined);
      pause = vi.fn();
    }
    vi.stubGlobal('Audio', FakeAudio);
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      if (init.signal) signals.push(init.signal);
      if (signals.length === 1) return new Response('audio');
      return new Promise(() => {});
    });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:tts');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    const { result } = renderHook(() => useTTS(true));
    await act(() => result.current.speak('First chunk sentence. '.repeat(60)));
    expect(actions.has('stop')).toBe(true);
    await act(async () => { players[0].dispatchEvent(new Event('ended')); });
    expect(actions.has('stop')).toBe(true);
    expect(session.metadata).not.toBeNull();
    actions.get('stop')?.({ action: 'stop' });
    expect(signals[1]?.aborted).toBe(true);
    expect(actions.size).toBe(0);
    expect(session.metadata).toBeNull();
  });

  it('honors Pause recorded while the next clip is buffering', async () => {
    const { session, actions } = stubMediaSession();
    const players: FakeAudio[] = [];
    let resolveSecond: ((value: Response) => void) | null = null;
    class FakeAudio extends EventTarget {
      src: string;
      constructor() { super(); this.src = 'blob:tts'; players.push(this); }
      play = vi.fn().mockResolvedValue(undefined);
      pause = vi.fn();
    }
    let calls = 0;
    vi.stubGlobal('Audio', FakeAudio);
    vi.stubGlobal('fetch', () => {
      calls += 1;
      if (calls === 1) return Promise.resolve(new Response('audio'));
      return new Promise<Response>((resolve) => { resolveSecond = resolve; });
    });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:tts');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    const { result } = renderHook(() => useTTS(true));
    await act(() => result.current.speak('First chunk sentence. '.repeat(60)));
    expect(players).toHaveLength(1);
    await act(async () => { players[0].dispatchEvent(new Event('ended')); });
    actions.get('pause')?.({ action: 'pause' });
    expect(session.playbackState).toBe('paused');
    await act(async () => {
      resolveSecond?.(new Response('audio'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(players).toHaveLength(2);
    expect(players[1].play).not.toHaveBeenCalled();
    expect(session.playbackState).toBe('paused');
    await act(async () => { await actions.get('play')?.({ action: 'play' }); });
    expect(players[1].play).toHaveBeenCalledOnce();
    expect(session.playbackState).toBe('playing');
  });

  it.each(['before', 'after'])('resumes %s the paused play() rejection settles', async (timing) => {
    const { session, actions } = stubMediaSession();
    let rejectPlay: ((reason: unknown) => void) | null = null;
    const audio = Object.assign(new EventTarget(), {
      src: 'blob:tts',
      play: vi.fn(() => new Promise<void>((_resolve, reject) => { rejectPlay = reject; })),
      pause: vi.fn(() => {
        const err = Object.assign(new Error('play aborted'), { name: 'AbortError' });
        rejectPlay?.(err);
      }),
    });
    vi.stubGlobal('Audio', class { constructor() { return audio; } });
    vi.stubGlobal('fetch', async () => new Response('audio'));
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:tts');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    const { result } = renderHook(() => useTTS(true));
    let speaking: Promise<void> | null = null;
    act(() => { speaking = result.current.speak('Loading clip.'); });
    await waitFor(() => expect(audio.play).toHaveBeenCalledOnce());
    audio.play.mockResolvedValueOnce(undefined);
    await act(async () => {
      actions.get('pause')?.({ action: 'pause' });
      if (timing === 'before') await actions.get('play')?.({ action: 'play' });
      await speaking;
    });
    expect(session.metadata).not.toBeNull();
    expect(actions.has('play')).toBe(true);
    if (timing === 'after') {
      expect(session.playbackState).toBe('paused');
      await act(async () => { await actions.get('play')?.({ action: 'play' }); });
    }
    expect(audio.play).toHaveBeenCalledTimes(2);
    expect(session.playbackState).toBe('playing');
  });

  it('speaks at full volume while UI sounds are set to 0', async () => {
    const played: Array<{ volume: number; muted: boolean }> = [];
    class FakeAudio extends EventTarget {
      volume = 1;
      muted = false;
      src: string;
      constructor(src: string) {
        super();
        this.src = src;
      }
      play() {
        played.push({ volume: this.volume, muted: this.muted });
        return Promise.resolve();
      }
      pause() {}
    }
    vi.stubGlobal('Audio', FakeAudio);
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({
      ok: true,
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)),
      headers: new Headers({ 'Content-Type': 'audio/mpeg' }),
    })));
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:tts');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    setUiSoundVolume(0);
    const { result } = renderHook(() => useTTS(true, 'edge'));
    await act(() => result.current.speak('Task complete'));

    expect(played).toEqual([{ volume: 1, muted: false }]);
  });

  it('plays a long reply in order and fetches each chunk under the endpoint limit', async () => {
    const players: FakeAudio[] = [];
    class FakeAudio extends EventTarget {
      src: string;
      constructor(src: string) {
        super();
        this.src = src;
        players.push(this);
      }
      play = vi.fn(() => Promise.resolve());
      pause = vi.fn();
    }
    const fetchMock = vi.fn(() => Promise.resolve({
      ok: true,
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)),
      headers: new Headers({ 'Content-Type': 'audio/mpeg' }),
    }));
    vi.stubGlobal('Audio', FakeAudio);
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:tts');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    const story = Array.from({ length: 50 }, (_, i) => `Sentence ${i} is spoken in order.`).join(' ');
    const expected = splitTTSChunks(story);
    const { result } = renderHook(() => useTTS(true, 'openai'));
    await act(() => result.current.speak(story));
    for (let i = 1; i < expected.length; i++) {
      await act(async () => { players[i - 1].dispatchEvent(new Event('ended')); });
      await waitFor(() => expect(players).toHaveLength(i + 1));
    }
    const requested = fetchMock.mock.calls.map(([, options]) =>
      JSON.parse((options as RequestInit).body as string).text as string);
    expect(requested).toEqual(expected);
    expect(players.every(player => player.play.mock.calls.length === 1)).toBe(true);
  });

  it('does not continue an old reply after a newer utterance starts', async () => {
    const players: FakeAudio[] = [];
    class FakeAudio extends EventTarget {
      src: string;
      constructor(src: string) {
        super();
        this.src = src;
        players.push(this);
      }
      play = vi.fn(() => Promise.resolve());
      pause = vi.fn();
    }
    const fetchMock = vi.fn(() => Promise.resolve({
      ok: true,
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)),
      headers: new Headers({ 'Content-Type': 'audio/mpeg' }),
    }));
    vi.stubGlobal('Audio', FakeAudio);
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:tts');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    const { result } = renderHook(() => useTTS(true, 'openai'));
    await act(() => result.current.speak('Old sentence. '.repeat(100)));
    await act(() => result.current.speak('New answer.'));
    const count = players.length;
    await act(async () => { players[0].dispatchEvent(new Event('ended')); });
    expect(players).toHaveLength(count);
    expect(players[0].pause).toHaveBeenCalled();
  });

  it('stops active audio and aborts prefetched fetch when disabled', async () => {
    const players: FakeAudio[] = [];
    const signals: AbortSignal[] = [];
    class FakeAudio extends EventTarget {
      src: string;
      constructor(src: string) {
        super();
        this.src = src;
        players.push(this);
      }
      play = vi.fn(() => Promise.resolve());
      pause = vi.fn();
    }
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      if (signals.length === 1) {
        return Promise.resolve({
          ok: true,
          arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)),
          headers: new Headers({ 'Content-Type': 'audio/mpeg' }),
        });
      }
      return new Promise(() => {});
    });
    vi.stubGlobal('Audio', FakeAudio);
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:tts');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useTTS(enabled, 'openai'),
      { initialProps: { enabled: true } },
    );
    await act(() => result.current.speak('First chunk sentence. '.repeat(60)));
    expect(players).toHaveLength(1);
    expect(signals.length).toBeGreaterThanOrEqual(2);
    expect(signals[1].aborted).toBe(false);

    rerender({ enabled: false });

    expect(players[0].pause).toHaveBeenCalled();
    expect(signals[1].aborted).toBe(true);
  });

  it('stops active audio and aborts fetches when a voice call becomes active', async () => {
    const players: FakeAudio[] = [];
    const signals: AbortSignal[] = [];
    class FakeAudio extends EventTarget {
      src: string;
      constructor(src: string) {
        super();
        this.src = src;
        players.push(this);
      }
      play = vi.fn(() => Promise.resolve());
      pause = vi.fn();
    }
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return Promise.resolve({
        ok: true,
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)),
        headers: new Headers({ 'Content-Type': 'audio/mpeg' }),
      });
    });
    vi.stubGlobal('Audio', FakeAudio);
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:tts');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    const { result } = renderHook(() => useTTS(true, 'openai'));
    await act(() => result.current.speak('Voice call interrupt test.'));
    expect(players).toHaveLength(1);

    act(() => {
      setVoiceCallActive(true);
    });

    expect(players[0].pause).toHaveBeenCalled();
    expect(signals[0].aborted).toBe(true);
  });
});
