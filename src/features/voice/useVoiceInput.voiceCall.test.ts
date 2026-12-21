/**
 * Regression tests for useVoiceInput:
 * - Realtime voice call coordination (suspending wake-word, aborting dictation, ignoring Left-Shift)
 * - Stopping infinite SpeechRecognition restart loops on not-allowed / service-not-allowed
 * - Aborting in-flight /api/transcribe and preventing stale callbacks on unmount
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useVoiceInput } from './useVoiceInput';
import { setVoiceCallActive } from '@/features/voice-call/voiceCallActive';

vi.mock('./audio-feedback', () => ({
  playWakePing: vi.fn(),
  playSubmitPing: vi.fn(),
  playCancelPing: vi.fn(),
  ensureAudioContext: vi.fn(),
}));

vi.mock('./wakeWordSupport', () => ({
  getWakeWordSupport: () => ({ supported: true }),
}));

vi.mock('./coarsePointer', () => ({
  matchesCoarsePointer: () => false,
}));

interface MockRecInstance {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((e: unknown) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  abort: ReturnType<typeof vi.fn>;
}

const recognitionInstances: MockRecInstance[] = [];
class MockSpeechRecognition implements MockRecInstance {
  continuous = false;
  interimResults = false;
  lang = '';
  onresult: ((e: unknown) => void) | null = null;
  onerror: ((e: { error: string }) => void) | null = null;
  onend: (() => void) | null = null;
  start = vi.fn();
  stop = vi.fn();
  abort = vi.fn();
  constructor() {
    recognitionInstances.push(this);
  }
}

interface MockMediaRecorderInstance {
  state: 'inactive' | 'recording';
  mimeType: string;
  ondataavailable: ((e: { data: Blob }) => void) | null;
  onstop: (() => void) | null;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
}

const recorderInstances: MockMediaRecorderInstance[] = [];
class MockMediaRecorder implements MockMediaRecorderInstance {
  static isTypeSupported = vi.fn(() => true);
  state: 'inactive' | 'recording' = 'inactive';
  mimeType = 'audio/webm';
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  start = vi.fn(() => { this.state = 'recording'; });
  stop = vi.fn(() => {
    this.state = 'inactive';
    this.onstop?.();
  });
  constructor() {
    recorderInstances.push(this);
  }
}

describe('useVoiceInput regressions', () => {
  const stopTrack = vi.fn();
  const getUserMedia = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    recognitionInstances.length = 0;
    recorderInstances.length = 0;
    stopTrack.mockReset();
    getUserMedia.mockReset().mockResolvedValue({
      getTracks: () => [{ stop: stopTrack }],
    });
    setVoiceCallActive(false);
    localStorage.clear();

    Object.defineProperty(window, 'SpeechRecognition', { value: MockSpeechRecognition, configurable: true, writable: true });
    Object.defineProperty(window, 'MediaRecorder', { value: MockMediaRecorder, configurable: true, writable: true });
    Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia },
      configurable: true,
    });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/api/voice-phrases')) {
        return new Response(JSON.stringify({ stopPhrases: ['done'], cancelPhrases: ['cancel'] }), { status: 200 });
      }
      return new Response(JSON.stringify({ text: 'transcribed' }), { status: 200 });
    }));
  });

  afterEach(() => {
    setVoiceCallActive(false);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('suspends wake-word listening during an active voice call and resumes cleanly after close', () => {
    const onTranscription = vi.fn();
    const { result } = renderHook(() => useVoiceInput(onTranscription, 'Nerve', 'en', 0, 'hybrid'));

    act(() => {
      result.current.startWakeWordListener();
    });
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(result.current.voiceState).toBe('listening');
    expect(recognitionInstances).toHaveLength(1);
    const firstRec = recognitionInstances[0];

    // Starting a realtime call aborts SpeechRecognition and transitions to idle
    act(() => {
      setVoiceCallActive(true);
    });
    expect(firstRec.abort).toHaveBeenCalledTimes(1);
    expect(result.current.voiceState).toBe('idle');

    // Left-Shift double-tap is ignored while call is active
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', location: 1 }));
      window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Shift', location: 1 }));
      vi.advanceTimersByTime(50);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', location: 1 }));
      window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Shift', location: 1 }));
    });
    expect(getUserMedia).not.toHaveBeenCalled();

    // Ending the realtime call resumes wake-word listening cleanly
    act(() => {
      setVoiceCallActive(false);
    });
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(result.current.voiceState).toBe('listening');
    expect(recognitionInstances).toHaveLength(2);
  });

  it('aborts and discards an active dictation recording when a voice call starts', async () => {
    const onTranscription = vi.fn();
    const { result } = renderHook(() => useVoiceInput(onTranscription, 'Nerve', 'en', 0, 'local'));

    await act(async () => {
      await result.current.startRecording();
    });
    expect(result.current.voiceState).toBe('recording');
    expect(recorderInstances).toHaveLength(1);

    act(() => {
      setVoiceCallActive(true);
    });

    expect(result.current.voiceState).toBe('idle');
    expect(recorderInstances[0].stop).toHaveBeenCalledTimes(1);
    expect(stopTrack).toHaveBeenCalled();
    expect(onTranscription).not.toHaveBeenCalled();
  });

  it.each(['not-allowed', 'service-not-allowed'] as const)(
    'stops SpeechRecognition restart loop on %s in wake mode and reports permission error',
    (errorCode) => {
      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription, 'Nerve', 'en', 0, 'hybrid'));

      act(() => {
        result.current.startWakeWordListener();
      });
      act(() => {
        vi.advanceTimersByTime(250);
      });
      expect(recognitionInstances).toHaveLength(1);
      const rec = recognitionInstances[0];

      act(() => {
        rec.onerror?.({ error: errorCode });
        rec.onend?.();
      });

      // Advance well past multiple 700ms restart cycles
      act(() => {
        vi.advanceTimersByTime(5_000);
      });

      expect(recognitionInstances).toHaveLength(1);
      expect(result.current.wakeWordEnabled).toBe(false);
      expect(result.current.voiceState).toBe('idle');
      expect(result.current.error).toBeTruthy();
    },
  );

  it('aborts in-flight /api/transcribe and suppresses callbacks on unmount', async () => {
    let capturedSignal: AbortSignal | undefined;
    let resolveTranscribe!: (res: Response) => void;
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/api/voice-phrases')) {
        return Promise.resolve(new Response(JSON.stringify({ stopPhrases: ['done'], cancelPhrases: ['cancel'] }), { status: 200 }));
      }
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve) => {
        resolveTranscribe = resolve;
      });
    }));

    const onTranscription = vi.fn();
    const { result, unmount } = renderHook(() => useVoiceInput(onTranscription, 'Nerve', 'en', 0, 'local'));

    await act(async () => {
      await result.current.startRecording();
    });
    expect(result.current.voiceState).toBe('recording');

    act(() => {
      result.current.stopAndTranscribe();
    });
    expect(result.current.voiceState).toBe('transcribing');
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);

    unmount();
    expect(capturedSignal?.aborted).toBe(true);

    // Even if the fetch promise resolves late after unmount, onTranscription must not fire
    await act(async () => {
      resolveTranscribe(new Response(JSON.stringify({ text: 'late words' }), { status: 200 }));
      await Promise.resolve();
    });
    expect(onTranscription).not.toHaveBeenCalled();
  });

  it('keeps dictation cancelled when a voice call starts and ends before the old wait finishes', async () => {
    const onTranscription = vi.fn();
    const { result } = renderHook(() => useVoiceInput(onTranscription, 'Nerve', 'en', 0, 'hybrid'));

    // Start recording and stop to enter waitForBrowserTranscript polling
    await act(async () => {
      await result.current.startRecording();
    });
    expect(result.current.voiceState).toBe('recording');

    act(() => {
      result.current.stopAndTranscribe();
    });
    expect(result.current.voiceState).toBe('transcribing');

    // A realtime call starts and quickly fails/ends during the polling interval
    act(() => {
      setVoiceCallActive(true);
      setVoiceCallActive(false);
    });
    expect(result.current.voiceState).toBe('idle');

    // Start a brand-new recording before the old waitForBrowserTranscript timer wakes up
    await act(async () => {
      await result.current.startRecording();
    });
    expect(result.current.voiceState).toBe('recording');

    // Advance past the old waitForBrowserTranscript timeout: old operation must stay cancelled
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });

    expect(result.current.voiceState).toBe('recording');
    expect(result.current.error).toBeNull();
    expect(onTranscription).not.toHaveBeenCalled();
  });

  it('marks browser transcript incomplete on service-not-allowed in stop mode so hybrid mode transcribes full audio', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/api/voice-phrases')) {
        return new Response(JSON.stringify({ stopPhrases: ['done'], cancelPhrases: ['cancel'] }), { status: 200 });
      }
      return new Response(JSON.stringify({ text: 'first part and the rest' }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const onTranscription = vi.fn();
    const { result } = renderHook(() => useVoiceInput(onTranscription, 'Nerve', 'en', 0, 'hybrid'));

    await act(async () => {
      await result.current.startRecording();
    });
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(result.current.voiceState).toBe('recording');
    expect(recognitionInstances).toHaveLength(1);
    const rec = recognitionInstances[0];

    // Partial browser transcript arrives before recognition fails with service-not-allowed
    act(() => {
      rec.onresult?.({
        resultIndex: 0,
        results: [{ 0: { transcript: 'first part' }, isFinal: false, length: 1 }],
      });
      rec.onerror?.({ error: 'service-not-allowed' });
      rec.onend?.();
    });

    // Advance timers to verify no restart loop happens in stop mode either
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(recognitionInstances).toHaveLength(1);
    expect(result.current.voiceState).toBe('recording');

    // Stopping recording must fall back to /api/transcribe instead of sending only the partial browser text
    await act(async () => {
      result.current.stopAndTranscribe();
      await Promise.resolve();
      await Promise.resolve();
    });

    const transcribeCalls = fetchMock.mock.calls.filter(([url]) => String(url).includes('/api/transcribe'));
    expect(transcribeCalls).toHaveLength(1);
    expect(onTranscription).toHaveBeenCalledWith('first part and the rest');
    expect(result.current.voiceState).toBe('idle');
  });

  it('recovers cleanly from recording when the audio track ends unexpectedly', async () => {
    const track = { stop: vi.fn(), onended: null as (() => void) | null };
    vi.mocked(navigator.mediaDevices.getUserMedia).mockResolvedValueOnce({
      getTracks: () => [track],
    } as unknown as MediaStream);

    const onTranscription = vi.fn();
    const { result } = renderHook(() => useVoiceInput(onTranscription, 'Nerve', 'en', 0, 'local'));

    await act(async () => {
      await result.current.startRecording();
    });
    expect(result.current.voiceState).toBe('recording');
    expect(track.onended).toBeTypeOf('function');

    act(() => {
      track.onended?.();
    });

    expect(result.current.voiceState).toBe('idle');
    expect(result.current.error).toMatch(/disconnected/i);
  });

  it('keeps listening for the wake word through a long silence', () => {
    const { result } = renderHook(() => useVoiceInput(vi.fn(), 'Nerve', 'en'));

    act(() => {
      result.current.startWakeWordListener();
      vi.advanceTimersByTime(250);
    });

    for (let i = 0; i < 20; i++) {
      const current = recognitionInstances[recognitionInstances.length - 1];
      act(() => {
        current.onerror?.({ error: 'no-speech' });
        current.onend?.();
        vi.advanceTimersByTime(700);
      });
    }

    expect(recognitionInstances).toHaveLength(21);
    expect(result.current.wakeWordEnabled).toBe(true);
    expect(result.current.error).toBeFalsy();
  });

  it('listens again after repeated errors when the wake word is turned back on', () => {
    const { result } = renderHook(() => useVoiceInput(vi.fn(), 'Nerve', 'en'));
    const failOnce = () => {
      const current = recognitionInstances[recognitionInstances.length - 1];
      act(() => {
        current.onerror?.({ error: 'network' });
        current.onend?.();
        vi.advanceTimersByTime(60_000);
      });
    };

    act(() => {
      result.current.startWakeWordListener();
      vi.advanceTimersByTime(250);
    });
    for (let i = 0; i < 6; i++) failOnce();
    expect(result.current.error).toMatch(/repeated errors/i);

    act(() => {
      result.current.startWakeWordListener();
      vi.advanceTimersByTime(250);
    });
    const restarted = recognitionInstances.length;
    failOnce();
    expect(recognitionInstances).toHaveLength(restarted + 1);
  });

  it('deduplicates onerror+onend restarts with exponential backoff and caps repeated errors', () => {
    const onTranscription = vi.fn();
    const { result } = renderHook(() => useVoiceInput(onTranscription, 'Nerve', 'en'));

    act(() => {
      result.current.startWakeWordListener();
      vi.advanceTimersByTime(250);
    });
    expect(recognitionInstances).toHaveLength(1);

    for (let i = 0; i < 6; i++) {
      const current = recognitionInstances[recognitionInstances.length - 1];
      act(() => {
        current.onerror?.({ error: 'network' });
        current.onend?.();
        vi.advanceTimersByTime(60_000);
      });
    }

    const instancesAtCap = recognitionInstances.length;
    expect(instancesAtCap).toBe(6);
    expect(result.current.voiceState).toBe('idle');
    expect(result.current.error).toMatch(/repeated errors/i);

    act(() => {
      vi.advanceTimersByTime(120_000);
    });
    expect(recognitionInstances).toHaveLength(instancesAtCap);
  });

  it('resets wake trigger after a getUserMedia failure so a later wake phrase works', async () => {
    vi.mocked(navigator.mediaDevices.getUserMedia).mockRejectedValueOnce(new Error('Device busy'));

    const onTranscription = vi.fn();
    const { result } = renderHook(() => useVoiceInput(onTranscription, 'Nerve', 'en'));

    act(() => {
      result.current.startWakeWordListener();
      vi.advanceTimersByTime(250);
    });

    const firstRec = recognitionInstances[recognitionInstances.length - 1];
    await act(async () => {
      firstRec.onresult?.({
        resultIndex: 0,
        results: [{ 0: { transcript: 'hey nerve' }, isFinal: true, length: 1 }],
      });
      await vi.advanceTimersByTimeAsync(700);
    });

    expect(result.current.voiceState).toBe('listening');

    const nextRec = recognitionInstances[recognitionInstances.length - 1];
    await act(async () => {
      nextRec.onresult?.({
        resultIndex: 0,
        results: [{ 0: { transcript: 'hey nerve' }, isFinal: true, length: 1 }],
      });
      await vi.advanceTimersByTimeAsync(700);
    });

    expect(result.current.voiceState).toBe('recording');
  });
});
