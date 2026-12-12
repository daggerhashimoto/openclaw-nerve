import { describe, expect, it } from 'vitest';
import { pollDelayMs } from './gateway-poll.js';

describe('pollDelayMs', () => {
  it('extends scheduled reads without speeding up the base interval or overflowing timers', () => {
    expect(pollDelayMs(5_000, { retryAfterMs: 90_000 })).toBe(90_000);
    expect(pollDelayMs(5_000, { retryAfterMs: 250 })).toBe(5_000);
    expect(pollDelayMs(5_000, { retryAfterMs: Number.MAX_SAFE_INTEGER })).toBe(2_147_483_647);
  });

  it('disregards absent or invalid delays', () => {
    for (const retryAfterMs of ['60000', undefined, null, -1, 10_000.5, NaN, Infinity]) {
      expect(pollDelayMs(5_000, { retryAfterMs })).toBe(5_000);
    }
    expect(pollDelayMs(5_000, null)).toBe(5_000);
  });
});
