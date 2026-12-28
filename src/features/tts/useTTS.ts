import { useRef, useCallback, useEffect } from 'react';
import { ensureAudioContext } from '@/features/voice/audio-feedback';
import { isVoiceCallActive, subscribeVoiceCallActive } from '@/features/voice-call/voiceCallActive';

// ─── Audio autoplay unlock ─────────────────────────────────────────────────────
// Browsers block audio.play() until the user has interacted with the page.
// We "unlock" audio by resuming the shared AudioContext on the first user gesture,
// which whitelists the origin for subsequent programmatic playback.
function listenForAudioUnlock() {
  const events = ['click', 'touchstart', 'keydown'] as const;
  const remove = () => events.forEach(e => document.removeEventListener(e, handler, true));
  function handler() {
    ensureAudioContext();
    remove();
  }
  events.forEach(e => document.addEventListener(e, handler, true));
  return remove;
}

export type TTSProvider = 'openai' | 'replicate' | 'edge' | 'xiaomi';

/** Migrate legacy provider names to current ones. */
export function migrateTTSProvider(provider: string): TTSProvider {
  if (provider === 'qwen') return 'replicate';
  if (provider === 'openai' || provider === 'replicate' || provider === 'edge' || provider === 'xiaomi') return provider;
  return 'openai';
}

async function fetchTTS(
  text: string,
  provider: TTSProvider = 'openai',
  model?: string,
  signal?: AbortSignal,
): Promise<Blob> {
  const body: Record<string, string> = { text, provider };
  if (model) body.model = model;
  const resp = await fetch('/api/tts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify(body),
    signal,
  });
  if (!resp.ok) throw new Error(`TTS failed: ${resp.status}`);
  // Use the server's content type (audio/mpeg for MP3, audio/wav for WAV)
  const arrayBuffer = await resp.arrayBuffer();
  const ct = resp.headers.get('Content-Type') || 'audio/mpeg';
  const blob = new Blob([arrayBuffer], { type: ct });
  return blob;
}

// Keep each request short enough for speech providers that synthesize in real time.
// This is a per-request size, never a limit on the length of a spoken reply.
export const TTS_CHUNK_CHARS = 800;

export function splitTTSChunks(text: string, maxChars = TTS_CHUNK_CHARS): string[] {
  const chunks: string[] = [];
  let remaining = text.trim();
  while (remaining.length > maxChars) {
    const window = remaining.slice(0, maxChars);
    const sentence = Math.max(
      window.lastIndexOf('. '), window.lastIndexOf('! '), window.lastIndexOf('? '),
      window.lastIndexOf('.\n'), window.lastIndexOf('!\n'), window.lastIndexOf('?\n'),
    );
    const whitespace = Math.max(window.lastIndexOf(' '), window.lastIndexOf('\n'));
    const cut = sentence >= maxChars / 3 ? sentence + 1 : whitespace > 0 ? whitespace : maxChars;
    chunks.push(remaining.slice(0, cut).trim());
    remaining = remaining.slice(cut).trimStart();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

function bindMediaControls(
  getAudio: () => HTMLAudioElement | null,
  stop: () => void,
  pauseIntent: { current: boolean },
) {
  const session = navigator.mediaSession;
  if (!session?.setActionHandler || typeof MediaMetadata === 'undefined') return;

  const metadata = new MediaMetadata({ title: 'Spoken reply', artist: 'Nerve' });
  session.metadata = metadata;
  session.playbackState = 'playing';
  const actions: MediaSessionAction[] = [];
  const bind = (action: MediaSessionAction, handler: MediaSessionActionHandler) => {
    try {
      session.setActionHandler(action, handler);
      actions.push(action);
    } catch {
      return;
    }
  };
  bind('pause', () => {
    pauseIntent.current = true;
    getAudio()?.pause();
    if (session.metadata === metadata) session.playbackState = 'paused';
  });
  bind('play', async () => {
    pauseIntent.current = false;
    const audio = getAudio();
    if (!audio) {
      // A clip is still buffering; playChunk starts it once the blob resolves.
      if (session.metadata === metadata) session.playbackState = 'playing';
      return;
    }
    try {
      await audio.play();
      if (session.metadata === metadata) session.playbackState = 'playing';
    } catch {
      if (session.metadata === metadata) session.playbackState = 'paused';
    }
  });
  bind('stop', stop);

  return {
    setState(state: MediaSessionPlaybackState) {
      if (session.metadata === metadata) session.playbackState = state;
    },
    release() {
      if (session.metadata !== metadata) return;
      for (const action of actions) session.setActionHandler(action, null);
      session.playbackState = 'none';
      session.metadata = null;
    },
  };
}

/**
 * Hook that provides a `speak` function for text-to-speech playback.
 *
 * Audio is fetched from `/api/tts` and played via an `HTMLAudioElement`.
 * Successive calls cancel the previous utterance automatically.
 */
export function useTTS(enabled: boolean, provider: TTSProvider = 'openai', model?: string) {
  // Importing this module also happens on the sign-in page.
  useEffect(listenForAudioUnlock, []);
  const currentAudio = useRef<{ audio: HTMLAudioElement; url: string } | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const mediaControlsRef = useRef<ReturnType<typeof bindMediaControls>>(null);
  const generationRef = useRef(0);
  const pauseIntentRef = useRef(false);

  const cleanupAudio = useCallback(() => {
    generationRef.current += 1;
    pauseIntentRef.current = false;
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    const controls = mediaControlsRef.current;
    mediaControlsRef.current = null;
    controls?.release();
    const current = currentAudio.current;
    if (!current) return;
    current.audio.pause();
    current.audio.src = '';
    URL.revokeObjectURL(current.url);
    currentAudio.current = null;
  }, []);

  useEffect(() => {
    if (!enabled) {
      cleanupAudio();
    }
  }, [enabled, cleanupAudio]);

  useEffect(() => {
    if (isVoiceCallActive()) {
      cleanupAudio();
    }
    return subscribeVoiceCallActive((active) => {
      if (active) {
        cleanupAudio();
      }
    });
  }, [cleanupAudio]);

  useEffect(() => {
    return () => {
      cleanupAudio();
    };
  }, [cleanupAudio]);

  const speak = useCallback(async (text: string) => {
    if (!enabled || !text || isVoiceCallActive()) return;
    cleanupAudio();
    const gen = generationRef.current;
    const controller = new AbortController();
    abortControllerRef.current = controller;
    const chunks = splitTTSChunks(text);
    const controls = bindMediaControls(() => currentAudio.current?.audio ?? null, cleanupAudio, pauseIntentRef);
    mediaControlsRef.current = controls ?? null;
    const releaseIfCurrent = () => {
      if (gen !== generationRef.current || mediaControlsRef.current !== controls) return;
      mediaControlsRef.current = null;
      controls?.release();
    };
    let prefetched: Promise<Blob> | null = null;
    const playChunk = async (index: number): Promise<void> => {
      if (gen !== generationRef.current || controller.signal.aborted) return;
      if (index >= chunks.length) {
        releaseIfCurrent();
        return;
      }
      try {
        const blob = await (prefetched ?? fetchTTS(chunks[index], provider, model, controller.signal));
        prefetched = null;
        if (gen !== generationRef.current || controller.signal.aborted) return;
        const url = URL.createObjectURL(blob);
        const audio = new Audio(url);
        currentAudio.current = { audio, url };
        const revoke = () => {
          if (currentAudio.current?.audio !== audio) return;
          URL.revokeObjectURL(url);
          currentAudio.current = null;
        };
        audio.addEventListener('ended', () => {
          revoke();
          void playChunk(index + 1);
        }, { once: true });
        audio.addEventListener('error', () => {
          revoke();
          releaseIfCurrent();
          console.error('[TTS] audio playback error');
        }, { once: true });
        try {
          if (!pauseIntentRef.current) {
            await audio.play();
            if (currentAudio.current?.audio !== audio) return;
          }
          controls?.setState(pauseIntentRef.current ? 'paused' : 'playing');
          if (index + 1 < chunks.length) {
            prefetched = fetchTTS(chunks[index + 1], provider, model, controller.signal);
            // The next clip may finish loading before this one ends.
            void prefetched.catch(() => {});
          }
        } catch (err) {
          if (pauseIntentRef.current && err instanceof Error && err.name === 'AbortError') {
            // Pausing a clip while it was starting rejects play(); keep the audio
            // and controls registered so the user can resume it.
            controls?.setState('paused');
            return;
          }
          revoke();
          throw err;
        }
      } catch (err: unknown) {
        if (gen === generationRef.current && !controller.signal.aborted) {
          releaseIfCurrent();
          console.error('[TTS] play failed:', err instanceof Error ? err.message : String(err));
        }
      }
    };
    await playChunk(0);
  }, [enabled, provider, model, cleanupAudio]);

  return { speak };
}

/** Strip [tts:...] markers from text, returning cleaned text and the first TTS text found */
export function extractTTSMarkers(text: string): { cleaned: string; ttsText: string | null } {
  let ttsText: string | null = null;
  const cleaned = text.replace(/\[tts:([^\]]+)\]/g, (_, t) => {
    if (ttsText === null) ttsText = t;
    return '';
  });
  // A streaming reply can spend seconds inside a long marker. Never render
  // its unfinished contents as a second copy of the assistant's answer.
  return { cleaned: cleaned.replace(/\[tts:[\s\S]*$/g, '').trim(), ttsText };
}
