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
  return new AuthThrottle({ maxFailures: 3, maxGroupFailures: 1_000, windowMs: 60_000, lockoutMs: 10_000, maxPendingPerKey: 4, maxKeys: 8, now: c.now, ...overrides });
}

function begin(t: AuthThrottle, key: string, group = 'peer'): Attempt {
  const r = t.begin(key, group);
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
    expect(t.begin('a', 'peer')).toMatchObject({ ok: false, reason: 'locked', retryAfterMs: 10_000 });
    expect(t.lockedFor('a')).toBe(10_000);
    expect(t.settle(begin(t, 'b'))).toEqual({ lockedForMs: null, groupLockedForMs: null });
    // Another key is not affected
    expect(t.begin('c', 'peer').ok).toBe(true);
    c.advance(10_000);
    expect(t.begin('a', 'peer').ok).toBe(true);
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

  it('locks a peer\'s unproven keys out when rotating keys runs up its failures, and not a proven key', () => {
    const c = clock();
    const t = throttle(c, { maxFailures: 3, maxGroupFailures: 5, maxKeys: 64 });
    // Nerve's key got in once
    const nerve = begin(t, 'loopback https://nerve.example', 'loopback');
    t.succeed('loopback https://nerve.example');
    t.settle(nerve);
    // Another client tries a new Origin each time: no key reaches its own limit
    const outcomes = [1, 2, 3, 4, 5].map((i) => t.settle(begin(t, `loopback http://localhost:${i}`, 'loopback')));
    expect(outcomes.map((o) => o.lockedForMs)).toEqual([null, null, null, null, null]);
    expect(outcomes.map((o) => o.groupLockedForMs)).toEqual([null, null, null, null, 10_000]);
    expect(t.begin('loopback http://localhost:6', 'loopback')).toMatchObject({ ok: false, reason: 'group-locked', retryAfterMs: 10_000 });
    expect(t.begin('loopback', 'loopback')).toMatchObject({ ok: false, reason: 'group-locked' });
    expect(t.lockedFor('loopback', 'loopback')).toBe(10_000);
    expect(t.lockedFor('loopback')).toBe(0);
    // The proven key, and another peer, still get in
    expect(t.begin('loopback https://nerve.example', 'loopback').ok).toBe(true);
    expect(t.begin('10.0.0.5', '10.0.0.5').ok).toBe(true);
    // A proven key's failures are its own, not its group's
    t.settle(begin(t, 'loopback https://nerve.example', 'loopback'));
    c.advance(10_000);
    expect(t.begin('loopback http://localhost:7', 'loopback').ok).toBe(true);
  });

  it('caps the handshakes a key has open', () => {
    const c = clock();
    const t = throttle(c);
    const open = [0, 1, 2, 3].map(() => begin(t, 'a'));
    expect(t.begin('a', 'peer')).toMatchObject({ ok: false, reason: 'pending' });
    t.succeed('a');
    expect(t.begin('a', 'peer').ok).toBe(true);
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
    expect(t.begin('new', 'peer').ok).toBe(true);
    expect(t.size).toBe(3);
    expect(t.begin('another', 'peer')).toMatchObject({ ok: false, reason: 'busy' });
    c.advance(60_001);
    t.settle(held);
    expect(t.begin('another', 'peer').ok).toBe(true);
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
