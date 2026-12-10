/**
 * Counting at the sidecar's doors (HS-10): failed handshakes per peer key, with a lockout, the
 * handshakes a key has open, and token buckets for request rates.
 *
 * Nothing here starts a timer: entries expire when they are next looked at, and the table of keys
 * is bounded. A key is what `hardening.ts` counts a client under: its peer (an address, or an IPv6
 * /64) and, when it sent one, its Origin. A web page in the operator's browser that guesses tokens
 * therefore locks out only its own origin, never Nerve's.
 */

export interface AuthThrottleOptions {
  /** Failed handshakes within `windowMs` that lock a key out. */
  maxFailures: number;
  windowMs: number;
  /** The first lockout; each further one within the same key's life doubles, up to 8 times as long. */
  lockoutMs: number;
  /** Handshakes one key may have open at once. */
  maxPendingPerKey: number;
  /** Keys tracked at once; past this, keys with nothing to remember are dropped first. */
  maxKeys: number;
  now?: () => number;
}

/** One admitted socket that has not finished its handshake. */
export interface Attempt {
  readonly key: string;
  settled: boolean;
}

interface KeyState {
  failures: number[];
  lockedUntil: number;
  /** Lockouts so far; the next one lasts `lockoutMs * 2^min(trips, 3)`. */
  trips: number;
  /** Open handshakes, oldest first. */
  pending: Set<Attempt>;
}

export type AdmitAttempt =
  | { ok: true; attempt: Attempt }
  | { ok: false; reason: 'locked' | 'pending' | 'busy'; retryAfterMs: number };

export interface FailureOutcome {
  /** This failure started a lockout of the key, for so long. */
  lockedForMs: number | null;
}

/**
 * Failed-handshake accounting. A socket is admitted with `begin`; a connect that passes every check
 * calls `succeed`; the socket's close calls `settle`, and a socket that closes without having
 * succeeded is a failure: a wrong token, a refused device, a timeout, junk.
 *
 * `succeed` cannot tell which of a key's open sockets it was told about, so it settles the oldest.
 * The count stays exact: every success settles one socket, every socket settles once. Only when a
 * client that has the token and one that does not share a key can a failure be counted when a later
 * socket closes rather than when its own did.
 */
export class AuthThrottle {
  private readonly options: Required<AuthThrottleOptions>;
  private readonly keys = new Map<string, KeyState>();

  constructor(options: AuthThrottleOptions) {
    this.options = { now: Date.now, ...options };
  }

  get size(): number {
    return this.keys.size;
  }

  /** Whether a key is locked out now, and for how much longer. */
  lockedFor(key: string): number {
    const state = this.keys.get(key);
    if (!state) return 0;
    return Math.max(0, state.lockedUntil - this.options.now());
  }

  /** Admit a new socket for `key`, or say why not. */
  begin(key: string): AdmitAttempt {
    const now = this.options.now();
    let state = this.keys.get(key);
    if (state && state.lockedUntil > now) return { ok: false, reason: 'locked', retryAfterMs: state.lockedUntil - now };
    if (state && state.pending.size >= this.options.maxPendingPerKey) return { ok: false, reason: 'pending', retryAfterMs: 1_000 };
    if (!state) {
      if (this.keys.size >= this.options.maxKeys && !this.evict(now)) return { ok: false, reason: 'busy', retryAfterMs: 1_000 };
      state = { failures: [], lockedUntil: 0, trips: 0, pending: new Set() };
      this.keys.set(key, state);
    }
    const attempt: Attempt = { key, settled: false };
    state.pending.add(attempt);
    return { ok: true, attempt };
  }

  /** A connect from `key` passed every check: the oldest open handshake of the key is settled. */
  succeed(key: string): void {
    const state = this.keys.get(key);
    if (!state) return;
    for (const attempt of state.pending) {
      attempt.settled = true;
      state.pending.delete(attempt);
      break;
    }
    // A client that gets in has shown the token: further lockouts of the key start short again
    state.trips = 0;
  }

  /** A socket closed. Unless a success settled it, that is a failed handshake of its key. */
  settle(attempt: Attempt): FailureOutcome {
    if (attempt.settled) return { lockedForMs: null };
    attempt.settled = true;
    const state = this.keys.get(attempt.key);
    if (!state) return { lockedForMs: null };
    state.pending.delete(attempt);
    return this.fail(state);
  }

  private fail(state: KeyState): FailureOutcome {
    const now = this.options.now();
    const since = now - this.options.windowMs;
    state.failures = state.failures.filter((at) => at > since);
    state.failures.push(now);
    if (state.failures.length < this.options.maxFailures) return { lockedForMs: null };
    const lockedForMs = this.options.lockoutMs * 2 ** Math.min(state.trips, 3);
    state.lockedUntil = now + lockedForMs;
    state.trips += 1;
    state.failures = [];
    return { lockedForMs };
  }

  /** Drop the keys with nothing left to remember; true when room was made. */
  private evict(now: number): boolean {
    const since = now - this.options.windowMs;
    for (const [key, state] of this.keys) {
      if (state.pending.size === 0 && state.lockedUntil <= now && state.failures.every((at) => at <= since)) this.keys.delete(key);
    }
    return this.keys.size < this.options.maxKeys;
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
}
