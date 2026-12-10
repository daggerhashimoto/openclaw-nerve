/**
 * Counting at the sidecar's doors (HS-10): authentication failures per client, with a lockout, the
 * handshakes a client has open, and token buckets for request rates.
 *
 * Nothing here starts a timer: entries expire when they are next looked at, and the tables are
 * bounded. Only real authentication failures count toward a lockout: a wrong or missing token, a
 * device the allow-list refuses (`hardening.ts` says which). A socket that closes before its connect
 * got through (a reload, a tab closed mid-handshake, a timeout) only frees its handshake slot, and a
 * success clears its client's count.
 *
 * Failures are counted at two levels:
 *
 * - a *key*, what one client is counted under: its peer and the Origin it sent. A web page in the
 *   operator's browser that guesses tokens locks out only its own origin, never Nerve's;
 * - a *group*, the peer alone. A key is the client's own choice (any process may send any Origin,
 *   and a local one may connect from any 127/8 address, which is why loopback is one peer), so
 *   rotating keys must not buy more guesses: failures of keys that never got in are also counted
 *   per group, and past a larger limit every such key of the group is refused for a while. A key
 *   that has got in before (Nerve's) is not held by its group's lockout, only by its own.
 */

export interface AuthThrottleOptions {
  /** Authentication failures of one key within `windowMs` that lock the key out. */
  maxFailures: number;
  /** Authentication failures of a group's unproven keys within `windowMs` that lock those keys out. */
  maxGroupFailures: number;
  windowMs: number;
  /** The first lockout; each further one of the same key or group doubles, up to 8 times as long. */
  lockoutMs: number;
  /** Handshakes one key may have open at once. */
  maxPendingPerKey: number;
  /** Keys (and groups) tracked at once; past this, those with nothing to remember are dropped first. */
  maxKeys: number;
  now?: () => number;
}

/** One admitted socket that has not finished its handshake. */
export interface Attempt {
  readonly key: string;
  settled: boolean;
}

interface Counter {
  failures: number[];
  lockedUntil: number;
  /** Lockouts so far; the next one lasts `lockoutMs * 2^min(trips, 3)`. */
  trips: number;
}

interface KeyState extends Counter {
  /** Open handshakes, oldest first. */
  pending: Set<Attempt>;
  /** A connect of this key has got through: its group's lockout does not hold it. */
  proven: boolean;
}

export type AdmitAttempt =
  | { ok: true; attempt: Attempt }
  | { ok: false; reason: 'locked' | 'group-locked' | 'pending' | 'busy'; retryAfterMs: number };

export interface FailureOutcome {
  /** This failure started a lockout of the key, for so long. */
  lockedForMs: number | null;
  /** This failure started a lockout of the group's unproven keys, for so long. */
  groupLockedForMs: number | null;
}

/**
 * Authentication accounting. A socket is admitted with `begin` and gives its handshake slot back with
 * `settle` when it closes; a connect that passes every check calls `succeed`; an authentication
 * failure, on the socket or over HTTP, calls `fail`.
 *
 * `succeed` cannot tell which of a key's open sockets it was told about, so it frees the oldest
 * slot. Every socket frees one slot exactly once, so the count of open handshakes is right in
 * number; which socket holds a slot can be off while a key has several open.
 */
export class AuthThrottle {
  private readonly options: Required<AuthThrottleOptions>;
  private readonly keys = new Map<string, KeyState>();
  private readonly groups = new Map<string, Counter>();

  constructor(options: AuthThrottleOptions) {
    this.options = { now: Date.now, ...options };
  }

  get size(): number {
    return this.keys.size;
  }

  /**
   * How much longer a key is locked out by its own lockout; with `group`, also by its group's while
   * the key is unproven.
   */
  lockedFor(key: string, group?: string): number {
    const now = this.options.now();
    const state = this.keys.get(key);
    const own = state ? state.lockedUntil - now : 0;
    const shared = group === undefined || state?.proven ? 0 : (this.groups.get(group)?.lockedUntil ?? 0) - now;
    return Math.max(0, own, shared);
  }

  /** Admit a new socket for `key` of `group`, or say why not. */
  begin(key: string, group: string): AdmitAttempt {
    const now = this.options.now();
    const locked = this.lockedFor(key, group);
    if (locked > 0) {
      const own = (this.keys.get(key)?.lockedUntil ?? 0) > now;
      return { ok: false, reason: own ? 'locked' : 'group-locked', retryAfterMs: locked };
    }
    const state = this.keys.get(key) ?? this.create(key, now);
    if (!state) return { ok: false, reason: 'busy', retryAfterMs: 1_000 };
    if (state.pending.size >= this.options.maxPendingPerKey) return { ok: false, reason: 'pending', retryAfterMs: 1_000 };
    const attempt: Attempt = { key, settled: false };
    state.pending.add(attempt);
    return { ok: true, attempt };
  }

  /** A socket closed: its handshake slot is free again. Never a failure by itself. */
  settle(attempt: Attempt): void {
    if (attempt.settled) return;
    attempt.settled = true;
    this.keys.get(attempt.key)?.pending.delete(attempt);
  }

  /** A connect from `key` passed every check: a slot is freed and the key's count is cleared. */
  succeed(key: string): void {
    const state = this.keys.get(key);
    if (!state) return;
    for (const attempt of state.pending) {
      attempt.settled = true;
      state.pending.delete(attempt);
      break;
    }
    // A client that gets in has shown the token: its count starts over, further lockouts of it start
    // short again, and its group's lockout no longer holds it
    state.failures = [];
    state.trips = 0;
    state.proven = true;
  }

  /** A real authentication failure of `key` (and, while the key has never got in, of `group`). */
  fail(key: string, group: string): FailureOutcome {
    const now = this.options.now();
    const state = this.keys.get(key) ?? this.create(key, now);
    // A full table that cannot make room still counts the failure for the group
    const lockedForMs = state ? this.count(state, this.options.maxFailures, now) : null;
    if (state?.proven) return { lockedForMs, groupLockedForMs: null };
    let shared = this.groups.get(group);
    if (!shared) {
      if (this.groups.size >= this.options.maxKeys) this.evictGroups(now);
      shared = { failures: [], lockedUntil: 0, trips: 0 };
      this.groups.set(group, shared);
    }
    return { lockedForMs, groupLockedForMs: this.count(shared, this.options.maxGroupFailures, now) };
  }

  private create(key: string, now: number): KeyState | null {
    if (this.keys.size >= this.options.maxKeys && !this.evict(now)) return null;
    const state: KeyState = { failures: [], lockedUntil: 0, trips: 0, pending: new Set(), proven: false };
    this.keys.set(key, state);
    return state;
  }

  private count(counter: Counter, limit: number, now: number): number | null {
    const since = now - this.options.windowMs;
    counter.failures = counter.failures.filter((at) => at > since);
    counter.failures.push(now);
    if (counter.failures.length < limit) return null;
    const lockedForMs = this.options.lockoutMs * 2 ** Math.min(counter.trips, 3);
    counter.lockedUntil = now + lockedForMs;
    counter.trips += 1;
    counter.failures = [];
    return lockedForMs;
  }

  private idle(counter: Counter, now: number): boolean {
    const since = now - this.options.windowMs;
    return counter.lockedUntil <= now && counter.failures.every((at) => at <= since);
  }

  /** Drop the keys with nothing left to remember, unproven ones first; true when room was made. */
  private evict(now: number): boolean {
    for (const proven of [false, true]) {
      for (const [key, state] of this.keys) {
        if (state.proven === proven && state.pending.size === 0 && this.idle(state, now)) this.keys.delete(key);
      }
      if (this.keys.size < this.options.maxKeys) return true;
    }
    return false;
  }

  /** Drop idle groups; a group table that stays full forgets its oldest entry (it holds no socket). */
  private evictGroups(now: number): void {
    for (const [group, counter] of this.groups) if (this.idle(counter, now)) this.groups.delete(group);
    if (this.groups.size >= this.options.maxKeys) {
      const oldest = this.groups.keys().next();
      if (!oldest.done) this.groups.delete(oldest.value);
    }
  }
}

/** A token bucket: `burst` at most, refilled at `perSecond`. */
export class TokenBucket {
  private readonly burst: number;
  private readonly perSecond: number;
  private readonly now: () => number;
  private tokens: number;
  private at: number;

  constructor(burst: number, perSecond: number, now: () => number = Date.now) {
    this.burst = burst;
    this.perSecond = perSecond;
    this.now = now;
    this.tokens = burst;
    this.at = now();
  }

  /** Take one token; false when the bucket is empty. */
  take(): boolean {
    const now = this.now();
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.at) / 1_000) * this.perSecond);
    this.at = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }

  /** How long until the next token, in ms: 0 when one is there now. */
  waitMs(): number {
    const tokens = Math.min(this.burst, this.tokens + ((this.now() - this.at) / 1_000) * this.perSecond);
    return tokens >= 1 ? 0 : Math.ceil(((1 - tokens) / this.perSecond) * 1_000);
  }

  /** Whether the bucket is full again (an idle entry that can be dropped). */
  idle(): boolean {
    const now = this.now();
    return this.tokens + ((now - this.at) / 1_000) * this.perSecond >= this.burst;
  }
}

/** Token buckets per key, at most `maxKeys` of them; past that, full (idle) buckets are dropped first. */
export class KeyedBuckets {
  private readonly buckets = new Map<string, TokenBucket>();
  private readonly burst: number;
  private readonly perSecond: number;
  private readonly maxKeys: number;
  private readonly now: () => number;

  constructor(burst: number, perSecond: number, maxKeys: number, now: () => number = Date.now) {
    this.burst = burst;
    this.perSecond = perSecond;
    this.maxKeys = maxKeys;
    this.now = now;
  }

  get size(): number {
    return this.buckets.size;
  }

  /** Take one token for `key`; false when its bucket is empty or no room is left for a new key. */
  take(key: string): boolean {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      if (this.buckets.size >= this.maxKeys) {
        for (const [other, candidate] of this.buckets) if (candidate.idle()) this.buckets.delete(other);
        if (this.buckets.size >= this.maxKeys) return false;
      }
      bucket = new TokenBucket(this.burst, this.perSecond, this.now);
      this.buckets.set(key, bucket);
    }
    return bucket.take();
  }

  /** How long until `key` may take a token again, in ms; 1 s when the table had no room for it. */
  waitMs(key: string): number {
    const bucket = this.buckets.get(key);
    return bucket ? bucket.waitMs() : 1_000;
  }
}
