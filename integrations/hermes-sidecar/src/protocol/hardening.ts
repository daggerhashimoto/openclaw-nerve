/**
 * Protocol hardening (HS-10): who may reach the sidecar, with which credentials, and how much.
 *
 * The endpoint and the HTTP server ask these hooks at each door:
 *
 * - `admitSocket`, before a WebSocket upgrade: the peer and origin rules (peers.ts), the lockout of
 *   the client and of its peer, and the client's unfinished handshakes (throttle.ts). The cap on
 *   connections is the endpoint's (`limits`), which closes one past it with 1013.
 * - `admitConnect`, after the token matched: the role, the device block (device.ts) and the optional
 *   device allow-list. The verdict is recorded on `conn.device`. With the allow-list on, a connect
 *   needs a verified block from a listed device, and a refusal counts toward the client's lockout.
 *   With it off, the token is the credential: a block that does not verify is recorded as rejected
 *   and logged, and the client connects on its token, as it would have without a block. (Refusing
 *   it would lock a stock Nerve out: its proxy hands the refusal to the browser before it can retry
 *   without the block, and its own RPC connection never retries; docs/security.md.)
 * - `noteConnectAuthFailure` and `noteHttpAuthFailure`, told of a wrong or missing token on
 *   `connect` and on `/tools/invoke`: count toward the client's lockout. Only these failures and the
 *   allow-list's refusals count; a socket that closes before its connect got through (a reload, a
 *   timeout) does not, and a completed handshake (hello-ok sent) clears its client's count.
 * - `admitRequest`, before each request: the request rate of the connection, and the scope of a
 *   method OpenClaw decides per call (scopes.ts `requiredScope`).
 * - `admitHttp`, before `GET /health` and `POST /tools/invoke`: the same peer, origin and lockout
 *   rules, and a request rate per peer. `/tools/invoke` caps its body and checks the token itself
 *   (tools/invoke.ts), and the server tells `noteHttpAuthFailure` of a 401.
 * - `limits`: frame size, connections and requests in flight.
 *
 * A refusal says what kind of thing was refused (`not allowed`, `device signature invalid`, ...) and
 * never which part of a credential was wrong; the log says why. Nothing here starts a timer; what it
 * counts is bounded, and lives with the sidecar's context.
 *
 * The rules, their settings and what they do not cover are in docs/security.md.
 */
import type { IncomingMessage } from 'node:http';
import { implementedMethods, methodScope } from '../manifest.js';
import type { SidecarContext } from '../methods/context.js';
import type { ConnectAuthFailureHook, HttpAuthFailureHook } from '../server.js';
import { defineSettings, parseSettings, type SettingsSpec } from '../settings.js';
import type { Connection } from './connection.js';
import { verifyDeviceBlock } from './device.js';
import { ErrorCodes, type ErrorCode, type RequestFrame } from './frames.js';
import type { ConnectRequest, ConnectionPolicy } from './handshake.js';
import {
  cidrContains,
  hasForwardingHeaders,
  hostHeaderName,
  isBrowserRequest,
  isLiteralOrLoopbackHost,
  isLoopbackAddress,
  isLoopbackHostname,
  parseCidr,
  parseOrigin,
  peerBucket,
  type Cidr,
} from './peers.js';
import { requiredScope, scopeAllows, signedScopesOf } from './scopes.js';
import { AuthThrottle, KeyedBuckets, TokenBucket, type Attempt } from './throttle.js';

export interface Refusal {
  code: ErrorCode;
  /** Sent to the client: never a secret. */
  message: string;
  /** For `admitSocket` and `admitHttp`: the HTTP status (403 by default). */
  httpStatus?: number;
  /** For `admitRequest`: the client may send the same request again later (a rate limit). */
  retryable?: boolean;
  /**
   * When the client may try again: on a 429 of `admitSocket` or `admitHttp` it is sent as
   * `Retry-After` (server.ts), on an `admitRequest` refusal as the error's `retryAfterMs`.
   */
  retryAfterMs?: number;
}

/**
 * Who failed to authenticate on `connect`: the peer and the Origin it sent, as the socket had them.
 * The hardening counts the failure with `noteConnectAuthFailure` (the endpoint checks the token
 * before `admitConnect`, so this is how a wrong or missing one reaches it).
 */
export interface AuthFailure {
  remoteAddress: string | null | undefined;
  origin: string | null | undefined;
}

export interface EndpointLimits {
  policy?: Partial<ConnectionPolicy>;
  maxConnections?: number;
  maxInFlight?: number;
}

export interface Hardening {
  settings: SettingsSpec<unknown>;
  admitSocket(req: IncomingMessage, ctx: SidecarContext): Refusal | null;
  admitConnect(conn: Connection, request: ConnectRequest, ctx: SidecarContext): Refusal | null;
  admitRequest(conn: Connection, frame: RequestFrame, ctx: SidecarContext): Refusal | null;
  admitHttp(req: IncomingMessage, ctx: SidecarContext): Refusal | null;
  limits(ctx: SidecarContext): EndpointLimits;
}

/** The hooks this file fills: the seam's, and the authentication failures it is told of. */
export type HardeningHooks = Hardening & Required<HttpAuthFailureHook> & Required<ConnectAuthFailureHook>;

const KIB = 1024;
const MIB = 1024 * KIB;

/** Methods this sidecar implements (a disabled group's included): the ones `admitRequest` checks the dynamic scope of. */
const IMPLEMENTED: ReadonlySet<string> = new Set(implementedMethods());

/** Failed handshakes are counted over this window (OpenClaw's auth rate limiter uses 60 s too). */
export const AUTH_WINDOW_MS = 60_000;
/**
 * Failed connects of a peer's clients that never got in, as a multiple of the per-client limit, that
 * lock all such clients of the peer out (throttle.ts): rotating Origins buys no more guesses.
 */
export const GROUP_FAILURE_FACTOR = 10;
/** Handshakes one client key may have open at once. */
export const MAX_PENDING_PER_KEY = 16;
/** Client keys tracked for lockouts and HTTP rates. */
export const MAX_TRACKED_KEYS = 4_096;
/** `/health` and `/tools/invoke`, per peer: a burst, then a steady rate per second. */
export const HTTP_BURST = 60;
export const HTTP_PER_SECOND = 10;

export interface HardeningSettings {
  /** Device ids (lower-case hex); when any are set, only these devices connect. */
  allowedDevices: string[];
  /** Peers besides loopback that may connect, as address blocks. */
  allowedPeers: Cidr[];
  /** Origins a browser may connect from, besides a loopback page; when set, every Origin must be one. */
  allowedOrigins: string[];
  maxConnections: number;
  maxFrameBytes: number;
  maxInFlight: number;
  requestBurst: number;
  requestRate: number;
  authMaxFailures: number;
  authLockoutMs: number;
}

export const hardeningSettings = defineSettings('hardening', (read): HardeningSettings => {
  const allowedDevices = read.list('HERMES_SIDECAR_ALLOWED_DEVICES', {
    maxItems: 64,
    pattern: /^[0-9a-fA-F]{64}$/,
    patternHint: 'must hold device ids of 64 hex characters (the deviceId in Nerve\'s device-identity.json)',
  }).map((id) => id.toLowerCase());
  const allowedPeers: Cidr[] = [];
  for (const text of read.list('HERMES_SIDECAR_ALLOWED_PEERS', { maxItems: 64 })) {
    const block = parseCidr(text);
    if (!block) {
      read.problem('HERMES_SIDECAR_ALLOWED_PEERS must hold IP addresses or CIDR blocks (10.0.0.5, 100.64.0.0/10, fd00::/8)');
      allowedPeers.length = 0;
      break;
    }
    allowedPeers.push(block);
  }
  const allowedOrigins: string[] = [];
  for (const text of read.list('HERMES_SIDECAR_ALLOWED_ORIGINS', { maxItems: 64 })) {
    const origin = parseOrigin(text);
    if (!origin) {
      read.problem('HERMES_SIDECAR_ALLOWED_ORIGINS must hold http(s) origins: scheme, host and port, no path (https://nerve.example)');
      allowedOrigins.length = 0;
      break;
    }
    allowedOrigins.push(origin.origin);
  }
  return {
    allowedDevices,
    allowedPeers,
    allowedOrigins,
    maxConnections: read.integer('HERMES_SIDECAR_MAX_CONNECTIONS', { default: 64, min: 1, max: 1_024 }),
    maxFrameBytes: read.integer('HERMES_SIDECAR_MAX_FRAME_BYTES', { default: 8 * MIB, min: 64 * KIB, max: 64 * MIB }),
    maxInFlight: read.integer('HERMES_SIDECAR_MAX_IN_FLIGHT', { default: 64, min: 1, max: 1_024 }),
    requestBurst: read.integer('HERMES_SIDECAR_REQUEST_BURST', { default: 200, min: 1, max: 100_000 }),
    requestRate: read.integer('HERMES_SIDECAR_REQUEST_RATE', { default: 50, min: 1, max: 10_000 }),
    authMaxFailures: read.integer('HERMES_SIDECAR_AUTH_MAX_FAILURES', { default: 10, min: 1, max: 10_000 }),
    authLockoutMs: read.integer('HERMES_SIDECAR_AUTH_LOCKOUT_MS', { default: 300_000, min: 1_000, max: 86_400_000 }),
  };
});

/** What the hardening keeps for one running sidecar. */
interface Guard {
  settings: HardeningSettings;
  devices: ReadonlySet<string>;
  origins: ReadonlySet<string>;
  /** Host names of the allowed origins: a Host header naming one is not DNS rebinding. */
  originHosts: ReadonlySet<string>;
  throttle: AuthThrottle;
  http: KeyedBuckets;
  /** Devices already named in the log, so a reconnecting device is not logged every time. */
  devicesLogged: Set<string>;
  /** When each kind of refusal was last logged. */
  lastWarned: Map<string, number>;
  /**
   * Per client key, its connections that finished the handshake and whose socket has not closed
   * yet (a closing one included): they hold no handshake slot. At most one entry per connection.
   */
  connected: Map<string, number>;
}

const guards = new WeakMap<SidecarContext, Guard>();

function readSettings(ctx: SidecarContext): HardeningSettings {
  try {
    return ctx.settings.get(hardeningSettings);
  } catch {
    // Tests that replace the hardening's settings spec still get the defaults
    return parseSettings([hardeningSettings], {}).store.get(hardeningSettings);
  }
}

function guardFor(ctx: SidecarContext): Guard {
  let guard = guards.get(ctx);
  if (!guard) {
    const settings = readSettings(ctx);
    guard = {
      settings,
      devices: new Set(settings.allowedDevices),
      origins: new Set(settings.allowedOrigins),
      originHosts: new Set(settings.allowedOrigins.map((origin) => parseOrigin(origin)?.hostname).filter((h): h is string => Boolean(h))),
      throttle: new AuthThrottle({
        maxFailures: settings.authMaxFailures,
        maxGroupFailures: settings.authMaxFailures * GROUP_FAILURE_FACTOR,
        windowMs: AUTH_WINDOW_MS,
        lockoutMs: settings.authLockoutMs,
        maxPendingPerKey: MAX_PENDING_PER_KEY,
        maxKeys: MAX_TRACKED_KEYS,
      }),
      http: new KeyedBuckets(HTTP_BURST, HTTP_PER_SECOND, MAX_TRACKED_KEYS),
      devicesLogged: new Set(),
      lastWarned: new Map(),
      connected: new Map(),
    };
    guards.set(ctx, guard);
    watchHandshakes(ctx, guard);
  }
  return guard;
}

/**
 * What happens once a connection's handshake is complete: hello-ok has gone out and the hub marked
 * it ready (endpoint.ts). Only then is the client's failure count cleared and the client taken as
 * one that got in, and only then does the connection stop holding a handshake slot, until its
 * socket has closed. The hub lives as long as the context this guard belongs to.
 */
function watchHandshakes(ctx: SidecarContext, guard: Guard): void {
  ctx.hub.onReady((conn) => {
    const key = clientKey(conn.remoteAddress, conn.origin);
    guard.throttle.succeed(key);
    guard.connected.set(key, (guard.connected.get(key) ?? 0) + 1);
    conn.ws.once('close', () => {
      const left = (guard.connected.get(key) ?? 1) - 1;
      if (left > 0) guard.connected.set(key, left);
      else guard.connected.delete(key);
    });
  });
}

/** Log a refusal of one kind at most every 10 s, so a flood does not flood the log too. */
function warnSometimes(ctx: SidecarContext, guard: Guard, kind: string, message: string, fields: Record<string, unknown>): void {
  const now = Date.now();
  if (now - (guard.lastWarned.get(kind) ?? 0) < 10_000) return;
  guard.lastWarned.set(kind, now);
  ctx.log.warn(message, fields);
}

/** The Origin as the throttle keys and the log use it: cut the way the endpoint cuts `conn.origin`. */
function headerOrigin(req: IncomingMessage): string | null {
  const value = req.headers.origin;
  return typeof value === 'string' ? value.slice(0, 256) : null;
}

/** The whole Origin header, for the origin rule: a cut one could match an allowed origin it is not. */
function fullOrigin(req: IncomingMessage): string | null {
  const value = req.headers.origin;
  return typeof value === 'string' ? value : null;
}

/** What failures and rates are counted under: the peer, and the Origin when one was sent. */
export function clientKey(remoteAddress: string | null | undefined, origin: string | null): string {
  const peer = peerBucket(remoteAddress);
  return origin === null ? peer : `${peer} ${origin.toLowerCase()}`;
}

const NOT_ALLOWED: Refusal = { code: ErrorCodes.FORBIDDEN, message: 'not allowed', httpStatus: 403 };
const ORIGIN_NOT_ALLOWED: Refusal = { code: ErrorCodes.FORBIDDEN, message: 'origin not allowed', httpStatus: 403 };

/**
 * The peer rule: loopback, or an address in HERMES_SIDECAR_ALLOWED_PEERS. A request that came
 * through a reverse proxy (forwarding headers) is not loopback: its proxy's address must be listed.
 */
function peerAllowed(req: IncomingMessage, guard: Guard): boolean {
  const address = req.socket.remoteAddress;
  const listed = guard.settings.allowedPeers.some((block) => cidrContains(block, address));
  if (hasForwardingHeaders(req)) return listed;
  return isLoopbackAddress(address) || listed;
}

/**
 * The origin rule.
 *
 * - No Origin: not a browser page (a CLI, a script), unless fetch metadata says it is one.
 * - A browser (fetch metadata): its page must be a loopback page reached from loopback, or listed.
 * - Not a browser but an Origin: Nerve's server sends the page's origin on its own connections and
 *   proxied ones. Accepted, unless HERMES_SIDECAR_ALLOWED_ORIGINS is set, which makes every Origin
 *   count, browser or not (it also covers browsers too old to send fetch metadata).
 * - DNS rebinding: a browser, or any request whose Origin names the Host it was sent to, must have
 *   sent an IP address or a loopback name as its Host (or an allowed origin's host).
 */
function originRefusal(req: IncomingMessage, guard: Guard): Refusal | null {
  const raw = fullOrigin(req);
  const browser = isBrowserRequest(req);
  const parsed = raw === null ? null : parseOrigin(raw);
  const host = typeof req.headers.host === 'string' ? req.headers.host : undefined;
  const sameHost = parsed !== null && host !== undefined && parsed.host === host.trim().toLowerCase();
  if ((browser || sameHost) && !isLiteralOrLoopbackHost(host)) {
    const name = hostHeaderName(host);
    if (!name || !guard.originHosts.has(name)) return ORIGIN_NOT_ALLOWED;
  }
  if (raw === null) return null;
  const localPage = parsed !== null && isLoopbackHostname(parsed.hostname) && isLoopbackAddress(req.socket.remoteAddress) && !hasForwardingHeaders(req);
  const listed = parsed !== null && guard.origins.has(parsed.origin);
  if (guard.origins.size > 0 || browser) return localPage || listed ? null : ORIGIN_NOT_ALLOWED;
  return null;
}

/** Count one authentication failure, and log a lockout it starts. */
function countFailure(ctx: SidecarContext, guard: Guard, key: string, group: string): void {
  const outcome = guard.throttle.fail(key, group);
  if (outcome.lockedForMs !== null) {
    ctx.log.warn('too many failed connects; client locked out', { client: key, for: retryText(outcome.lockedForMs) });
  }
  if (outcome.groupLockedForMs !== null) {
    ctx.log.warn('too many failed connects from one peer\'s clients; clients of it that never got in are locked out', { peer: group, for: retryText(outcome.groupLockedForMs) });
  }
}

/** A device the allow-list refuses: an authentication failure of the client. */
function refuseDevice(ctx: SidecarContext, conn: Connection, guard: Guard, refusal: Refusal): Refusal {
  countFailure(ctx, guard, clientKey(conn.remoteAddress, conn.origin), peerBucket(conn.remoteAddress));
  return refusal;
}

function retryText(ms: number): string {
  return `${Math.max(1, Math.ceil(ms / 1_000))} s`;
}

export const hardening: HardeningHooks = {
  settings: hardeningSettings,

  admitSocket(req, ctx) {
    const guard = guardFor(ctx);
    const peer = req.socket.remoteAddress ?? 'unknown';
    if (!peerAllowed(req, guard)) {
      warnSometimes(ctx, guard, 'peer', 'connection refused: peer not allowed; list it in HERMES_SIDECAR_ALLOWED_PEERS to let it in', { peer, forwarded: hasForwardingHeaders(req) });
      return NOT_ALLOWED;
    }
    const refused = originRefusal(req, guard);
    if (refused) {
      warnSometimes(ctx, guard, 'origin', 'connection refused: origin not allowed', { peer, origin: headerOrigin(req), browser: isBrowserRequest(req) });
      return refused;
    }
    const key = clientKey(req.socket.remoteAddress, headerOrigin(req));
    const group = peerBucket(req.socket.remoteAddress);
    // Its connections that finished the handshake hold no handshake slot, while they close too
    const connected = guard.connected.get(key) ?? 0;
    const admitted = guard.throttle.begin(key, group, connected);
    if (!admitted.ok) {
      if (admitted.reason === 'locked' || admitted.reason === 'group-locked') {
        const who = admitted.reason === 'locked' ? 'this client' : 'this peer\'s new clients';
        warnSometimes(ctx, guard, admitted.reason, `connection refused: too many failed connects from ${who}`, { client: key, retryAfter: retryText(admitted.retryAfterMs) });
        return { code: ErrorCodes.UNAVAILABLE, message: `too many failed attempts; try again in ${retryText(admitted.retryAfterMs)}`, httpStatus: 429, retryAfterMs: admitted.retryAfterMs };
      }
      warnSometimes(ctx, guard, admitted.reason, 'connection refused: too many unfinished handshakes', { client: key });
      return { code: ErrorCodes.UNAVAILABLE, message: 'too many connections being opened; try again shortly', httpStatus: admitted.reason === 'busy' ? 503 : 429, retryAfterMs: admitted.retryAfterMs };
    }
    // A socket that closes before its connect got through (a reload, a timeout) is not a failure:
    // it gives its handshake slot back. Failures are counted where they happen (the note hooks,
    // admitConnect)
    const attempt: Attempt = admitted.attempt;
    req.socket.once('close', () => guard.throttle.settle(attempt));
    return null;
  },

  admitConnect(conn, request, ctx) {
    const guard = guardFor(ctx);
    if (request.role !== 'operator') {
      ctx.log.warn('connect refused: role not supported', { conn: conn.id, role: request.role });
      return { code: ErrorCodes.FORBIDDEN, message: 'role not supported' };
    }
    // The block signs the scope list as the client sent it, not the granted one. A sent list that
    // could not be kept (too long, an entry too long or not a string) cannot be checked, so a block
    // sent with it does not verify; with the allow-list off the client still gets in on its token
    const signedScopes = signedScopesOf(request.scopes);
    const verdict = signedScopes === null && request.device.status === 'unverified'
      ? { status: 'rejected' as const, reason: 'malformed' as const, device: request.device.device }
      : verifyDeviceBlock({
        verdict: request.device,
        challengeNonce: conn.nonce,
        clientId: request.clientId,
        clientMode: request.clientMode,
        role: request.role,
        scopes: signedScopes ?? [],
        token: request.token,
      });
    conn.device = verdict;
    const allowList = guard.devices.size > 0;
    const rejected = verdict.status === 'rejected'
      ? { reason: verdict.reason, ...(verdict.device ? { device: verdict.device.id.slice(0, 64) } : {}) }
      : null;
    // A refusal below names no close reason Nerve's proxy retries on (the endpoint closes with
    // `refused`): a retry without the block would only be refused again
    if (allowList) {
      if (rejected) {
        ctx.log.warn('connect refused: device block did not verify', { conn: conn.id, client: request.clientId, ...rejected });
        return refuseDevice(ctx, conn, guard, { code: ErrorCodes.INVALID_REQUEST, message: 'device signature invalid' });
      }
      if (verdict.status !== 'verified') {
        ctx.log.warn('connect refused: the device allow-list is on and the client sent no device block', { conn: conn.id, client: request.clientId });
        return refuseDevice(ctx, conn, guard, { code: ErrorCodes.FORBIDDEN, message: 'device identity required' });
      }
      if (!guard.devices.has(verdict.device.id)) {
        ctx.log.warn('connect refused: device not in HERMES_SIDECAR_ALLOWED_DEVICES', { conn: conn.id, client: request.clientId, device: verdict.device.id });
        return refuseDevice(ctx, conn, guard, { code: ErrorCodes.FORBIDDEN, message: 'device not allowed' });
      }
    } else if (rejected) {
      // The token is the credential: the client gets what its token gives, as without a block
      warnSometimes(ctx, guard, 'device-rejected', 'device block did not verify; the client connected on its token alone (with HERMES_SIDECAR_ALLOWED_DEVICES set it would be refused)', { conn: conn.id, client: request.clientId, ...rejected });
    } else if (verdict.status === 'verified' && !guard.devicesLogged.has(verdict.device.id) && guard.devicesLogged.size < 64) {
      guard.devicesLogged.add(verdict.device.id);
      ctx.log.info('client device verified; to let only known devices connect, list them in HERMES_SIDECAR_ALLOWED_DEVICES', { device: verdict.device.id });
    }
    // The client's count is cleared once the handshake is complete (watchHandshakes), not here:
    // hello-ok can still fail to go out
    return null;
  },

  admitRequest(conn, frame, ctx) {
    const guard = guardFor(ctx);
    const own = conn.data('hardening', () => ({ requests: new TokenBucket(guard.settings.requestBurst, guard.settings.requestRate) }));
    if (!own.requests.take()) {
      warnSometimes(ctx, guard, 'rate', 'request refused: rate limit', { conn: conn.id, method: frame.method });
      // Retryable, as the core's in-flight refusal is: the same request goes through once the bucket refills
      return { code: ErrorCodes.UNAVAILABLE, message: 'rate limit exceeded; retry shortly', retryable: true, retryAfterMs: own.requests.waitMs() };
    }
    const scope = methodScope(frame.method);
    // Only for a method this sidecar implements, so an unadvertised one still answers `unknown method`
    if (scope === 'dynamic' && IMPLEMENTED.has(frame.method)) {
      const needed = requiredScope(frame.method, frame.params, scope);
      if (!scopeAllows(conn.scopes, needed)) return { code: ErrorCodes.FORBIDDEN, message: `missing scope: ${needed}` };
    }
    return null;
  },

  admitHttp(req, ctx) {
    const guard = guardFor(ctx);
    const peer = req.socket.remoteAddress ?? 'unknown';
    if (!peerAllowed(req, guard)) {
      warnSometimes(ctx, guard, 'peer', 'HTTP request refused: peer not allowed; list it in HERMES_SIDECAR_ALLOWED_PEERS to let it in', { peer, forwarded: hasForwardingHeaders(req) });
      return NOT_ALLOWED;
    }
    const refused = originRefusal(req, guard);
    if (refused) {
      warnSometimes(ctx, guard, 'origin', 'HTTP request refused: origin not allowed', { peer, origin: headerOrigin(req), browser: isBrowserRequest(req) });
      return refused;
    }
    // A client locked out on the socket is locked out here too, by its own lockout or its peer's (a
    // client picks its own Origin, so a new one must not buy more guesses at /tools/invoke). The rate
    // is per peer for the same reason
    const key = clientKey(req.socket.remoteAddress, headerOrigin(req));
    const bucket = peerBucket(req.socket.remoteAddress);
    const locked = guard.throttle.lockedFor(key, bucket);
    if (locked > 0) return { code: ErrorCodes.UNAVAILABLE, message: `too many failed attempts; try again in ${retryText(locked)}`, httpStatus: 429, retryAfterMs: locked };
    if (!guard.http.take(bucket)) {
      warnSometimes(ctx, guard, 'http-rate', 'HTTP request refused: rate limit', { client: key });
      return { code: ErrorCodes.UNAVAILABLE, message: 'rate limit exceeded; retry shortly', httpStatus: 429, retryAfterMs: guard.http.waitMs(bucket) };
    }
    return null;
  },

  noteConnectAuthFailure(failure, ctx) {
    const origin = typeof failure.origin === 'string' ? failure.origin.slice(0, 256) : null;
    countFailure(ctx, guardFor(ctx), clientKey(failure.remoteAddress, origin), peerBucket(failure.remoteAddress));
  },

  noteHttpAuthFailure(req, ctx) {
    countFailure(ctx, guardFor(ctx), clientKey(req.socket.remoteAddress, headerOrigin(req)), peerBucket(req.socket.remoteAddress));
  },

  limits(ctx) {
    const { settings } = guardFor(ctx);
    return {
      policy: { maxPayload: settings.maxFrameBytes },
      maxConnections: settings.maxConnections,
      maxInFlight: settings.maxInFlight,
    };
  },
};

