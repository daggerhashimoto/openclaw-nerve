/**
 * HS-10: authentication lockout, handshake slots and token buckets (src/protocol/throttle.ts), on a fake clock.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthThrottle, KeyedBuckets, TokenBucket, type Attempt } from '../../src/protocol/throttle.js';

function clock(start = 1_000_000) {
  let now = start;
  return { now: () => now, advance: (ms: number) => { now += ms; } };
}

function throttle(c: ReturnType<typeof clock>, overrides: Partial<ConstructorParameters<typeof AuthThrottle>[0]> = {}) {
  return new AuthThrottle({ maxFailures: 3, maxGroupFailures: 1_000, windowMs: 60_000, lockoutMs: 10_000, maxPendingPerKey: 4, maxKeys: 8, now: c.now, ...overrides });
}

function begin(t: AuthThrottle, key: string, group = 'peer', connected = 0): Attempt {
  const r = t.begin(key, group, connected);
  if (!r.ok) throw new Error(`refused: ${r.reason}`);
  return r.attempt;
}

describe('AuthThrottle', () => {
  it('locks a key out after too many authentication failures in the window, then lets it in again', () => {
    const c = clock();
    const t = throttle(c);
    expect(t.fail('a', 'peer').lockedForMs).toBeNull();
    expect(t.fail('a', 'peer').lockedForMs).toBeNull();
    expect(t.fail('a', 'peer')).toEqual({ lockedForMs: 10_000, groupLockedForMs: null });
    expect(t.begin('a', 'peer')).toMatchObject({ ok: false, reason: 'locked', retryAfterMs: 10_000 });
    expect(t.lockedFor('a')).toBe(10_000);
    // Another key is not affected
    expect(t.begin('b', 'peer').ok).toBe(true);
    c.advance(10_000);
    expect(t.begin('a', 'peer').ok).toBe(true);
  });

  it('never counts a socket that closes before its connect got through (reloads, timeouts)', () => {
    const c = clock();
    const t = throttle(c);
    for (let i = 0; i < 100; i++) t.settle(begin(t, 'tab'));
    expect(t.lockedFor('tab', 'peer')).toBe(0);
    expect(t.begin('tab', 'peer').ok).toBe(true);
  });

  it('forgets failures older than the window', () => {
    const c = clock();
    const t = throttle(c);
    t.fail('a', 'peer');
    t.fail('a', 'peer');
    c.advance(60_001);
    expect(t.fail('a', 'peer').lockedForMs).toBeNull();
  });

  it('clears a key\'s count when it gets in', () => {
    const c = clock();
    const t = throttle(c);
    for (let i = 0; i < 10; i++) {
      t.fail('nerve', 'peer');
      t.fail('nerve', 'peer');
      const attempt = begin(t, 'nerve');
      t.succeed('nerve');
      t.settle(attempt);
    }
    expect(t.lockedFor('nerve', 'peer')).toBe(0);
    expect(t.fail('nerve', 'peer').lockedForMs).toBeNull();
  });

  it('doubles a repeated lockout up to eight times, and starts short again after a success', () => {
    const c = clock();
    const t = throttle(c, { maxFailures: 1 });
    const lockouts: Array<number | null> = [];
    for (let i = 0; i < 5; i++) {
      lockouts.push(t.fail('a', 'peer').lockedForMs);
      c.advance(t.lockedFor('a'));
    }
    expect(lockouts).toEqual([10_000, 20_000, 40_000, 80_000, 80_000]);
    const attempt = begin(t, 'a');
    t.succeed('a');
    t.settle(attempt);
    expect(t.fail('a', 'peer').lockedForMs).toBe(10_000);
  });

  it('locks a peer\'s unproven keys out when rotating keys runs up its failures, and not a proven key', () => {
    const c = clock();
    const t = throttle(c, { maxFailures: 3, maxGroupFailures: 5, maxKeys: 64 });
    // Nerve's key got in once
    const nerve = begin(t, 'loopback https://nerve.example', 'loopback');
    t.succeed('loopback https://nerve.example');
    t.settle(nerve);
    // Another client tries a new Origin each time: no key reaches its own limit
    const outcomes = [1, 2, 3, 4, 5].map((i) => t.fail(`loopback http://localhost:${i}`, 'loopback'));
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
    expect(t.fail('loopback https://nerve.example', 'loopback').groupLockedForMs).toBeNull();
    c.advance(10_000);
    expect(t.begin('loopback http://localhost:7', 'loopback').ok).toBe(true);
  });

  it('caps the unfinished handshakes of a key: its open sockets less its connected ones', () => {
    const c = clock();
    const t = throttle(c);
    const open = [0, 1, 2, 3].map(() => begin(t, 'a'));
    expect(t.begin('a', 'peer')).toMatchObject({ ok: false, reason: 'pending' });
    // One of them connected: it holds no slot
    expect(t.begin('a', 'peer', 1).ok).toBe(true);
    // A socket that closes gives back its own slot, once
    t.settle(open[3]);
    t.settle(open[3]);
    expect(t.begin('a', 'peer', 1).ok).toBe(true);
    expect(t.begin('a', 'peer', 1)).toMatchObject({ ok: false, reason: 'pending' });
    expect(open).toHaveLength(4);
  });

  it('frees the connected socket\'s slot, not an older one\'s, when a later socket connects', () => {
    const c = clock();
    const t = throttle(c);
    // A opens, B opens and connects, A closes without connecting
    const a = begin(t, 'k');
    const b = begin(t, 'k');
    t.succeed('k');
    t.settle(a);
    // Three more start: with B connected, three are unfinished, under the cap of 4
    for (let i = 0; i < 3; i++) begin(t, 'k', 'peer', 1);
    expect(t.begin('k', 'peer', 1).ok).toBe(true);
    // B closes: it gives back only its own place
    t.settle(b);
    expect(t.begin('k', 'peer', 0)).toMatchObject({ ok: false, reason: 'pending' });
  });

  it('keeps a locked group when the group table is full, and counts a group with no room in a shared overflow', () => {
    const c = clock();
    const t = throttle(c, { maxFailures: 100, maxGroupFailures: 2, maxKeys: 2 });
    // Two peers lock their unproven clients out: the group table is full of live lockouts
    for (const peer of ['A', 'B']) for (let i = 0; i < 2; i++) t.fail(`${peer} ${i}`, peer);
    expect(t.lockedFor('A new', 'A')).toBe(10_000);
    // A third peer fails: no lockout is dropped to make room for it
    expect(t.fail('C 0', 'C').groupLockedForMs).toBeNull();
    expect(t.lockedFor('A new', 'A')).toBe(10_000);
    expect(t.begin('A new', 'A')).toMatchObject({ ok: false, reason: 'group-locked' });
    // Its failures are still counted, in the overflow count it shares with any other such peer
    expect(t.fail('C 1', 'C').groupLockedForMs).toBe(10_000);
    expect(t.begin('D 0', 'D')).toMatchObject({ ok: false, reason: 'group-locked' });
    // Once the lockouts are over, the table makes room again
    c.advance(60_001);
    expect(t.fail('E 0', 'E').groupLockedForMs).toBeNull();
    expect(t.begin('E new', 'E').ok).toBe(true);
  });

  it('bounds the keys it tracks, dropping the ones with nothing to remember first', () => {
    const c = clock();
    const t = throttle(c, { maxKeys: 3 });
    const held = begin(t, 'held');
    t.fail('failed', 'peer');
    const quiet = begin(t, 'quiet');
    t.succeed('quiet');
    t.settle(quiet);
    // Full: `quiet` has nothing left and goes; `held` is open and `failed` is in its window
    expect(t.begin('new', 'peer').ok).toBe(true);
    expect(t.size).toBe(3);
    expect(t.begin('another', 'peer')).toMatchObject({ ok: false, reason: 'busy' });
    // A failure of a key with no room left still counts for its group
    expect(t.fail('another', 'peer')).toMatchObject({ lockedForMs: null });
    c.advance(60_001);
    t.settle(held);
    expect(t.begin('another', 'peer').ok).toBe(true);
  });
});

describe('the clock', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('is monotonic by default: a system clock set back neither drains a bucket nor stretches a lockout', () => {
    // The system clock, which a test can set back (installed before anything reads it)
    const real = Date.now.bind(Date);
    let shift = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => real() + shift);
    const bucket = new TokenBucket(1, 1);
    const keyed = new KeyedBuckets(1, 1, 8);
    const t = new AuthThrottle({ maxFailures: 1, maxGroupFailures: 100, windowMs: 60_000, lockoutMs: 10_000, maxPendingPerKey: 4, maxKeys: 8 });
    expect(bucket.take()).toBe(true);
    expect(keyed.take('k')).toBe(true);
    expect(t.fail('a', 'peer').lockedForMs).toBe(10_000);
    // The system clock goes back a minute
    shift = -60_000;
    expect(bucket.waitMs()).toBeLessThanOrEqual(1_000);
    expect(keyed.waitMs('k')).toBeLessThanOrEqual(1_000);
    expect(t.lockedFor('a')).toBeLessThanOrEqual(10_000);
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
    // The bucket is empty: the next token is 500 ms away at 2 a second
    expect(b.waitMs()).toBe(500);
    c.advance(250);
    expect(b.waitMs()).toBe(250);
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
    expect(k.waitMs('a')).toBe(1_000);
    expect(k.waitMs('c')).toBe(1_000);
    c.advance(1_000);
    expect(k.waitMs('a')).toBe(0);
    expect(k.take('c')).toBe(true);
    expect(k.size).toBe(1);
  });
});
