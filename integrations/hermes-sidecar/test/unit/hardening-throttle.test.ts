/**
 * HS-10: failed-handshake lockout and token buckets (src/protocol/throttle.ts), on a fake clock.
 */
import { describe, expect, it } from 'vitest';
import { AuthThrottle, KeyedBuckets, TokenBucket, type Attempt } from '../../src/protocol/throttle.js';

function clock(start = 1_000_000) {
  let now = start;
  return { now: () => now, advance: (ms: number) => { now += ms; } };
}

function throttle(c: ReturnType<typeof clock>, overrides: Partial<ConstructorParameters<typeof AuthThrottle>[0]> = {}) {
  return new AuthThrottle({ maxFailures: 3, windowMs: 60_000, lockoutMs: 10_000, maxPendingPerKey: 4, maxKeys: 8, now: c.now, ...overrides });
}

function begin(t: AuthThrottle, key: string): Attempt {
  const r = t.begin(key);
  if (!r.ok) throw new Error(`refused: ${r.reason}`);
  return r.attempt;
}

describe('AuthThrottle', () => {
  it('locks a key out after too many failed handshakes in the window, then lets it in again', () => {
    const c = clock();
    const t = throttle(c);
    expect(t.settle(begin(t, 'a')).lockedForMs).toBeNull();
    expect(t.settle(begin(t, 'a')).lockedForMs).toBeNull();
    expect(t.settle(begin(t, 'a')).lockedForMs).toBe(10_000);
    expect(t.begin('a')).toMatchObject({ ok: false, reason: 'locked', retryAfterMs: 10_000 });
    expect(t.lockedFor('a')).toBe(10_000);
    // Another key is not affected
    expect(t.begin('b').ok).toBe(true);
    c.advance(10_000);
    expect(t.begin('a').ok).toBe(true);
  });

  it('forgets failures older than the window', () => {
    const c = clock();
    const t = throttle(c);
    t.settle(begin(t, 'a'));
    t.settle(begin(t, 'a'));
    c.advance(60_001);
    expect(t.settle(begin(t, 'a')).lockedForMs).toBeNull();
  });

  it('does not count a handshake that succeeded, and settles each socket once', () => {
    const c = clock();
    const t = throttle(c);
    for (let i = 0; i < 10; i++) {
      const attempt = begin(t, 'nerve');
      t.succeed('nerve');
      expect(t.settle(attempt).lockedForMs).toBeNull();
      expect(t.settle(attempt).lockedForMs).toBeNull();
    }
    expect(t.lockedFor('nerve')).toBe(0);
  });

  it('keeps the count exact when a success and failures share a key', () => {
    const c = clock();
    const t = throttle(c, { maxFailures: 2 });
    const failing = begin(t, 'k');
    const good = begin(t, 'k');
    t.succeed('k'); // settles the oldest open one: `failing`
    expect(t.settle(failing).lockedForMs).toBeNull();
    // The one that really failed is counted when the other socket closes
    expect(t.settle(good).lockedForMs).toBeNull();
    expect(t.settle(begin(t, 'k')).lockedForMs).toBe(10_000);
  });

  it('doubles a repeated lockout up to eight times, and starts short again after a success', () => {
    const c = clock();
    const t = throttle(c, { maxFailures: 1 });
    const lockouts: Array<number | null> = [];
    for (let i = 0; i < 5; i++) {
      lockouts.push(t.settle(begin(t, 'a')).lockedForMs);
      c.advance(t.lockedFor('a'));
    }
    expect(lockouts).toEqual([10_000, 20_000, 40_000, 80_000, 80_000]);
    const attempt = begin(t, 'a');
    t.succeed('a');
    t.settle(attempt);
    expect(t.settle(begin(t, 'a')).lockedForMs).toBe(10_000);
  });

  it('caps the handshakes a key has open', () => {
    const c = clock();
    const t = throttle(c);
    const open = [0, 1, 2, 3].map(() => begin(t, 'a'));
    expect(t.begin('a')).toMatchObject({ ok: false, reason: 'pending' });
    t.succeed('a');
    expect(t.begin('a').ok).toBe(true);
    expect(open).toHaveLength(4);
  });

  it('bounds the keys it tracks, dropping the ones with nothing to remember first', () => {
    const c = clock();
    const t = throttle(c, { maxKeys: 3 });
    const held = begin(t, 'held');
    t.settle(begin(t, 'failed'));
    const quiet = begin(t, 'quiet');
    t.succeed('quiet');
    t.settle(quiet);
    // Full: `quiet` has nothing left and goes; `held` is open and `failed` is in its window
    expect(t.begin('new').ok).toBe(true);
    expect(t.size).toBe(3);
    expect(t.begin('another')).toMatchObject({ ok: false, reason: 'busy' });
    c.advance(60_001);
    t.settle(held);
    expect(t.begin('another').ok).toBe(true);
  });
});

describe('TokenBucket and KeyedBuckets', () => {
  it('gives a burst, then a steady rate', () => {
    const c = clock();
    const b = new TokenBucket(3, 2, c.now);
    expect([b.take(), b.take(), b.take(), b.take()]).toEqual([true, true, true, false]);
    c.advance(500);
    expect([b.take(), b.take()]).toEqual([true, false]);
    expect(b.idle()).toBe(false);
    c.advance(5_000);
    expect(b.idle()).toBe(true);
  });

  it('keeps a bucket per key, bounded, dropping full ones first', () => {
    const c = clock();
    const k = new KeyedBuckets(1, 1, 2, c.now);
    expect(k.take('a')).toBe(true);
    expect(k.take('a')).toBe(false);
    expect(k.take('b')).toBe(true);
    expect(k.take('c')).toBe(false);
    c.advance(1_000);
    expect(k.take('c')).toBe(true);
    expect(k.size).toBe(1);
  });
});
