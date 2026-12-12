// Audio feedback using pre-recorded MP3 files served from /sounds/
// Files are preloaded into AudioBuffers for instant, glitch-free playback.

import { UI_AUDIO_CONTEXT_OPTIONS } from '@/lib/uiAudioContext';

let audioCtx: AudioContext | null = null;
let outputGain: GainNode | null = null;
let uiSoundVolume = 1;
const bufferCache = new Map<string, AudioBuffer>();
const loadingCache = new Map<string, Promise<AudioBuffer | null>>();

/**
 * Clamp a UI sound volume to 0 (silent) through 1 (full), rounded to whole percent so the value the
 * settings row shows is the value that plays; anything that is not a finite number means full.
 */
export function normalizeUiSoundVolume(volume: number): number {
  if (!Number.isFinite(volume)) return 1;
  return Math.round(Math.min(1, Math.max(0, volume)) * 100) / 100;
}

/**
 * Set the volume of every UI sound (wake, send, cancel, completion ping). TTS plays through an
 * HTMLAudioElement outside this graph, so it is never affected. At 0 no sound source is started.
 */
export function setUiSoundVolume(volume: number): void {
  uiSoundVolume = normalizeUiSoundVolume(volume);
  if (outputGain) outputGain.gain.value = uiSoundVolume;
  // SettingsProvider applies the saved volume only after authentication.
  warmSounds();
}

/** The one gain node every UI sound passes through on its way to the speakers, created on first use. */
function getOutputGain(): GainNode {
  if (!audioCtx) audioCtx = new AudioContext(UI_AUDIO_CONTEXT_OPTIONS);
  if (!outputGain) {
    outputGain = audioCtx.createGain();
    outputGain.gain.value = uiSoundVolume;
    outputGain.connect(audioCtx.destination);
  }
  return outputGain;
}

/** Preload an audio file into an AudioBuffer. */
function preloadSound(path: string): Promise<AudioBuffer | null> {
  const existing = loadingCache.get(path);
  if (existing) return existing;

  const promise = (async () => {
    try {
      const resp = await fetch(path);
      if (!resp.ok) return null;
      const arrayBuffer = await resp.arrayBuffer();
      if (!audioCtx) audioCtx = new AudioContext(UI_AUDIO_CONTEXT_OPTIONS);
      const buffer = await audioCtx.decodeAudioData(arrayBuffer);
      bufferCache.set(path, buffer);
      return buffer;
    } catch {
      return null;
    }
  })().finally(() => loadingCache.delete(path));

  loadingCache.set(path, promise);
  return promise;
}

const SOUND_PATHS = ['/sounds/wake.mp3', '/sounds/send.ogg', '/sounds/cancel.ogg', '/sounds/notify.ogg'];
function warmSounds(): void {
  if (uiSoundVolume === 0 || typeof window === 'undefined') return;
  SOUND_PATHS.forEach(path => { if (!bufferCache.has(path)) void preloadSound(path); });
}

function playSound(path: string, playbackRate = 1): void {
  try {
    if (uiSoundVolume === 0) return;
    if (!audioCtx) audioCtx = new AudioContext(UI_AUDIO_CONTEXT_OPTIONS);
    if (audioCtx.state === 'suspended') audioCtx.resume();

    const buffer = bufferCache.get(path);
    if (!buffer) {
      // Not yet loaded — trigger preload for next time, skip this play
      preloadSound(path);
      return;
    }

    const source = audioCtx.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = playbackRate;
    source.connect(getOutputGain());
    source.start(0);
  } catch {
    // AudioContext not available, silently skip
  }
}

/** Initialize or resume the AudioContext (call on user interaction to unlock). */
export function ensureAudioContext(): void {
  try {
    if (!audioCtx) audioCtx = new AudioContext(UI_AUDIO_CONTEXT_OPTIONS);
    if (audioCtx.state === 'suspended') audioCtx.resume();
    // Re-trigger preloads if they failed before context existed
    warmSounds();
  } catch {
    // AudioContext not available
  }
}

/** Play ascending ping when wake-word is detected. */
export function playWakePing(): void {
  playSound('/sounds/wake.mp3');
}

/** Play confirmation sound when voice input is submitted. */
export function playSubmitPing(): void {
  playSound('/sounds/send.ogg');
}

/** Play cancel sound when voice input is cancelled. */
export function playCancelPing(): void {
  playSound('/sounds/cancel.ogg');
}

/** Simple notification ping (used for chat completion sounds) */
export function playPing(): void {
  playSound('/sounds/notify.ogg');
}
