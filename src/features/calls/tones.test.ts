/** Tests for the WebAudio call tones and ring vibration. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createTonePlayer,
  patternDurationMs,
  RING_VIBRATION,
  RINGBACK,
  RINGTONE,
  startRingVibration,
  type AudioContextLike,
} from './tones';

function fakeParam() {
  return { value: 0, setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() };
}

function fakeContext(state = 'running') {
  const oscillators: Array<{ frequency: { value: number }; start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> }> = [];
  const gains: Array<{ connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }> = [];
  const ctx = {
    currentTime: 0,
    state,
    destination: { kind: 'destination' },
    resume: vi.fn(async () => undefined),
    createGain: vi.fn(() => {
      const node = { gain: fakeParam(), connect: vi.fn(), disconnect: vi.fn() };
      gains.push(node);
      return node;
    }),
    createOscillator: vi.fn(() => {
      const node = { type: '', frequency: fakeParam(), connect: vi.fn(), disconnect: vi.fn(), start: vi.fn(), stop: vi.fn() };
      oscillators.push(node);
      return node;
    }),
  };
  return { ctx: ctx as unknown as AudioContextLike & { currentTime: number }, oscillators, gains, raw: ctx };
}

describe('createTonePlayer', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('schedules one oscillator per sounding frequency and stops them all', () => {
    const { ctx, oscillators, gains } = fakeContext();
    const player = createTonePlayer(RINGBACK, { getContext: () => ctx });

    player.start();
    expect(player.playing).toBe(true);
    // Two bursts of 400 + 450 Hz.
    expect(oscillators.map((osc) => osc.frequency.value)).toEqual([400, 450, 400, 450]);
    expect(gains[0].connect).toHaveBeenCalledWith(ctx.destination);

    player.start();
    expect(oscillators).toHaveLength(4);

    player.stop();
    expect(player.playing).toBe(false);
    for (const osc of oscillators) expect(osc.stop).toHaveBeenCalled();
    expect(gains[0].disconnect).toHaveBeenCalled();
  });

  it('loops cycle after cycle until stopped', () => {
    const { ctx, oscillators } = fakeContext();
    const player = createTonePlayer(RINGTONE, { getContext: () => ctx });
    player.start();
    const perCycle = oscillators.length;
    expect(perCycle).toBe(6);

    const cycleMs = patternDurationMs(RINGTONE);
    ctx.currentTime = cycleMs / 1000;
    vi.advanceTimersByTime(cycleMs);
    expect(oscillators.length).toBe(perCycle * 2);

    player.stop();
    ctx.currentTime = (cycleMs * 3) / 1000;
    vi.advanceTimersByTime(cycleMs * 3);
    expect(oscillators.length).toBe(perCycle * 2);
  });

  it('resumes a suspended context and does nothing without WebAudio', () => {
    const { ctx, raw } = fakeContext('suspended');
    const player = createTonePlayer(RINGTONE, { getContext: () => ctx });
    player.start();
    expect(raw.resume).toHaveBeenCalled();
    player.stop();

    const silent = createTonePlayer(RINGTONE, { getContext: () => null });
    silent.start();
    expect(silent.playing).toBe(false);
    silent.stop();
  });
});

describe('startRingVibration', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('vibrates in the ring cadence and cancels on stop', () => {
    const vibrate = vi.fn(() => true);
    const stop = startRingVibration({ vibrate } as unknown as Navigator);
    expect(vibrate).toHaveBeenLastCalledWith(RING_VIBRATION);
    vi.advanceTimersByTime(3000);
    expect(vibrate).toHaveBeenCalledTimes(2);
    stop();
    expect(vibrate).toHaveBeenLastCalledWith(0);
    vi.advanceTimersByTime(9000);
    expect(vibrate).toHaveBeenCalledTimes(3);
  });

  it('is a no-op where vibration is unsupported', () => {
    const stop = startRingVibration({} as Navigator);
    expect(() => stop()).not.toThrow();
  });
});

describe('primeCallAudio', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('resumes AudioContext synchronously in gesture and keeps listeners until running', async () => {
    vi.resetModules();
    let state = 'suspended';
    const resume = vi.fn(() => {
      if (resume.mock.calls.length >= 2) {
        state = 'running';
      }
      return Promise.resolve();
    });
    class FakeAudioContext {
      get state() {
        return state;
      }
      resume = resume;
    }
    vi.stubGlobal('AudioContext', FakeAudioContext);

    const listeners = new Map<string, EventListener>();
    const target = {
      addEventListener: vi.fn((type: string, fn: EventListener) => {
        listeners.set(type, fn);
      }),
      removeEventListener: vi.fn((type: string) => {
        listeners.delete(type);
      }),
    };

    const { primeCallAudio } = await import('./tones');
    primeCallAudio(target as unknown as Window);

    const pointerHandler = listeners.get('pointerdown');
    expect(pointerHandler).toBeDefined();

    pointerHandler?.(new Event('pointerdown'));
    expect(resume).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    expect(listeners.has('pointerdown')).toBe(true);

    pointerHandler?.(new Event('pointerdown'));
    expect(resume).toHaveBeenCalledTimes(2);
    await Promise.resolve();
    expect(listeners.has('pointerdown')).toBe(false);
    expect(listeners.has('keydown')).toBe(false);
    expect(listeners.has('touchstart')).toBe(false);
  });
});
