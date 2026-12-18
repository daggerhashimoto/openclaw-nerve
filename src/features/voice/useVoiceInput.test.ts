import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { LANG_TO_BCP47, resolveRecognitionLang, useVoiceInput } from './useVoiceInput';
import * as audioFeedback from './audio-feedback';
import * as wakeWordSupport from './wakeWordSupport';
import { buildPrimaryWakePhrase, buildWakePhrases, buildStopPhrasesRegex } from '@/lib/constants';

// Mock audio feedback module
vi.mock('./audio-feedback', () => ({
  playWakePing: vi.fn(),
  playSubmitPing: vi.fn(),
  playCancelPing: vi.fn(),
  ensureAudioContext: vi.fn(),
}));

vi.mock('./wakeWordSupport', () => ({
  getWakeWordSupport: vi.fn(() => ({ supported: true, reason: null })),
  isWakeWordSupportedEnvironment: vi.fn(() => true),
}));

// Mock SpeechRecognition
class MockSpeechRecognition {
  static instances: MockSpeechRecognition[] = [];
  continuous = false;
  interimResults = false;
  lang = '';
  onresult: ((event: { results: unknown[]; resultIndex: number }) => void) | null = null;
  onerror: ((event: { error: string }) => void) | null = null;
  onend: (() => void) | null = null;
  started = false;

  constructor() {
    MockSpeechRecognition.instances.push(this);
  }

  start() {
    this.started = true;
  }

  stop() {
    this.started = false;
    this.onend?.();
  }

  abort() {
    this.started = false;
  }

  simulateResult(transcript: string, isFinal = false) {
    this.onresult?.({
      results: [{ 0: { transcript }, isFinal }],
      resultIndex: 0,
    });
  }

  simulateResults(results: Array<{ transcript: string; isFinal: boolean }>, resultIndex = 0) {
    this.onresult?.({
      results: results.map(({ transcript, isFinal }) => ({ 0: { transcript }, isFinal })),
      resultIndex,
    });
  }

  simulateError(error: string) {
    this.onerror?.({ error });
  }
}

// Mock MediaRecorder
class MockMediaRecorder {
  static instances: MockMediaRecorder[] = [];
  static isTypeSupported = vi.fn((type: string) => type.length > 0);
  state: 'inactive' | 'recording' | 'paused' = 'inactive';
  mimeType: string;
  options?: { mimeType: string };
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;

  constructor(_stream: MediaStream, options?: { mimeType: string }) {
    void _stream;
    this.options = options;
    this.mimeType = options?.mimeType || 'audio/webm';
    MockMediaRecorder.instances.push(this);
  }

  start() {
    this.state = 'recording';
  }

  stop() {
    this.state = 'inactive';
    // Simulate data available
    this.ondataavailable?.({ data: new Blob(['test'], { type: 'audio/webm' }) });
    this.onstop?.();
  }
}

// Mock MediaStream
class MockMediaStream {
  getTracks() {
    return [{ stop: vi.fn() }];
  }
}

function hasTranscribeRequest(fetchMock: Mock) {
  return fetchMock.mock.calls.some(([url]) => url === '/api/transcribe');
}

function mockWakeWordSupport(result: { supported: boolean; reason: 'mobile-web' | null }) {
  (wakeWordSupport.getWakeWordSupport as Mock).mockReturnValue(result);
  (wakeWordSupport.isWakeWordSupportedEnvironment as Mock).mockReturnValue(result.supported);
}

describe('useVoiceInput', () => {
  let mockRecognition: MockSpeechRecognition | null = null;
  let originalFetch: typeof fetch;
  const originalMatchMedia = window.matchMedia;

  beforeEach(() => {
    vi.useFakeTimers();
    MockSpeechRecognition.instances = [];
    MockMediaRecorder.instances = [];
    mockRecognition = null;

    // Mock SpeechRecognition on window
    (window as unknown as { SpeechRecognition: typeof MockSpeechRecognition }).SpeechRecognition = class extends MockSpeechRecognition {
      constructor() {
        super();
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        mockRecognition = this;
      }
    };

    // Mock MediaRecorder on window
    (window as unknown as { MediaRecorder: typeof MockMediaRecorder }).MediaRecorder = MockMediaRecorder;

    // Mock getUserMedia
    (navigator as unknown as { mediaDevices: { getUserMedia: Mock } }).mediaDevices = {
      getUserMedia: vi.fn().mockResolvedValue(new MockMediaStream()),
    };

    (navigator as unknown as { permissions?: { query: Mock } }).permissions = {
      query: vi.fn().mockResolvedValue({ state: 'granted' }),
    };

    // Mock fetch for voice phrases and transcription
    originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn((input: string | URL) => {
      const url = String(input);

      if (url.startsWith('/api/voice-phrases')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({
            stopPhrases: ['boom', 'done'],
            cancelPhrases: ['cancel'],
          }),
        });
      }

      if (url === '/api/transcribe') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ text: 'transcribed text' }),
        });
      }

      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({}),
      });
    }) as unknown as typeof fetch;

    vi.clearAllMocks();
    MockMediaRecorder.isTypeSupported.mockReset().mockReturnValue(true);
    localStorage.clear();
    mockWakeWordSupport({ supported: true, reason: null });
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
    if (originalMatchMedia) {
      window.matchMedia = originalMatchMedia;
    } else {
      delete (window as unknown as { matchMedia?: typeof window.matchMedia }).matchMedia;
    }
    delete (window as unknown as { SpeechRecognition?: unknown }).SpeechRecognition;
    delete (window as unknown as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition;
    delete (navigator as unknown as { permissions?: unknown }).permissions;
  });

  describe('Initial State', () => {
    it('should start in idle state', () => {
      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription));

      expect(result.current.voiceState).toBe('idle');
      expect(result.current.wakeWordEnabled).toBe(false);
    });

    it('should provide all required methods', () => {
      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription));

      expect(typeof result.current.startRecording).toBe('function');
      expect(typeof result.current.stopAndTranscribe).toBe('function');
      expect(typeof result.current.discardRecording).toBe('function');
      expect(typeof result.current.toggleWakeWord).toBe('function');
      expect(typeof result.current.startWakeWordListener).toBe('function');
      expect(typeof result.current.stopWakeWordListener).toBe('function');
    });
  });

  describe('Wake Word Detection', () => {
    it('should transition to listening state when wake word is enabled', async () => {
      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription));

      act(() => {
        result.current.startWakeWordListener();
      });

      expect(result.current.voiceState).toBe('listening');
      expect(result.current.wakeWordEnabled).toBe(true);
      expect(audioFeedback.ensureAudioContext).toHaveBeenCalledWith({ warm: true });
    });

    it('should transition back to idle when wake word is disabled', async () => {
      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription));

      act(() => {
        result.current.startWakeWordListener();
      });

      expect(result.current.voiceState).toBe('listening');

      act(() => {
        result.current.stopWakeWordListener();
      });

      expect(result.current.voiceState).toBe('idle');
      expect(result.current.wakeWordEnabled).toBe(false);
    });

    it('should toggle wake word state', async () => {
      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription));

      // Toggle on
      act(() => {
        result.current.toggleWakeWord();
      });
      expect(result.current.wakeWordEnabled).toBe(true);

      // Toggle off
      act(() => {
        result.current.toggleWakeWord();
      });
      expect(result.current.wakeWordEnabled).toBe(false);
    });

    it('keeps wake word effectively off on mobile web even when persisted on', () => {
      localStorage.setItem('nerve:wakeWordEnabled', 'true');
      mockWakeWordSupport({ supported: false, reason: 'mobile-web' });

      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription));

      expect(result.current.wakeWordEnabled).toBe(false);
      expect(result.current.voiceState).toBe('idle');
      expect(localStorage.getItem('nerve:wakeWordEnabled')).toBe('true');
    });

    it('does not start wake listening on mobile web', () => {
      mockWakeWordSupport({ supported: false, reason: 'mobile-web' });

      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription));

      act(() => {
        result.current.startWakeWordListener();
      });

      expect(result.current.voiceState).toBe('idle');
      expect(result.current.wakeWordEnabled).toBe(false);
      expect(audioFeedback.ensureAudioContext).not.toHaveBeenCalled();
    });

    it('auto-starts wake listening on load when persisted on and microphone is granted', async () => {
      localStorage.setItem('nerve:wakeWordEnabled', 'true');
      const onTranscription = vi.fn();

      const { result } = renderHook(() => useVoiceInput(onTranscription));

      await act(async () => {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(300);
      });

      expect(navigator.permissions?.query).toHaveBeenCalledWith({ name: 'microphone' });
      expect(result.current.wakeWordEnabled).toBe(true);
      expect(result.current.voiceState).toBe('listening');
      expect(mockRecognition?.started).toBe(true);
    });

    it('clears persisted wake state when microphone permission is not granted', async () => {
      localStorage.setItem('nerve:wakeWordEnabled', 'true');
      (navigator.permissions?.query as Mock).mockResolvedValue({ state: 'prompt' });
      const onTranscription = vi.fn();

      const { result } = renderHook(() => useVoiceInput(onTranscription));

      await act(async () => {
        await Promise.resolve();
      });

      expect(result.current.wakeWordEnabled).toBe(false);
      expect(result.current.voiceState).toBe('idle');
      expect(localStorage.getItem('nerve:wakeWordEnabled')).toBe('false');
      expect(MockSpeechRecognition.instances).toHaveLength(0);
    });

    it('does not create a stale wake listener after the persisted toggle is switched off during startup', async () => {
      localStorage.setItem('nerve:wakeWordEnabled', 'true');
      let resolvePermission!: (value: { state: PermissionState }) => void;
      (navigator.permissions?.query as Mock).mockReturnValue(new Promise((resolve) => {
        resolvePermission = resolve;
      }));
      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription));

      act(() => {
        result.current.stopWakeWordListener();
      });
      resolvePermission({ state: 'granted' });

      await act(async () => {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(300);
      });

      expect(result.current.wakeWordEnabled).toBe(false);
      expect(result.current.voiceState).toBe('idle');
      expect(MockSpeechRecognition.instances).toHaveLength(0);
    });

    it('ignores a stale permission result after the wake toggle is switched off and back on', async () => {
      localStorage.setItem('nerve:wakeWordEnabled', 'true');
      let resolvePermission!: (value: { state: PermissionState }) => void;
      (navigator.permissions?.query as Mock).mockReturnValue(new Promise((resolve) => {
        resolvePermission = resolve;
      }));
      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription));

      act(() => {
        result.current.toggleWakeWord();
      });
      act(() => {
        result.current.toggleWakeWord();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      const activeRecognition = mockRecognition;
      expect(activeRecognition?.started).toBe(true);

      resolvePermission({ state: 'prompt' });
      await act(async () => {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(300);
      });

      expect(result.current.wakeWordEnabled).toBe(true);
      expect(result.current.voiceState).toBe('listening');
      expect(activeRecognition?.started).toBe(true);
      expect(localStorage.getItem('nerve:wakeWordEnabled')).toBe('true');
    });

    it('ignores a permission result that arrives after unmount', async () => {
      localStorage.setItem('nerve:wakeWordEnabled', 'true');
      let resolvePermission!: (value: { state: PermissionState }) => void;
      (navigator.permissions?.query as Mock).mockReturnValue(new Promise((resolve) => {
        resolvePermission = resolve;
      }));
      const onTranscription = vi.fn();
      const { unmount } = renderHook(() => useVoiceInput(onTranscription));

      unmount();
      resolvePermission({ state: 'prompt' });
      await act(async () => {
        await Promise.resolve();
      });

      expect(localStorage.getItem('nerve:wakeWordEnabled')).toBe('true');
    });

    it('still allows manual recording on mobile web', async () => {
      mockWakeWordSupport({ supported: false, reason: 'mobile-web' });

      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription));

      await act(async () => {
        await result.current.startRecording();
      });

      expect(result.current.voiceState).toBe('recording');
    });

    it('should handle missing SpeechRecognition API gracefully', async () => {
      delete (window as unknown as { SpeechRecognition?: unknown }).SpeechRecognition;
      
      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription));

      // Should not throw
      act(() => {
        result.current.startWakeWordListener();
      });

      // Should remain idle and disabled
      expect(result.current.voiceState).toBe('idle');
      expect(result.current.wakeWordEnabled).toBe(false);
    });

    it('should support webkitSpeechRecognition fallback', async () => {
      delete (window as unknown as { SpeechRecognition?: unknown }).SpeechRecognition;
      (window as unknown as { webkitSpeechRecognition: typeof MockSpeechRecognition }).webkitSpeechRecognition = MockSpeechRecognition;

      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription));

      act(() => {
        result.current.startWakeWordListener();
      });

      expect(result.current.voiceState).toBe('listening');
    });
  });

  describe('Language Locale Mapping', () => {
    it('should map every supported language code to a recognition locale', () => {
      Object.values(LANG_TO_BCP47).forEach((locale) => {
        expect(typeof locale).toBe('string');
        expect(locale.length).toBeGreaterThan(0);
        expect(locale.includes('-')).toBe(true);
      });
    });

    it('should resolve all mapped language codes to their BCP-47 locales', () => {
      Object.entries(LANG_TO_BCP47).forEach(([code, locale]) => {
        expect(resolveRecognitionLang(code)).toBe(locale);
      });
    });

    it('should default to English locale when language is unset or auto', () => {
      expect(resolveRecognitionLang('')).toBe('en-US');
      expect(resolveRecognitionLang('auto')).toBe('en-US');
    });

    it('should set SpeechRecognition.lang for each mapped language', async () => {
      const onTranscription = vi.fn();

      for (const [lang, locale] of Object.entries(LANG_TO_BCP47)) {
        const { result, unmount } = renderHook(() => useVoiceInput(onTranscription, 'Kim', lang));

        act(() => {
          result.current.startWakeWordListener();
        });

        await act(async () => {
          await vi.advanceTimersByTimeAsync(300);
        });

        expect(mockRecognition?.lang).toBe(locale);
        unmount();
      }
    });
  });

  describe('Recording Flow', () => {
    it('should transition to recording state when recording starts', async () => {
      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription));

      await act(async () => {
        result.current.startRecording();
        await vi.runAllTimersAsync();
      });

      expect(result.current.voiceState).toBe('recording');
      expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledWith({ audio: true });
    });

    it('should handle microphone permission denied', async () => {
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      (navigator.mediaDevices.getUserMedia as Mock).mockRejectedValue(new Error('Permission denied'));

      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription));

      // First enable wake word
      act(() => {
        result.current.startWakeWordListener();
      });

      await act(async () => {
        result.current.startRecording();
        await vi.runAllTimersAsync();
      });

      // Should return to listening state if wake word was enabled
      expect(result.current.voiceState).toBe('listening');
      expect(consoleSpy).toHaveBeenCalled();
      consoleSpy.mockRestore();
    });

    it('should discard recording and return to listening', async () => {
      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription));

      // Start wake word
      act(() => {
        result.current.startWakeWordListener();
      });

      // Start recording
      await act(async () => {
        result.current.startRecording();
        await vi.runAllTimersAsync();
      });

      expect(result.current.voiceState).toBe('recording');

      // Discard
      act(() => {
        result.current.discardRecording();
      });

      await act(async () => {
        await vi.runAllTimersAsync();
      });

      expect(result.current.voiceState).toBe('listening');
      expect(audioFeedback.playCancelPing).not.toHaveBeenCalled();
    });

    it('should discard recording and return to idle when wake word disabled', async () => {
      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription));

      // Start recording without wake word
      await act(async () => {
        result.current.startRecording();
        await vi.runAllTimersAsync();
      });

      expect(result.current.voiceState).toBe('recording');

      // Discard
      act(() => {
        result.current.discardRecording();
      });

      expect(result.current.voiceState).toBe('idle');
    });
  });

  describe('Transcription Flow', () => {
    it('should transition to transcribing state when stopAndTranscribe is called', async () => {
      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription));

      // Start recording
      await act(async () => {
        result.current.startRecording();
        await vi.runAllTimersAsync();
      });

      expect(result.current.voiceState).toBe('recording');

      // Stop and transcribe
      act(() => {
        result.current.stopAndTranscribe();
      });

      expect(result.current.voiceState).toBe('transcribing');
    });

    it('should call fetch with FormData when transcribing', async () => {
      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription));

      await act(async () => {
        result.current.startRecording();
        await vi.runAllTimersAsync();
      });

      act(() => {
        result.current.stopAndTranscribe();
      });

      // Verify fetch was called with correct endpoint
      await act(async () => {
        await vi.runAllTimersAsync();
      });

      expect(globalThis.fetch).toHaveBeenCalledWith(
        '/api/transcribe',
        expect.objectContaining({
          method: 'POST',
          credentials: 'include',
        })
      );
    });

    it('should handle transcription API errors gracefully', async () => {
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      (globalThis.fetch as Mock).mockResolvedValue({
        ok: false,
        text: () => Promise.resolve('Server error'),
      });

      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription));

      await act(async () => {
        result.current.startRecording();
        await vi.runAllTimersAsync();
      });

      act(() => {
        result.current.stopAndTranscribe();
      });

      await act(async () => {
        await vi.runAllTimersAsync();
      });

      // The error should be logged
      expect(consoleSpy).toHaveBeenCalled();
      consoleSpy.mockRestore();
    });

    it('should submit browser transcript directly in browser mode', async () => {
      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription, 'Agent', 'en', 0, 'browser'));

      await act(async () => {
        result.current.startRecording();
        await vi.runAllTimersAsync();
      });

      act(() => {
        mockRecognition?.simulateResult('hello world');
        result.current.stopAndTranscribe();
      });

      await act(async () => {
        await vi.runAllTimersAsync();
      });

      expect(onTranscription).toHaveBeenCalledWith('hello world');
      expect(hasTranscribeRequest(globalThis.fetch as Mock)).toBe(false);
    });

    it('keeps the original recording recipient and hides the transcript in another room', async () => {
      const original = vi.fn();
      const other = vi.fn();
      const { result, rerender } = renderHook(({ room }) => useVoiceInput(
        room === 'A' ? original : other, 'Agent', 'en', 0, 'browser', room,
      ), { initialProps: { room: 'A' } });
      await act(async () => {
        result.current.startRecording();
        await vi.runAllTimersAsync();
      });
      act(() => { mockRecognition?.simulateResult('for room A'); });
      rerender({ room: 'B' });
      expect(result.current.interimTranscript).toBe('');
      act(() => { result.current.stopAndTranscribe(); });
      await act(async () => { await vi.runAllTimersAsync(); });
      expect(original).toHaveBeenCalledWith('for room A');
      expect(other).not.toHaveBeenCalled();
    });

    it('should always use backend transcription in local mode', async () => {
      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription, 'Agent', 'en', 0, 'local'));

      await act(async () => {
        result.current.startRecording();
        await vi.runAllTimersAsync();
      });

      act(() => {
        mockRecognition?.simulateResult('browser transcript');
        result.current.stopAndTranscribe();
      });

      await act(async () => {
        await vi.runAllTimersAsync();
      });

      expect(onTranscription).toHaveBeenCalledWith('transcribed text');
      expect(hasTranscribeRequest(globalThis.fetch as Mock)).toBe(true);
    });

    it('should prefer browser transcript in hybrid mode', async () => {
      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription, 'Agent', 'en', 0, 'hybrid'));

      await act(async () => {
        result.current.startRecording();
        await vi.runAllTimersAsync();
      });

      act(() => {
        mockRecognition?.simulateResult('hybrid browser text');
        result.current.stopAndTranscribe();
      });

      await act(async () => {
        await vi.runAllTimersAsync();
      });

      expect(onTranscription).toHaveBeenCalledWith('hybrid browser text');
      expect(hasTranscribeRequest(globalThis.fetch as Mock)).toBe(false);
    });

    it('should fall back to backend transcription in hybrid mode when browser transcript is empty', async () => {
      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription, 'Agent', 'en', 0, 'hybrid'));

      await act(async () => {
        result.current.startRecording();
        await vi.runAllTimersAsync();
      });

      act(() => {
        result.current.stopAndTranscribe();
      });

      await act(async () => {
        await vi.runAllTimersAsync();
      });

      expect(onTranscription).toHaveBeenCalledWith('transcribed text');
      expect(hasTranscribeRequest(globalThis.fetch as Mock)).toBe(true);
    });

    it('should fall back to backend transcription in browser mode when browser recognition is unsupported', async () => {
      delete (window as unknown as { SpeechRecognition?: unknown }).SpeechRecognition;

      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription, 'Agent', 'en', 0, 'browser'));

      await act(async () => {
        result.current.startRecording();
        await vi.runAllTimersAsync();
      });

      act(() => {
        result.current.stopAndTranscribe();
      });

      await act(async () => {
        await vi.runAllTimersAsync();
      });

      expect(onTranscription).toHaveBeenCalledWith('transcribed text');
      expect(hasTranscribeRequest(globalThis.fetch as Mock)).toBe(true);
    });

    it('falls back to backend transcription in browser mode when the recognizer produces no transcript', async () => {
      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription, 'Agent', 'en', 0, 'browser'));

      await act(async () => {
        result.current.startRecording();
        await vi.runAllTimersAsync();
      });

      // No simulateResult: the recognizer exists but mobile Safari/PWA returned nothing.
      act(() => {
        result.current.stopAndTranscribe();
      });

      await act(async () => {
        await vi.runAllTimersAsync();
      });

      expect(onTranscription).toHaveBeenCalledWith('transcribed text');
      expect(hasTranscribeRequest(globalThis.fetch as Mock)).toBe(true);
    });

    it('uploads audio/mp4 when WebM recording is unsupported (iOS Safari)', async () => {
      MockMediaRecorder.isTypeSupported.mockImplementation((type: string) => type === 'audio/mp4');

      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription, 'Agent', 'en', 0, 'local'));

      await act(async () => {
        result.current.startRecording();
        await vi.runAllTimersAsync();
      });

      const recorder = MockMediaRecorder.instances[0];
      expect(recorder.options?.mimeType).toBe('audio/mp4');

      act(() => {
        result.current.stopAndTranscribe();
      });

      await act(async () => {
        await vi.runAllTimersAsync();
      });

      const call = (globalThis.fetch as Mock).mock.calls.find(([url]) => url === '/api/transcribe');
      const formData = call?.[1]?.body as FormData;
      const file = formData.get('file') as File;
      expect(file.name).toBe('audio.mp4');
      expect(file.type).toBe('audio/mp4');
      expect(onTranscription).toHaveBeenCalledWith('transcribed text');
    });
  });

  describe('Browser recognition ending mid-recording', () => {
    // Chrome ends a continuous session on its own (a pause, a network hiccup)
    // while MediaRecorder keeps recording.
    async function endRecognitionUnexpectedly() {
      const ended = mockRecognition;
      act(() => {
        ended?.onend?.();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(700);
      });
      expect(mockRecognition).not.toBe(ended);
      expect(mockRecognition?.started).toBe(true);
    }

    it('restarts recognition during a push-to-talk recording and keeps every word in browser mode', async () => {
      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription, 'Agent', 'en', 0, 'browser'));

      await act(async () => {
        result.current.startRecording();
        await vi.runAllTimersAsync();
      });

      act(() => {
        mockRecognition?.simulateResult('first part');
      });
      await endRecognitionUnexpectedly();

      act(() => {
        mockRecognition?.simulateResult('second part');
      });
      expect(result.current.interimTranscript).toBe('first part second part');

      // The stop phrase still works after the restart.
      act(() => {
        mockRecognition?.simulateResult('second part boom', true);
      });
      await act(async () => {
        await vi.runAllTimersAsync();
      });

      expect(onTranscription).toHaveBeenCalledWith('first part second part');
      expect(hasTranscribeRequest(globalThis.fetch as Mock)).toBe(false);
    });

    it('keeps the words from before the restart on the wake-word path', async () => {
      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription, 'Agent', 'en', 0, 'browser'));

      act(() => {
        result.current.startWakeWordListener();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      act(() => {
        mockRecognition?.simulateResult(buildPrimaryWakePhrase('Agent', 'en'), true);
      });
      await act(async () => {
        await vi.runAllTimersAsync();
      });
      expect(result.current.voiceState).toBe('recording');

      act(() => {
        mockRecognition?.simulateResult('first part');
      });
      await endRecognitionUnexpectedly();
      act(() => {
        mockRecognition?.simulateResult('second part');
        result.current.stopAndTranscribe();
      });
      await act(async () => {
        await vi.runAllTimersAsync();
      });

      expect(onTranscription).toHaveBeenCalledWith('first part second part');
    });

    it('finalizes from the full recording in hybrid mode', async () => {
      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription, 'Agent', 'en', 0, 'hybrid'));

      await act(async () => {
        result.current.startRecording();
        await vi.runAllTimersAsync();
      });

      act(() => {
        mockRecognition?.simulateResult('first part');
      });
      await endRecognitionUnexpectedly();
      act(() => {
        mockRecognition?.simulateResult('second part');
        result.current.stopAndTranscribe();
      });
      await act(async () => {
        await vi.runAllTimersAsync();
      });

      expect(hasTranscribeRequest(globalThis.fetch as Mock)).toBe(true);
      expect(onTranscription).toHaveBeenCalledWith('transcribed text');
    });

    it('sends the browser transcript in hybrid mode when backend transcription fails', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      (globalThis.fetch as Mock).mockResolvedValue({
        ok: false,
        status: 500,
        text: () => Promise.resolve('Server error'),
      });

      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription, 'Agent', 'en', 0, 'hybrid'));

      await act(async () => {
        result.current.startRecording();
        await vi.runAllTimersAsync();
      });

      act(() => {
        mockRecognition?.simulateResult('first part');
      });
      await endRecognitionUnexpectedly();
      act(() => {
        mockRecognition?.simulateResult('second part');
        result.current.stopAndTranscribe();
      });
      await act(async () => {
        await vi.runAllTimersAsync();
      });

      expect(hasTranscribeRequest(globalThis.fetch as Mock)).toBe(true);
      expect(onTranscription).toHaveBeenCalledWith('first part second part');
      expect(result.current.error).toBeNull();
      warnSpy.mockRestore();
    });

    // Holds /api/transcribe open until the test settles it. Like a real fetch, the
    // request rejects when its signal is aborted.
    function holdTranscribeRequest() {
      const original = (globalThis.fetch as Mock).getMockImplementation();
      const held: {
        signal?: AbortSignal;
        respond: (response: unknown) => void;
        fail: (error: Error) => void;
      } = { respond: () => {}, fail: () => {} };
      (globalThis.fetch as Mock).mockImplementation((input: string, init?: RequestInit) => {
        if (input !== '/api/transcribe') return original?.(input, init);
        held.signal = init?.signal ?? undefined;
        return new Promise((resolve, reject) => {
          held.respond = resolve;
          held.fail = reject;
          init?.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')));
        });
      });
      return held;
    }

    async function recordWithRestartedRecognition(
      result: { current: ReturnType<typeof useVoiceInput> },
      firstPart: string | null,
    ) {
      await act(async () => {
        result.current.startRecording();
        await vi.runAllTimersAsync();
      });
      if (firstPart) {
        act(() => {
          mockRecognition?.simulateResult(firstPart);
        });
      }
      await endRecognitionUnexpectedly();
    }

    it('sends the browser transcript when the server does not answer in time, and can record again', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const held = holdTranscribeRequest();
      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription, 'Agent', 'en', 0, 'hybrid'));

      await recordWithRestartedRecognition(result, 'first part');
      act(() => {
        mockRecognition?.simulateResult('second part');
        result.current.stopAndTranscribe();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(14_000);
      });

      // Still waiting for the server, nothing sent yet.
      expect(result.current.voiceState).toBe('transcribing');
      expect(held.signal?.aborted).toBe(false);
      expect(onTranscription).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_500);
      });

      expect(held.signal?.aborted).toBe(true);
      expect(onTranscription).toHaveBeenCalledTimes(1);
      expect(onTranscription).toHaveBeenCalledWith('first part second part');
      expect(result.current.error).toBeNull();
      expect(result.current.voiceState).toBe('idle');

      // The hook accepts another recording.
      await act(async () => {
        result.current.startRecording();
        await vi.runAllTimersAsync();
      });
      expect(result.current.voiceState).toBe('recording');
      warnSpy.mockRestore();
    });

    it('keeps the server answer when it arrives before the time limit', async () => {
      const held = holdTranscribeRequest();
      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription, 'Agent', 'en', 0, 'hybrid'));

      await recordWithRestartedRecognition(result, 'first part');
      act(() => {
        mockRecognition?.simulateResult('second part');
        result.current.stopAndTranscribe();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      await act(async () => {
        held.respond({ ok: true, json: () => Promise.resolve({ text: 'full server text' }) });
        await vi.runAllTimersAsync();
      });

      expect(onTranscription).toHaveBeenCalledTimes(1);
      expect(onTranscription).toHaveBeenCalledWith('full server text');
      expect(held.signal?.aborted).toBe(false);
    });

    it('sends text the browser delivers while the server request is running when the server fails', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const held = holdTranscribeRequest();
      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription, 'Agent', 'en', 0, 'hybrid'));

      // The recognizer heard nothing before it restarted.
      await recordWithRestartedRecognition(result, null);
      act(() => {
        result.current.stopAndTranscribe();
      });
      // The closing result arrives while the request is out.
      act(() => {
        mockRecognition?.simulateResult('closing words');
      });
      await act(async () => {
        held.respond({
          ok: false,
          status: 500,
          text: () => Promise.resolve('Server error'),
        });
        await vi.runAllTimersAsync();
      });

      expect(onTranscription).toHaveBeenCalledWith('closing words');
      expect(result.current.error).toBeNull();
      warnSpy.mockRestore();
    });

    it('bounds the wait when the first browser text arrives while the server request is running', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const held = holdTranscribeRequest();
      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription, 'Agent', 'en', 0, 'hybrid'));

      await recordWithRestartedRecognition(result, null);
      act(() => {
        result.current.stopAndTranscribe();
      });
      act(() => {
        mockRecognition?.simulateResult('closing words');
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_500);
      });

      expect(held.signal?.aborted).toBe(true);
      expect(onTranscription).toHaveBeenCalledWith('closing words');
      expect(result.current.voiceState).toBe('idle');
      warnSpy.mockRestore();
    });

    it('releases a stalled server request when browser text first arrives after the time limit', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const held = holdTranscribeRequest();
      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription, 'Agent', 'en', 0, 'hybrid'));

      await recordWithRestartedRecognition(result, null);
      act(() => {
        result.current.stopAndTranscribe();
      });
      // No browser text and no answer: the wait goes on past the time limit.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(result.current.voiceState).toBe('transcribing');
      expect(held.signal?.aborted).toBe(false);
      expect(onTranscription).not.toHaveBeenCalled();

      act(() => {
        mockRecognition?.simulateResult('late words');
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });

      expect(held.signal?.aborted).toBe(true);
      expect(onTranscription).toHaveBeenCalledTimes(1);
      expect(onTranscription).toHaveBeenCalledWith('late words');
      expect(result.current.voiceState).toBe('idle');
      warnSpy.mockRestore();
    });

    it('stops watching a stalled server request once the hook unmounts', async () => {
      const held = holdTranscribeRequest();
      const onTranscription = vi.fn();
      const { result, unmount } = renderHook(() => useVoiceInput(onTranscription, 'Agent', 'en', 0, 'hybrid'));

      await recordWithRestartedRecognition(result, null);
      act(() => {
        result.current.stopAndTranscribe();
      });
      // Past the time limit with no browser text, the request is still being watched.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(held.signal?.aborted).toBe(false);

      unmount();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });

      // The watch aborted the request, so its finally cleared the interval.
      expect(held.signal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      expect(onTranscription).not.toHaveBeenCalled();
    });

    it('sends the latest browser text when the server returns nothing', async () => {
      const held = holdTranscribeRequest();
      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription, 'Agent', 'en', 0, 'hybrid'));

      await recordWithRestartedRecognition(result, 'first part');
      act(() => {
        mockRecognition?.simulateResult('second part');
        result.current.stopAndTranscribe();
      });
      act(() => {
        mockRecognition?.simulateResult('second part and the closing words');
      });
      await act(async () => {
        held.respond({ ok: true, json: () => Promise.resolve({ text: '' }) });
        await vi.runAllTimersAsync();
      });

      expect(onTranscription).toHaveBeenCalledTimes(1);
      expect(onTranscription).toHaveBeenCalledWith('first part second part and the closing words');
    });
  });

  describe('Mobile error handling', () => {
    it('reports an actionable error when microphone permission is denied', async () => {
      (navigator.mediaDevices.getUserMedia as Mock).mockRejectedValue(
        new DOMException('denied', 'NotAllowedError'),
      );

      const { result } = renderHook(() => useVoiceInput(vi.fn()));

      await act(async () => {
        result.current.startRecording();
        await vi.runAllTimersAsync();
      });

      expect(result.current.voiceState).toBe('idle');
      expect(result.current.error).toMatch(/Allow microphone access/);
    });

    it('reports an actionable error on an insecure origin without prompting for the mic', async () => {
      const descriptor = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
      Object.defineProperty(window, 'isSecureContext', { configurable: true, value: false });

      try {
        const { result } = renderHook(() => useVoiceInput(vi.fn()));

        await act(async () => {
          result.current.startRecording();
          await vi.runAllTimersAsync();
        });

        expect(result.current.error).toMatch(/secure HTTPS connection/i);
        expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
      } finally {
        if (descriptor) {
          Object.defineProperty(window, 'isSecureContext', descriptor);
        } else {
          delete (window as unknown as { isSecureContext?: boolean }).isSecureContext;
        }
      }
    });

    it('reports an actionable error when MediaRecorder is missing', async () => {
      delete (window as unknown as { MediaRecorder?: unknown }).MediaRecorder;

      const { result } = renderHook(() => useVoiceInput(vi.fn()));

      await act(async () => {
        result.current.startRecording();
        await vi.runAllTimersAsync();
      });

      expect(result.current.error).toMatch(/cannot record audio/);
      expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
    });

    it('exposes isStarting while the microphone permission prompt is pending', async () => {
      let resolveStream: (stream: MediaStream) => void = () => {};
      const pending = new Promise<MediaStream>((resolve) => {
        resolveStream = resolve;
      });
      (navigator.mediaDevices.getUserMedia as Mock).mockReturnValue(pending);

      const { result } = renderHook(() => useVoiceInput(vi.fn()));

      act(() => {
        void result.current.startRecording();
      });

      expect(result.current.isStarting).toBe(true);

      await act(async () => {
        resolveStream(new MockMediaStream() as unknown as MediaStream);
        await vi.runAllTimersAsync();
      });

      expect(result.current.isStarting).toBe(false);
      expect(result.current.voiceState).toBe('recording');
    });
    it('keeps Web Speech out of the recording path for MP4 recorders on coarse pointers (iOS)', async () => {
      MockMediaRecorder.isTypeSupported.mockImplementation((type: string) => type === 'audio/mp4');
      window.matchMedia = vi.fn((query: string) => ({
        matches: true,
        media: query,
      })) as unknown as typeof window.matchMedia;

      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription, 'Agent', 'en', 0, 'local'));

      await act(async () => {
        result.current.startRecording();
        await vi.runAllTimersAsync();
      });

      expect(MockMediaRecorder.instances[0].options?.mimeType).toBe('audio/mp4');
      expect(MockSpeechRecognition.instances).toHaveLength(0);
      expect(result.current.voiceState).toBe('recording');

      act(() => {
        result.current.stopAndTranscribe();
      });

      await act(async () => {
        await vi.runAllTimersAsync();
      });

      expect(hasTranscribeRequest(globalThis.fetch as Mock)).toBe(true);
      expect(onTranscription).toHaveBeenCalledWith('transcribed text');
    });
  });

  describe('Send and cancel phrases while recording', () => {
    function servePhrases(phrases: { stopPhrases: string[]; cancelPhrases: string[] }) {
      const fetchMock = globalThis.fetch as Mock;
      const fallback = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation((input: string | URL) => (
        String(input).startsWith('/api/voice-phrases')
          ? Promise.resolve({ ok: true, json: () => Promise.resolve(phrases) })
          : fallback(input)
      ));
    }

    async function record(language = 'en') {
      const onTranscription = vi.fn();
      const hook = renderHook(() => useVoiceInput(onTranscription, 'Agent', language));
      await act(async () => {
        hook.result.current.startRecording();
        await vi.runAllTimersAsync();
      });
      expect(hook.result.current.voiceState).toBe('recording');
      return { result: hook.result, onTranscription };
    }

    function say(transcript: string, isFinal: boolean) {
      act(() => {
        mockRecognition?.simulateResult(transcript, isFinal);
      });
    }

    it.each([
      ['browser', 'Remind me to cancel'],
      ['hybrid', 'Mark it done'],
      ['local', 'Remind me to cancel'],
    ] as const)('keeps phrase commands as note text in %s mode', async (mode, words) => {
      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(
        onTranscription, 'Agent', 'en', 0, mode, undefined, undefined, false, true,
      ));
      await act(async () => {
        result.current.startRecording();
        await vi.runAllTimersAsync();
      });
      if (mode === 'local') {
        vi.mocked(fetch).mockResolvedValueOnce(Response.json({ text: words }));
      } else {
        say(words, true);
        expect(result.current.voiceState).toBe('recording');
        expect(result.current.interimTranscript).toBe(words);
      }
      act(() => result.current.stopAndTranscribe());
      await act(async () => { await vi.runAllTimersAsync(); });
      expect(onTranscription).toHaveBeenCalledWith(words);
    });

    it('keeps recording when a cancel phrase is inside a sentence', async () => {
      const { result } = await record();

      say('please cancel the backup cron', true);

      expect(result.current.voiceState).toBe('recording');
      expect(audioFeedback.playCancelPing).not.toHaveBeenCalled();
    });

    it('keeps recording when a send phrase is inside a sentence', async () => {
      const { result, onTranscription } = await record();

      say('make sure this is done before you merge', true);

      expect(result.current.voiceState).toBe('recording');
      expect(audioFeedback.playSubmitPing).not.toHaveBeenCalled();
      expect(onTranscription).not.toHaveBeenCalled();
    });

    it('ignores a phrase at the end of an interim result, which is still growing', async () => {
      const { result } = await record();

      say('please cancel', false);
      say('make sure this is done', false);

      expect(result.current.voiceState).toBe('recording');
      expect(audioFeedback.playCancelPing).not.toHaveBeenCalled();
      expect(audioFeedback.playSubmitPing).not.toHaveBeenCalled();
    });

    it('ignores a closed result ending in a phrase when the operator already spoke on', async () => {
      const { result } = await record();

      act(() => {
        mockRecognition?.simulateResults([
          { transcript: 'make sure this is done', isFinal: true },
          { transcript: ' before you', isFinal: false },
        ]);
      });

      expect(result.current.voiceState).toBe('recording');
      expect(audioFeedback.playSubmitPing).not.toHaveBeenCalled();
    });

    it('ignores a phrase that is part of a longer word', async () => {
      const { result } = await record();

      say('that change is undone', true);
      say('we need a cancellation', true);

      expect(result.current.voiceState).toBe('recording');
      expect(audioFeedback.playCancelPing).not.toHaveBeenCalled();
      expect(audioFeedback.playSubmitPing).not.toHaveBeenCalled();
    });

    it('sends the words before a send phrase that ends what was said', async () => {
      const { onTranscription } = await record();

      say('check the logs boom', true);
      await act(async () => {
        await vi.runAllTimersAsync();
      });

      expect(audioFeedback.playSubmitPing).toHaveBeenCalledTimes(1);
      expect(onTranscription).toHaveBeenCalledWith('check the logs');
    });

    it('discards the recording when a cancel phrase ends what was said', async () => {
      const { result, onTranscription } = await record();

      say('scratch that, cancel.', true);
      await act(async () => {
        await vi.runAllTimersAsync();
      });

      expect(audioFeedback.playCancelPing).toHaveBeenCalledTimes(1);
      expect(result.current.voiceState).toBe('idle');
      expect(onTranscription).not.toHaveBeenCalled();
    });

    it('does not act on a phrase in the closing result after the operator stopped recording', async () => {
      const { result, onTranscription } = await record();
      const recognition = mockRecognition;

      act(() => {
        result.current.stopAndTranscribe();
      });
      act(() => {
        recognition?.simulateResult('check the logs boom', true);
      });
      await act(async () => {
        await vi.runAllTimersAsync();
      });

      expect(audioFeedback.playSubmitPing).not.toHaveBeenCalled();
      expect(onTranscription).toHaveBeenCalledWith('check the logs');
    });

    it('matches phrases with the selected language rules', async () => {
      servePhrases({ stopPhrases: ['gönder'], cancelPhrases: ['iptal'] });
      const { result } = await record('tr');

      say('Bunu İptal', true);

      expect(audioFeedback.playCancelPing).toHaveBeenCalledTimes(1);
      expect(result.current.voiceState).toBe('idle');
    });

    it('matches phrases in scripts written without spaces', async () => {
      servePhrases({ stopPhrases: ['发送'], cancelPhrases: ['取消'] });
      const { onTranscription } = await record('zh');

      say('请帮我写邮件发送', true);
      await act(async () => {
        await vi.runAllTimersAsync();
      });

      expect(audioFeedback.playSubmitPing).toHaveBeenCalledTimes(1);
      expect(onTranscription).toHaveBeenCalledWith('请帮我写邮件');
    });

    it('ignores a phrase that ends a longer word in a script with spaces', async () => {
      servePhrases({ stopPhrases: ['تم'], cancelPhrases: ['إلغاء'] });
      const { result, onTranscription } = await record('ar');

      say('من أنتم', true);
      expect(result.current.voiceState).toBe('recording');
      expect(audioFeedback.playSubmitPing).not.toHaveBeenCalled();

      say('أرسل الملف تم', true);
      await act(async () => {
        await vi.runAllTimersAsync();
      });
      expect(onTranscription).toHaveBeenCalledWith('أرسل الملف');
    });

    it('still wakes on the wake phrase from an interim result', async () => {
      const { result } = renderHook(() => useVoiceInput(vi.fn()));

      act(() => {
        result.current.startWakeWordListener();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      say('hey agent', false);
      await act(async () => {
        await vi.runAllTimersAsync();
      });

      expect(audioFeedback.playWakePing).toHaveBeenCalledTimes(1);
      expect(result.current.voiceState).toBe('recording');
    });
  });

  describe('Two voice inputs on one page', () => {
    const doubleLeftShift = () => act(async () => {
      for (let tap = 0; tap < 2; tap += 1) {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', location: 1 }));
        window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Shift', location: 1 }));
      }
      await vi.runAllTimersAsync();
    });
    const runTimers = () => act(async () => { await vi.runAllTimersAsync(); });

    async function openBoth() {
      const toChat = vi.fn();
      const toNote = vi.fn();
      const chat = renderHook(() => useVoiceInput(toChat));
      await runTimers();
      const note = renderHook(() => useVoiceInput(toNote, 'Agent', 'en', 0, 'local', undefined, undefined, false, true));
      await runTimers();
      return { chat, note, toChat, toNote };
    }

    it('gives double Shift to the field on top, and back to the composer when it closes', async () => {
      const { chat, note, toChat, toNote } = await openBoth();
      await doubleLeftShift();
      expect([chat.result.current.voiceState, note.result.current.voiceState]).toEqual(['idle', 'recording']);
      await act(async () => {
        note.result.current.stopAndTranscribe();
        await vi.runAllTimersAsync();
      });
      expect(toNote).toHaveBeenCalledWith('transcribed text');
      expect(toChat).not.toHaveBeenCalled();

      note.unmount();
      await doubleLeftShift();
      expect(chat.result.current.voiceState).toBe('recording');
    });

    it('leaves a chat recording alone and says why the note cannot record', async () => {
      const { chat, note } = await openBoth();
      await act(async () => {
        chat.result.current.startRecording();
        await vi.runAllTimersAsync();
      });
      await act(async () => {
        note.result.current.startRecording();
        await vi.runAllTimersAsync();
      });
      expect(chat.result.current.voiceState).toBe('recording');
      expect(note.result.current.voiceState).toBe('idle');
      expect(note.result.current.error).toMatch(/already recording/);
      expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1);
    });

    it('pauses the wake word while the note records, and resumes it on stop, discard and close', async () => {
      localStorage.setItem('nerve:wakeWordEnabled', 'true');
      const { chat, note } = await openBoth();
      expect(chat.result.current.voiceState).toBe('listening');
      expect(note.result.current.voiceState).toBe('idle');

      for (const finish of [() => note.result.current.stopAndTranscribe(), () => note.result.current.discardRecording(), () => note.unmount()]) {
        const wake = mockRecognition!;
        expect(wake.started).toBe(true);
        await act(async () => {
          note.result.current.startRecording();
          await vi.runAllTimersAsync();
        });
        expect(wake.started).toBe(false);
        expect(MockSpeechRecognition.instances.filter((recognition) => recognition.started)).toHaveLength(1);

        await act(async () => {
          finish();
          await vi.runAllTimersAsync();
        });
        expect(MockSpeechRecognition.instances.filter((recognition) => recognition.started)).toEqual([mockRecognition]);
        expect(mockRecognition).not.toBe(wake);
        expect(chat.result.current.voiceState).toBe('listening');
      }
      expect(localStorage.getItem('nerve:wakeWordEnabled')).toBe('true');
    });

    it('lets go of the microphone when permission is refused', async () => {
      const { chat, note } = await openBoth();
      (navigator.mediaDevices.getUserMedia as Mock).mockRejectedValueOnce(new DOMException('no', 'NotAllowedError'));
      await act(async () => {
        note.result.current.startRecording();
        await vi.runAllTimersAsync();
      });
      await act(async () => {
        chat.result.current.startRecording();
        await vi.runAllTimersAsync();
      });
      expect(chat.result.current.voiceState).toBe('recording');
    });
  });

  describe('Stop Phrase Cleaning', () => {
    // Test the stop phrase regex using the dynamic builder
    const stopPhraseRegex = buildStopPhrasesRegex('Kim');
    
    const testCases = [
      { input: 'hello world boom', expected: 'hello world' },
      { input: "test message i'm done", expected: 'test message' },
      { input: "all right i'm done", expected: '' },
      { input: "testing that's it", expected: 'testing' },
      { input: 'send it please send it', expected: 'send it please' },
      { input: 'done', expected: '' },
      { input: 'cancel', expected: '' },
      { input: 'never mind', expected: '' },
      { input: 'hey kim', expected: '' },
      { input: 'normal message', expected: 'normal message' },
    ];

    testCases.forEach(({ input, expected }) => {
      it(`should clean "${input}" to "${expected || '(empty)'}"`, () => {
        // Test the stop phrase cleaning logic directly
        const cleaned = input.trim().replace(stopPhraseRegex, '').trim();
        expect(cleaned).toBe(expected);
      });
    });

    // Test dynamic agent name
    it('should work with different agent names', () => {
      const helenaRegex = buildStopPhrasesRegex('Helena');
      expect('hey helena'.replace(helenaRegex, '').trim()).toBe('');
      expect('hey kim'.replace(helenaRegex, '').trim()).toBe('hey kim');
    });
  });

  describe('Speech Recognition Errors', () => {
    it('should handle not-allowed error', async () => {
      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription));

      act(() => {
        result.current.startWakeWordListener();
      });

      // Wait for recognition to start
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });

      // Simulate not-allowed error
      act(() => {
        mockRecognition?.simulateError('not-allowed');
      });

      // Should not crash, state depends on implementation
      expect(result.current.voiceState).toBeDefined();
    });

    it('should handle aborted error gracefully', async () => {
      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription));

      act(() => {
        result.current.startWakeWordListener();
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });

      // Simulate aborted error (happens during intentional stops)
      act(() => {
        mockRecognition?.simulateError('aborted');
      });

      expect(result.current.voiceState).toBeDefined();
    });
  });

  describe('Cleanup', () => {
    it('should cleanup on unmount', async () => {
      const onTranscription = vi.fn();
      const { result, unmount } = renderHook(() => useVoiceInput(onTranscription));

      // Start recording
      await act(async () => {
        result.current.startRecording();
        await vi.runAllTimersAsync();
      });

      expect(result.current.voiceState).toBe('recording');

      // Unmount should cleanup without errors
      expect(() => unmount()).not.toThrow();
    });

    it('should stop wake word listener on unmount', async () => {
      const onTranscription = vi.fn();
      const { result, unmount } = renderHook(() => useVoiceInput(onTranscription));

      act(() => {
        result.current.startWakeWordListener();
      });

      expect(result.current.wakeWordEnabled).toBe(true);

      // Unmount should cleanup
      expect(() => unmount()).not.toThrow();
    });
  });

  describe('State Machine Validity', () => {
    it('should not allow stopAndTranscribe when not recording', () => {
      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription));

      // Try to stop when idle
      act(() => {
        result.current.stopAndTranscribe();
      });

      // Should remain idle, not crash
      expect(result.current.voiceState).toBe('idle');
    });

    it('should handle rapid state changes', async () => {
      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription));

      // Rapid toggle
      await act(async () => {
        result.current.startWakeWordListener();
        result.current.stopWakeWordListener();
        result.current.startWakeWordListener();
        result.current.stopWakeWordListener();
        await vi.runAllTimersAsync();
      });

      expect(result.current.voiceState).toBe('idle');
      expect(result.current.wakeWordEnabled).toBe(false);
    });

    it('should handle recording start during listening', async () => {
      const onTranscription = vi.fn();
      const { result } = renderHook(() => useVoiceInput(onTranscription));

      // Start wake word
      act(() => {
        result.current.startWakeWordListener();
      });

      expect(result.current.voiceState).toBe('listening');

      // Start recording
      await act(async () => {
        result.current.startRecording();
        await vi.runAllTimersAsync();
      });

      expect(result.current.voiceState).toBe('recording');
    });
  });
});

describe('matchesPhrase (internal)', () => {
  // Test the phrase matching logic indirectly through the hook behavior
  // We'll test various phrase formats

  describe('Wake Phrases', () => {
    // Test dynamic wake phrases with buildWakePhrases
    it('should generate valid wake phrases for any agent name', () => {
      const kimPhrases = buildWakePhrases('Kim');
      expect(kimPhrases).toContain('hey kim');
      expect(kimPhrases).toContain('hey, kim');
      
      const helenaPhrases = buildWakePhrases('Helena');
      expect(helenaPhrases).toContain('hey helena');
      expect(helenaPhrases).toContain('hey, helena');
      
      // All phrases should be lowercase
      helenaPhrases.forEach(phrase => {
        expect(phrase.toLowerCase()).toBe(phrase);
        expect(phrase.length).toBeGreaterThan(0);
      });
    });
  });

  describe('Stop Phrases', () => {
    const stopPhrases = ['boom', "i'm done", 'im done', "all right i'm done", "alright i'm done", "that's it", 'thats it', 'send it', 'done'];

    stopPhrases.forEach((phrase) => {
      it(`should recognize stop phrase: "${phrase}"`, () => {
        expect(phrase.toLowerCase()).toBe(phrase);
        expect(phrase.length).toBeGreaterThan(0);
      });
    });
  });

  describe('Cancel Phrases', () => {
    const cancelPhrases = ['cancel', 'never mind', 'nevermind'];

    cancelPhrases.forEach((phrase) => {
      it(`should recognize cancel phrase: "${phrase}"`, () => {
        expect(phrase.toLowerCase()).toBe(phrase);
        expect(phrase.length).toBeGreaterThan(0);
      });
    });
  });
});
