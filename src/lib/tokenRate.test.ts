import { describe, expect, it } from 'vitest';
import { RATE_FLOOR, decayRateLevel, nextRateLevel } from './tokenRate';

describe('token rate level', () => {
  it('rests at the floor, so a quiet stream is still a pill', () => {
    expect(RATE_FLOOR).toBeGreaterThan(0);
    expect(nextRateLevel(RATE_FLOOR, 0, 1000)).toBe(RATE_FLOOR);
    expect(nextRateLevel(0, -5, 1000)).toBe(RATE_FLOOR);
  });

  it('rises with how fast the count grows and never passes 1', () => {
    const slow = nextRateLevel(RATE_FLOOR, 20, 2000);
    const fast = nextRateLevel(RATE_FLOOR, 400, 2000);
    expect(fast).toBeGreaterThan(slow);
    expect(nextRateLevel(1, 100000, 500)).toBe(1);
    expect(nextRateLevel(RATE_FLOOR, 50)).toBeGreaterThan(RATE_FLOOR);
  });

  it('reads a very short gap as a burst, and a long gap as a slow stream', () => {
    expect(nextRateLevel(RATE_FLOOR, 20, 1)).toBe(nextRateLevel(RATE_FLOOR, 20, 400));
    expect(nextRateLevel(RATE_FLOOR, 20, 400)).toBeGreaterThan(nextRateLevel(RATE_FLOOR, 20, 4000));
  });

  it('eases down to the floor and stops there', () => {
    let level = 1;
    for (let step = 0; step < 20; step += 1) level = decayRateLevel(level);
    expect(level).toBe(RATE_FLOOR);
    expect(decayRateLevel(0.8)).toBeLessThan(0.8);
    expect(decayRateLevel(0.8)).toBeGreaterThan(RATE_FLOOR);
  });

  it('survives a bad number', () => {
    expect(nextRateLevel(Number.NaN, 10, 1000)).toBeGreaterThanOrEqual(RATE_FLOOR);
    expect(decayRateLevel(Number.NaN)).toBe(RATE_FLOOR);
  });
});
