/**
 * The WebSocket endpoint: handshake, dispatch, heartbeat, tick and shutdown for every connection.
 *
 * - A new socket gets `connect.challenge` and has a few seconds to send `connect`.
 * - `connect` needs the sidecar token (constant-time compare). A bad or missing token, a protocol
 *   mismatch or any other request first is answered with an error, and the socket is closed.
 * - After hello-ok, a request is dispatched to its registered handler if the connection holds the
 *   scope the method needs; an unregistered method answers `unknown method: <name>`.
 * - Every `tickIntervalMs` each ready connection gets `tick`; a socket that misses two pings is
 *   terminated.
 */
import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { RawData, WebSocket } from 'ws';
import type { Logger } from '../log.js';
import { Connection } from './connection.js';
import { verifyDeviceBlock } from './device.js';
import type { FrameLog } from './frameLog.js';
import {
  ErrorCodes,
  MethodError,
  errorResponse,
  invalidRequest,
  okResponse,
  parseInboundFrame,
  unknownMethodError,
  type ErrorCode,
  type ErrorShape,
  type RequestFrame,
} from './frames.js';
import { buildHelloOk, parseConnectParams, tokenMatches, unauthorizedError, type ConnectionPolicy, type ConnectRequest } from './handshake.js';
import type { ConnectionHub } from './hub.js';
import type { CallInfo, MethodRegistry } from './registry.js';
import { scopeAllows } from './scopes.js';

/** Events the protocol layer sends itself. */
export const PROTOCOL_EVENTS = ['connect.challenge', 'tick', 'shutdown'] as const;

/**
 * The close reasons a refused connect may give (always with code 1008). Nerve's proxy
 * (server/lib/ws-proxy.ts, its gateway `close` handler) connects again without its device block
 * when a 1008 close reason holds one of these, as it does with an OpenClaw gateway. Any other
 * reason a refusal names is sent as `refused`: a close reason is never free text.
 */
export const CONNECT_CLOSE_REASONS = ['device token mismatch', 'device signature invalid', 'unknown device', 'pairing required'] as const;
export type ConnectCloseReason = (typeof CONNECT_CLOSE_REASONS)[number];

/**
 * A refused connect: the error `connect` is answered with, and the close reason. Only a
 * `ConnectCloseReason` is sent as one; any other string, or none, closes with `refused`.
 */
export interface ConnectRefusal {
  code: ErrorCode;
  message: string;
  closeReason?: string;
}

/** A frame before `connect` is at most this long, as on an OpenClaw gateway: the client has not shown the token yet. */
export const MAX_PRECONNECT_FRAME_BYTES = 64 * 1024;

export interface EndpointOptions<Ctx> {
  registry: MethodRegistry<Ctx>;
  ctx: Ctx;
  hub: ConnectionHub;
  token: string;
  policy: ConnectionPolicy;
  log: Logger;
  /** `server.version` in hello-ok. */
  serverVersion: () => string;
  startedAt: number;
  frameLog?: FrameLog | null;
  /** Maps an error a handler threw that is not a MethodError (a Hermes failure, say); null for "internal". */
  mapError?: (err: unknown) => ErrorShape | null;
  challengeTimeoutMs?: number;
  maxConnections?: number;
  maxInFlight?: number;
  /** After the token matched, before hello-ok: a refusal closes the socket (hardening.ts), with its close reason. */
  admitConnect?: (conn: Connection, request: ConnectRequest) => ConnectRefusal | null;
  /** Told of each connect refused for a wrong or missing token (the hardening counts them). Must not throw; a throw is logged. */
  onConnectAuthFailure?: (conn: Connection) => void;
  /** Before a request is dispatched: a refusal answers it, and the connection goes on. */
  admitRequest?: (conn: Connection, frame: RequestFrame) => { code: ErrorCode; message: string; retryable?: boolean; retryAfterMs?: number } | null;
}

export class GatewayEndpoint<Ctx> {
  private readonly options: EndpointOptions<Ctx>;
  private timer: ReturnType<typeof setInterval> | null = null;
  private closing = false;
  /** Frames being handled (a request's handler may still be running): close waits for them. */
  private readonly inflight = new Set<Promise<void>>();

  constructor(options: EndpointOptions<Ctx>) {
    this.options = options;
  }

  /** Start the tick and heartbeat timer. */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.beat(), this.options.policy.tickIntervalMs);
    this.timer.unref();
  }

  /** Take a newly upgraded socket. */
  handle(ws: WebSocket, req: IncomingMessage): void {
    const { hub, log } = this.options;
    if (this.closing) {
      ws.close(1012, 'shutting down');
      return;
    }
    if (hub.size >= (this.options.maxConnections ?? 64)) {
      ws.close(1013, 'too many connections');
      return;
    }
    const conn = new Connection(randomUUID().slice(0, 8), ws, randomUUID(), {
      maxBufferedBytes: this.options.policy.maxBufferedBytes,
      frameLog: this.options.frameLog,
    });
    conn.remoteAddress = req.socket.remoteAddress ?? null;
    conn.origin = typeof req.headers.origin === 'string' ? req.headers.origin.slice(0, 256) : null;
    hub.add(conn);
    log.debug('connection opened', { conn: conn.id, from: conn.remoteAddress, origin: conn.origin });

    const challengeTimer = setTimeout(() => {
      if (!conn.ready) conn.close(1008, 'connect timeout');
    }, this.options.challengeTimeoutMs ?? 10_000);
    challengeTimer.unref();

    ws.on('pong', () => { conn.alive = true; });
    ws.on('error', (err) => log.debug('socket error', { conn: conn.id, error: err.message }));
    ws.on('close', () => {
      clearTimeout(challengeTimer);
      conn.phase = 'closed';
      hub.delete(conn);
      log.debug('connection closed', { conn: conn.id });
    });
    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (isBinary) {
        conn.close(1003, 'binary frames are not supported');
        return;
      }
      if (!conn.ready && rawLength(data) > MAX_PRECONNECT_FRAME_BYTES) {
        conn.close(1009, 'frame too large before connect');
        return;
      }
      const work = this.onMessage(conn, rawText(data), () => clearTimeout(challengeTimer))
        .catch((err: unknown) => log.error('frame handling failed', { conn: conn.id, error: err }));
      this.inflight.add(work);
      void work.finally(() => this.inflight.delete(work));
    });

    conn.sendEvent('connect.challenge', { nonce: conn.nonce, ts: Date.now() });
  }

  private async onMessage(conn: Connection, raw: string, connected: () => void): Promise<void> {
    if (conn.phase === 'closed') return;
    const parsed = parseInboundFrame(raw);
    if (!parsed.ok) {
      // The reason only: a frame that did not parse cannot be redacted field by field, so its text is not kept
      this.options.frameLog?.write('in', conn.id, { rejected: parsed.reason, bytes: Buffer.byteLength(raw) });
      if (parsed.id) conn.send(errorResponse(parsed.id, invalidRequest(parsed.reason).toShape()));
      if (!conn.ready) conn.close(1008, 'invalid frame');
      return;
    }
    const frame = parsed.frame;
    this.options.frameLog?.write('in', conn.id, frame);
    if (!conn.ready) {
      this.connect(conn, frame);
      if (conn.ready) connected();
      return;
    }
    await this.dispatch(conn, frame);
  }

  private connect(conn: Connection, frame: RequestFrame): void {
    const fail = (error: MethodError, reason: string) => {
      conn.send(errorResponse(frame.id, error.toShape()));
      conn.close(1008, reason);
    };
    if (frame.method !== 'connect') {
      fail(invalidRequest('connect first'), 'connect first');
      return;
    }
    let request;
    try {
      request = parseConnectParams(frame.params);
    } catch (err) {
      fail(err instanceof MethodError ? err : invalidRequest('invalid connect params'), 'invalid connect');
      return;
    }
    if (!tokenMatches(request.token, this.options.token)) {
      this.options.log.warn('connect refused: bad or missing token', { conn: conn.id, client: request.clientId });
      try {
        this.options.onConnectAuthFailure?.(conn);
      } catch (err) {
        this.options.log.error('connect auth failure hook failed', { error: err });
      }
      fail(unauthorizedError(), 'unauthorized');
      return;
    }
    conn.device = verifyDeviceBlock({
      verdict: request.device,
      challengeNonce: conn.nonce,
      clientId: request.clientId,
      clientMode: request.clientMode,
      role: request.role,
      scopes: request.scopes,
    });
    conn.scopes = new Set(request.scopes);
    conn.clientId = request.clientId;
    conn.instanceId = request.instanceId;
    const refusal = this.options.admitConnect?.(conn, request) ?? null;
    if (refusal) {
      const reason = refusal.closeReason !== undefined && (CONNECT_CLOSE_REASONS as readonly string[]).includes(refusal.closeReason) ? refusal.closeReason : 'refused';
      this.options.log.warn('connect refused', { conn: conn.id, client: request.clientId, code: refusal.code, reason });
      fail(new MethodError(refusal.code, refusal.message), reason);
      return;
    }
    const { registry, policy, startedAt, serverVersion } = this.options;
    const sent = conn.send(okResponse(frame.id, buildHelloOk({
      connId: conn.id,
      serverVersion: serverVersion(),
      methods: registry.methods(),
      events: registry.events(),
      scopes: request.scopes,
      role: request.role,
      uptimeMs: Date.now() - startedAt,
      policy,
    })));
    // A hello-ok the outbound budget refused closed the socket: no connection to report
    if (!sent) return;
    conn.phase = 'ready';
    this.options.hub.markReady(conn);
    this.options.log.info('client connected', {
      conn: conn.id,
      client: request.clientId,
      mode: request.clientMode,
      device: conn.device.status,
    });
  }

  private async dispatch(conn: Connection, frame: RequestFrame): Promise<void> {
    const { registry, ctx, log } = this.options;
    if (frame.method === 'connect') {
      conn.send(errorResponse(frame.id, invalidRequest('already connected').toShape()));
      return;
    }
    const refusal = this.options.admitRequest?.(conn, frame) ?? null;
    if (refusal) {
      conn.send(errorResponse(frame.id, new MethodError(refusal.code, refusal.message, {
        ...(refusal.retryable !== undefined ? { retryable: refusal.retryable } : {}),
        ...(waitOf(refusal.retryAfterMs) !== undefined ? { retryAfterMs: waitOf(refusal.retryAfterMs) } : {}),
      }).toShape()));
      return;
    }
    const method = registry.lookup(frame.method);
    if (!method) {
      conn.send(errorResponse(frame.id, unknownMethodError(frame.method).toShape()));
      return;
    }
    if (!scopeAllows(conn.scopes, method.scope)) {
      conn.send(errorResponse(frame.id, new MethodError(ErrorCodes.FORBIDDEN, `missing scope: ${method.scope}`).toShape()));
      return;
    }
    if (conn.inFlight >= (this.options.maxInFlight ?? 64)) {
      conn.send(errorResponse(frame.id, new MethodError(ErrorCodes.UNAVAILABLE, 'too many requests in flight', { retryable: true }).toShape()));
      return;
    }
    const after: Array<() => void> = [];
    const call: CallInfo = {
      connId: conn.id,
      scopes: conn.scopes,
      afterResponse: (fn) => { after.push(fn); },
      connection: conn,
    };
    conn.inFlight += 1;
    try {
      const payload = await method.handler(frame.params, ctx, call);
      conn.send(okResponse(frame.id, payload));
    } catch (err) {
      conn.send(errorResponse(frame.id, this.errorShape(err, frame.method)));
    } finally {
      conn.inFlight -= 1;
    }
    for (const fn of after) {
      try {
        fn();
      } catch (err) {
        log.error('after-response hook failed', { method: frame.method, error: err });
      }
    }
  }

  private errorShape(err: unknown, method: string): ErrorShape {
    if (err instanceof MethodError) return err.toShape();
    const mapped = this.options.mapError?.(err);
    if (mapped) return mapped;
    this.options.log.error('method failed', { method, error: err });
    return { code: ErrorCodes.INTERNAL, message: 'internal error' };
  }

  private beat(): void {
    const now = Date.now();
    for (const conn of this.options.hub.all()) {
      if (!conn.alive) {
        conn.ws.terminate();
        continue;
      }
      conn.alive = false;
      try {
        conn.ws.ping();
      } catch {
        conn.ws.terminate();
        continue;
      }
      if (conn.ready) conn.sendEvent('tick', { ts: now });
    }
  }

  /**
   * Tell every client the sidecar is going away, close the sockets (1012, cut after `timeoutMs`),
   * then wait (bounded by `timeoutMs` too) for the frames still being handled: a request's handler
   * finishes before the state and Hermes are closed under it.
   */
  async close(reason = 'sidecar stopping', timeoutMs = 2_000): Promise<void> {
    this.closing = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const conns = this.options.hub.all();
    for (const conn of conns) {
      if (conn.ready) conn.sendEvent('shutdown', { reason });
    }
    await Promise.all(conns.map((conn) => new Promise<void>((resolve) => {
      if (conn.ws.readyState === 3 /* CLOSED */) return resolve();
      const timer = setTimeout(() => { conn.ws.terminate(); resolve(); }, timeoutMs);
      timer.unref();
      conn.ws.once('close', () => { clearTimeout(timer); resolve(); });
      conn.close(1012, 'service restart');
    })));
    if (this.inflight.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled([...this.inflight]),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
    ]);
    if (timer) clearTimeout(timer);
  }
}

/** A refusal's wait as it goes to the client: a whole, non-negative number of milliseconds, or none. */
export function waitOf(ms: unknown): number | undefined {
  return typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? Math.ceil(ms) : undefined;
}

/** The byte length of a received message, without decoding it. */
function rawLength(data: RawData): number {
  if (typeof data === 'string') return Buffer.byteLength(data);
  if (Array.isArray(data)) return data.reduce((sum, part) => sum + part.length, 0);
  return data instanceof ArrayBuffer ? data.byteLength : data.length;
}

function rawText(data: RawData): string {
  if (typeof data === 'string') return data;
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return data.toString('utf8');
}
