/** Tests for how long the device rings, including a device clock that disagrees with the server's. */
import { describe, expect, it } from 'vitest';
import { localRingMs } from './ringWindow';

const WINDOW = { createdAt: 1_000_000, ringUntil: 1_045_000 };

describe('localRingMs', () => {
  it('rings until ringUntil on a device whose clock agrees', () => {
    expect(localRingMs(WINDOW, 1_000_000)).toBe(45_000);
    expect(localRingMs(WINDOW, 1_030_000)).toBe(15_000);
    expect(localRingMs(WINDOW, 1_044_999)).toBe(1);
  });

  it('rings the whole window when the device clock is ahead of the server\'s', () => {
    // The call is ringing on the server, yet the device thinks its deadline passed.
    expect(localRingMs(WINDOW, 1_045_000)).toBe(45_000);
    expect(localRingMs(WINDOW, 1_600_000)).toBe(45_000);
  });

  it('rings no longer than the window when the device clock is behind', () => {
    expect(localRingMs(WINDOW, 400_000)).toBe(45_000);
    expect(localRingMs(WINDOW, 999_000)).toBe(45_000);
  });

  it('falls back to the plain deadline for a request without a usable window', () => {
    expect(localRingMs({ createdAt: 5, ringUntil: 5 }, 0)).toBe(5);
    expect(localRingMs({ createdAt: 5, ringUntil: 5 }, 10)).toBe(0);
  });
});
