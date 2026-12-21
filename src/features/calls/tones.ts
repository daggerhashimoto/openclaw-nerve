/**
 * Call tones generated with WebAudio: the incoming ringtone, the outgoing
 * ringback while a call connects, and a short connect blip. No audio files.
 *
 * Browsers only start an AudioContext after a user gesture, so
 * {@link primeCallAudio} unlocks the shared context on the first tap or key
 * press; an incoming call that arrives later can then ring out loud.
 */

import { UI_AUDIO_CONTEXT_OPTIONS } from '@/lib/uiAudioContext';

/** One step of a cadence: the frequencies sounding together, or silence when empty. */
export interface ToneSegment {
  frequencies: readonly number[];
  ms: number;
}

export interface TonePattern {
  segments: readonly ToneSegment[];
  /** Peak gain for the whole chord, 0..1. */
  gain: number;
}

const note = (frequencies: number[], ms: number): ToneSegment => ({ frequencies, ms });
const rest = (ms: number): ToneSegment => ({ frequencies: [], ms });

/** Incoming call: two rising three-note phrases, then a pause (about 3 s per cycle). */
export const RINGTONE: TonePattern = {
  gain: 0.16,
  segments: [
    note([659.25], 130), rest(40), note([783.99], 130), rest(40), note([987.77], 180), rest(300),
    note([659.25], 130), rest(40), note([783.99], 130), rest(40), note([987.77], 180), rest(1600),
  ],
};

/** Outgoing call: a quiet double ring (400 + 450 Hz) while the line connects. */
export const RINGBACK: TonePattern = {
  gain: 0.07,
  segments: [note([400, 450], 400), rest(200), note([400, 450], 400), rest(2000)],
};

/** Picked up: a short rising blip. */
export const CONNECT_BLIP: TonePattern = {
  gain: 0.08,
  segments: [note([880], 70), rest(30), note([1318.51], 90)],
};

/** Vibration cadence matching one ringtone cycle (ms on/off). */
export const RING_VIBRATION: readonly number[] = [500, 250, 500];
const RING_VIBRATION_CYCLE_MS = 3000;

export function patternDurationMs(pattern: TonePattern): number {
  return pattern.segments.reduce((total, segment) => total + segment.ms, 0);
}

// ── Minimal AudioContext surface (real or test double) ───────────────

interface AudioParamLike {
  value: number;
  setValueAtTime(value: number, time: number): unknown;
  linearRampToValueAtTime(value: number, time: number): unknown;
  cancelScheduledValues?(time: number): unknown;
}

interface AudioNodeLike {
  connect(destination: unknown): unknown;
  disconnect(): void;
}

interface GainNodeLike extends AudioNodeLike {
  gain: AudioParamLike;
}

interface OscillatorLike extends AudioNodeLike {
  type: string;
  frequency: AudioParamLike;
  start(when?: number): void;
  stop(when?: number): void;
}

export interface AudioContextLike {
  readonly currentTime: number;
  readonly state: string;
  readonly destination: unknown;
  createGain(): GainNodeLike;
  createOscillator(): OscillatorLike;
  resume(): Promise<void>;
}

let sharedContext: AudioContextLike | null = null;

/** The page's shared AudioContext, created on first use; null when unsupported. */
export function getSharedAudioContext(): AudioContextLike | null {
  if (sharedContext) return sharedContext;
  if (typeof window === 'undefined') return null;
  const Ctor = window.AudioContext
    ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  try {
    sharedContext = new Ctor(UI_AUDIO_CONTEXT_OPTIONS) as unknown as AudioContextLike;
  } catch {
    return null;
  }
  return sharedContext;
}

let primed = false;

/** Unlock call audio synchronously inside a user gesture so later rings are audible on Safari/iOS. */
export function primeCallAudio(target: Pick<Window, 'addEventListener' | 'removeEventListener'> = window): void {
  if (primed) return;
  primed = true;
  const cleanup = () => {
    target.removeEventListener('pointerdown', unlock, true);
    target.removeEventListener('keydown', unlock, true);
    target.removeEventListener('touchstart', unlock, true);
  };
  const unlock = () => {
    const ctx = getSharedAudioContext();
    if (!ctx) return;
    if (ctx.state === 'running') {
      cleanup();
      return;
    }
    void ctx.resume().then(() => {
      if (ctx.state === 'running') {
        cleanup();
      }
    }).catch(() => undefined);
  };
  target.addEventListener('pointerdown', unlock, true);
  target.addEventListener('keydown', unlock, true);
  target.addEventListener('touchstart', unlock, true);
}

// ── Tone player ──────────────────────────────────────────────────────

export interface TonePlayer {
  start(): void;
  stop(): void;
  readonly playing: boolean;
}

export interface TonePlayerOptions {
  loop?: boolean;
  getContext?: () => AudioContextLike | null;
}

const ATTACK_S = 0.012;
const RELEASE_S = 0.05;
const LEAD_S = 0.03;

export function createTonePlayer(pattern: TonePattern, options: TonePlayerOptions = {}): TonePlayer {
  const loop = options.loop ?? true;
  const getContext = options.getContext ?? getSharedAudioContext;
  const cycleMs = patternDurationMs(pattern);
  let playing = false;
  let ctx: AudioContextLike | null = null;
  let master: GainNodeLike | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let nextCycleAt = 0;
  const oscillators = new Set<OscillatorLike>();

  const scheduleCycle = (at: number) => {
    if (!ctx || !master) return;
    let cursor = at;
    for (const segment of pattern.segments) {
      const duration = segment.ms / 1000;
      if (segment.frequencies.length > 0) {
        const peak = pattern.gain / segment.frequencies.length;
        for (const frequency of segment.frequencies) {
          const osc = ctx.createOscillator();
          const envelope = ctx.createGain();
          osc.type = 'sine';
          osc.frequency.value = frequency;
          envelope.gain.setValueAtTime(0, cursor);
          envelope.gain.linearRampToValueAtTime(peak, cursor + Math.min(ATTACK_S, duration / 2));
          envelope.gain.setValueAtTime(peak, Math.max(cursor, cursor + duration - RELEASE_S));
          envelope.gain.linearRampToValueAtTime(0, cursor + duration);
          osc.connect(envelope);
          envelope.connect(master);
          osc.start(cursor);
          osc.stop(cursor + duration + 0.02);
          oscillators.add(osc);
          (osc as unknown as { onended?: () => void }).onended = () => {
            oscillators.delete(osc);
            try {
              osc.disconnect();
              envelope.disconnect();
            } catch {
              // Already disconnected.
            }
          };
        }
      }
      cursor += duration;
    }
    nextCycleAt = cursor;
    if (loop) {
      // Schedule the next cycle shortly before this one ends.
      const delayMs = Math.max(0, (nextCycleAt - ctx.currentTime) * 1000 - 250);
      timer = setTimeout(() => {
        timer = null;
        if (playing) scheduleCycle(Math.max(nextCycleAt, (ctx?.currentTime ?? 0) + LEAD_S));
      }, delayMs);
    }
  };

  return {
    get playing() {
      return playing;
    },
    start() {
      if (playing || cycleMs <= 0) return;
      const context = getContext();
      if (!context) return;
      playing = true;
      ctx = context;
      if (context.state === 'suspended') void context.resume().catch(() => undefined);
      master = context.createGain();
      master.gain.value = 1;
      master.connect(context.destination);
      scheduleCycle(context.currentTime + LEAD_S);
    },
    stop() {
      if (!playing) return;
      playing = false;
      if (timer) clearTimeout(timer);
      timer = null;
      const now = ctx?.currentTime ?? 0;
      for (const osc of oscillators) {
        try {
          osc.stop(now);
          osc.disconnect();
        } catch {
          // Already stopped.
        }
      }
      oscillators.clear();
      try {
        master?.disconnect();
      } catch {
        // Already disconnected.
      }
      master = null;
      ctx = null;
    },
  };
}

/** Play a pattern once (the connect blip). */
export function playToneOnce(pattern: TonePattern, getContext?: () => AudioContextLike | null): void {
  const player = createTonePlayer(pattern, { loop: false, getContext });
  player.start();
  setTimeout(() => player.stop(), patternDurationMs(pattern) + 200);
}

// ── Vibration ────────────────────────────────────────────────────────

/** Vibrate in the ring cadence where supported (Android). Returns a stop function. */
export function startRingVibration(nav: Navigator | undefined = typeof navigator !== 'undefined' ? navigator : undefined): () => void {
  if (!nav || typeof nav.vibrate !== 'function') return () => undefined;
  const pulse = () => {
    try {
      nav.vibrate(RING_VIBRATION as number[]);
    } catch {
      // Vibration needs a prior user gesture in some browsers.
    }
  };
  pulse();
  const interval = setInterval(pulse, RING_VIBRATION_CYCLE_MS);
  return () => {
    clearInterval(interval);
    try {
      nav.vibrate(0);
    } catch {
      // Ignore.
    }
  };
}
