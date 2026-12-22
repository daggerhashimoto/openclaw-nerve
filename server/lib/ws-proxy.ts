/**
 * WebSocket proxy — bridges browser clients to the OpenClaw gateway.
 *
 * Clients connect to `ws(s)://host:port/ws?target=<gateway-ws-url>` and this
 * module opens a corresponding connection to the gateway, relaying messages
 * bidirectionally. During the connect handshake, injects Nerve's Ed25519-signed
 * device identity so the gateway grants operator.read/write scopes.
 *
 * On the first ever connection the gateway creates a pending pairing request.
 * The user must approve it once via `openclaw devices approve <requestId>`.
 * If the device is rejected for any reason, the proxy retries without device
 * identity — the browser still connects but with reduced (token-only) scopes.
 * @module
 */

import type { Server as HttpsServer } from 'node:https';
import type { Server as HttpServer } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { hasSessionFences } from './gateway-support.js';
import { config, WS_ALLOWED_HOSTS, SESSION_COOKIE_NAME } from './config.js';
import { verifySession, parseSessionCookie } from './session.js';
import { createDeviceBlock, getDeviceIdentity } from './device-identity.js';
import { canInjectGatewayToken } from './trust-utils.js';
import { isAllowedOrigin, isLocalHost } from './origin-utils.js';
import { BoundedWebSocketSender } from './ws-backpressure.js';
import type { Session, SessionListPrefix } from '../../src/session.js';

/** @internal — exported for test overrides */
export const _internals = { challengeTimeoutMs: 5_000 };

/** Whether a ws(s) or http(s) URL uses TLS. */
function isSecureScheme(url: URL): boolean {
  return url.protocol === 'wss:' || url.protocol === 'https:';
}

/** Port a ws(s) or http(s) URL connects to, filling in the scheme default. */
function effectivePort(url: URL): string {
  if (url.port) return url.port;
  return isSecureScheme(url) ? '443' : '80';
}

/**
 * Whether a proxy target is the gateway configured in GATEWAY_URL.
 *
 * Compares host, port and TLS use, so the http(s) GATEWAY_URL matches its
 * ws(s) endpoint. localhost, 127.0.0.1 and ::1 count as one host, as they do
 * for the origin allowlist and for the client's official-gateway check
 * (src/lib/gatewayUrls.ts); gatewayRelayUrl then connects such an alias to the
 * configured host itself. An unparseable GATEWAY_URL matches nothing.
 */
export function isConfiguredGatewayTarget(targetUrl: URL): boolean {
  let gatewayUrl: URL;
  try {
    gatewayUrl = new URL(config.gatewayUrl);
  } catch {
    return false;
  }
  const sameHost = gatewayUrl.hostname === targetUrl.hostname
    || (isLocalHost(gatewayUrl.hostname) && isLocalHost(targetUrl.hostname));
  // The token must not leave over plain ws:// when GATEWAY_URL uses TLS.
  return sameHost
    && isSecureScheme(gatewayUrl) === isSecureScheme(targetUrl)
    && effectivePort(gatewayUrl) === effectivePort(targetUrl);
}

/**
 * The URL the proxy should open for a target. A target that names the
 * configured gateway by a loopback alias (localhost for 127.0.0.1, say) is
 * pinned to the host GATEWAY_URL names, so an injected token only ever reaches
 * the listener the server's own gateway calls use, never another process on a
 * different loopback address. Every other target is returned unchanged.
 */
export function gatewayRelayUrl(targetUrl: URL): URL {
  if (!isConfiguredGatewayTarget(targetUrl)) return targetUrl;
  const gatewayHost = new URL(config.gatewayUrl).hostname;
  if (gatewayHost === targetUrl.hostname) return targetUrl;
  const pinned = new URL(targetUrl.toString());
  pinned.hostname = gatewayHost;
  return pinned;
}

/** Active WSS instances — used for graceful shutdown */
const activeWssInstances: WebSocketServer[] = [];

// Session lists and history are mostly repeated JSON. Leave small updates and
// oversized attachment frames out of the compression queue.
const MIN_DEFLATE_BYTES = 32 * 1024;
const MAX_DEFLATE_BYTES = 2 * 1024 * 1024;

// Keep every Session field, projecting native roster facts separately. The gateway's smaller row
// modes omit model controls or parent links. Force new fields to be considered here.
const SESSION_LIST_PREFIX: SessionListPrefix = 'nerve.sessions.v3:';
// v2 clients predate the access fields and ignore them, so they get the same projection.
const PREVIOUS_LIST_PREFIX = 'nerve.sessions.v2:';
const LEGACY_LIST_PREFIX = 'nerve.sessions.v1:';
const SESSION_FIELDS = Object.keys({
  sessionKey: true, key: true, id: true, label: true, identityName: true,
  state: true, agentState: true, busy: true, processing: true, status: true,
  lastActivity: true, updatedAt: true, abortedLastRun: true, suppressErrorNotice: true,
  model: true, thinking: true, thinkingLevel: true, thinkingLevels: true,
  thinkingOptions: true, thinkingDefault: true, modelProvider: true, modelInherited: true,
  agentRuntime: true, modelSelectionLocked: true, runtimeSelectionLocked: true,
  totalTokens: true, contextTokens: true, inputTokens: true, outputTokens: true,
  parentSessionKey: true, parentId: true, channel: true, kind: true, displayName: true,
  startedAt: true, endedAt: true, hasActiveRun: true, lastRunError: true, lastActivityAt: true,
  spawnedBy: true, createdVia: true, lastChannel: true, participants: true,
} satisfies Record<Exclude<keyof Session, 'sessionId' | 'activeRunIds' | 'agentStatus' | 'invitedAccess' | 'sharingRole' | 'sendDisabledReason'>, true>);

const ATTENTION = new Set(['hand', 'key', 'alert', 'flag', 'lock', 'hourglass']);

/** Never forward arbitrary nested fields or claim an incomplete set of exact IDs. */
function projectRosterFacts(row: Session, projected: Record<string, unknown>) {
  if (typeof row.sessionId === 'string' && row.sessionId.trim()) projected.sessionId = row.sessionId;
  if (Array.isArray(row.activeRunIds) && row.activeRunIds.every(id => typeof id === 'string' && id.trim())) {
    projected.activeRunIds = row.activeRunIds;
  }
  if (typeof row.invitedAccess === 'string') projected.invitedAccess = row.invitedAccess;
  if (typeof row.sharingRole === 'string') projected.sharingRole = row.sharingRole;
  if (typeof row.sendDisabledReason === 'string') projected.sendDisabledReason = row.sendDisabledReason;
  const status = row.agentStatus;
  if (typeof status?.note !== 'string' || (status.expiresAt !== undefined && !Number.isFinite(status.expiresAt))) return;
  // Gateway 2026.12.12 limits notes to 120 UTF-16 units. Do not split a surrogate pair.
  const note = status.note.slice(0, 120).replace(/[\uD800-\uDBFF]$/, '');
  if (!note.trim()) return;
  projected.agentStatus = {
    note, expiresAt: status.expiresAt,
    ...(status.attention && ATTENTION.has(status.attention) ? { attention: status.attention } : {}),
  } satisfies Session['agentStatus'];
}

/** Project opted-in list and subscription replies. Leave all other frames intact. */
function projectSessionList(data: Buffer | string, bytes: number): Buffer | string {
  // Gateway response IDs normally precede the payload. Skip parsing unrelated
  // traffic, including history and attachments that mention the marker in their body.
  const header = typeof data === 'string' ? data.slice(0, 256) : data.subarray(0, 256);
  const modern = [SESSION_LIST_PREFIX, PREVIOUS_LIST_PREFIX].find(marker => header.includes(marker));
  const current = modern !== undefined;
  if (!current && (bytes < MIN_DEFLATE_BYTES || !header.includes(LEGACY_LIST_PREFIX))) return data;
  const prefix = modern ?? LEGACY_LIST_PREFIX;
  try {
    const reply = JSON.parse(data.toString());
    if (reply?.type !== 'res' || reply.ok !== true || typeof reply.id !== 'string'
      || !reply.id.startsWith(prefix) || !/^\d+$/.test(reply.id.slice(prefix.length))) return data;
    const list = current && reply.payload?.subscribed === true ? reply.payload.list : reply.payload;
    const rows = list?.sessions;
    if (!Array.isArray(rows) || !rows.length || rows.length > 1000) return data;
    for (const [i, row] of rows.entries()) {
      const key = row?.sessionKey || row?.key || row?.id;
      if (typeof key !== 'string' || !key) return data;
      const projected: Record<string, unknown> = {};
      for (const field of SESSION_FIELDS) {
        if (Object.hasOwn(row, field)) projected[field] = row[field];
      }
      projectRosterFacts(row, projected);
      // Older session lists sometimes carry the channel only in origin.
      // Copy the provider alone, leaving sender details out of the projection.
      if (typeof row.origin?.provider === 'string') projected.origin = { provider: row.origin.provider };
      rows[i] = projected;
    }
    const text = JSON.stringify(reply);
    // v2 opts into bounded rows even for small snapshots and threshold crossings.
    if (current) return text;
    const size = Buffer.byteLength(text);
    // Crossing the compression threshold can make a smaller list cost more to send.
    return size >= MIN_DEFLATE_BYTES && size < bytes ? text : data;
  } catch {
    return data;
  }
}

/** Close all active WebSocket connections */
export function closeAllWebSockets(): void {
  for (const wss of activeWssInstances) {
    for (const client of wss.clients) client.close(1001, 'Server shutting down');
    wss.close();
  }
  activeWssInstances.length = 0;
}

/**
 * Set up the WS/WSS proxy on an HTTP or HTTPS server.
 * Proxies ws(s)://host:port/ws?target=ws://gateway/ws to the OpenClaw gateway.
 */
export function setupWebSocketProxy(server: HttpServer | HttpsServer): void {
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: {
      // Each message gets its own dictionary.
      serverNoContextTakeover: true,
      clientNoContextTakeover: true,
      // sendToClient applies the threshold before projection.
      threshold: 0,
      zlibDeflateOptions: { level: 1, memLevel: 7 },
    },
  });
  activeWssInstances.push(wss);

  // Eagerly load device identity at startup
  getDeviceIdentity();

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    try {
      if (req.url?.startsWith('/ws')) {
        const originHeader = Array.isArray(req.headers.origin) ? req.headers.origin[0] : req.headers.origin;
        if (!isAllowedOrigin(originHeader)) {
          socket.write('HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n\r\nOrigin not allowed');
          socket.destroy();
          return;
        }

        // Auth check for WebSocket connections
        if (config.auth) {
          const token = parseSessionCookie(req.headers.cookie, SESSION_COOKIE_NAME);
          if (!token || !verifySession(token, config.sessionSecret)) {
            socket.write('HTTP/1.1 401 Unauthorized\r\nContent-Type: text/plain\r\n\r\nAuthentication required');
            socket.destroy();
            return;
          }
        }
        wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
      } else {
        socket.destroy();
      }
    } catch (err) {
      console.warn('[ws-proxy] Upgrade error:', err instanceof Error ? err.message : String(err));
      try {
        socket.write('HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain\r\n\r\nBad Request');
      } catch {
        // Ignore write errors on an already closed socket.
      }
      socket.destroy();
    }
  });

  wss.on('connection', (clientWs: WebSocket, req: IncomingMessage) => {
    const connId = randomUUID().slice(0, 8);
    const tag = `[ws-proxy:${connId}]`;
    const url = new URL(req.url || '/', 'https://localhost');
    const target = url.searchParams.get('target');

    console.log(`${tag} New connection: target=${target}`);

    if (!target) {
      clientWs.close(1008, 'Missing ?target= param');
      return;
    }

    let targetUrl: URL;
    try {
      targetUrl = new URL(target);
    } catch {
      clientWs.close(1008, 'Invalid target URL');
      return;
    }

    // URL keeps IPv6 hostnames in brackets ([::1]), while the allowlist holds
    // them bare (::1), so accept either form. The configured gateway always
    // passes, so a remote GATEWAY_URL works without a WS_ALLOWED_HOSTS entry.
    const bareHostname = targetUrl.hostname.replace(/^\[(.*)\]$/, '$1');
    const hostAllowed = WS_ALLOWED_HOSTS.has(targetUrl.hostname)
      || WS_ALLOWED_HOSTS.has(bareHostname)
      || isConfiguredGatewayTarget(targetUrl);
    if (!['ws:', 'wss:'].includes(targetUrl.protocol) || !hostAllowed) {
      console.warn(`${tag} Rejected: target not allowed: ${target}`);
      clientWs.close(1008, 'Target not allowed');
      return;
    }

    const targetPort = Number(targetUrl.port) || (targetUrl.protocol === 'wss:' ? 443 : 80);
    if (targetPort < 1 || targetPort > 65535) {
      console.warn(`${tag} Rejected: invalid port ${targetPort}`);
      clientWs.close(1008, 'Invalid target port');
      return;
    }

    const isEncrypted = !!(req.socket as unknown as { encrypted?: boolean }).encrypted;
    const scheme = isEncrypted ? 'https' : 'http';
    const clientOrigin = (Array.isArray(req.headers.origin) ? req.headers.origin[0] : req.headers.origin)
      || `${scheme}://${req.headers.host}`;

    // Inject GATEWAY_TOKEN only for a trusted client (canInjectGatewayToken covers
    // auth state and proxy-aware loopback detection) and only toward the gateway
    // the token belongs to. Other allowed hosts get the client's own token.
    const injectToken = canInjectGatewayToken(req) && isConfiguredGatewayTarget(targetUrl);

    createGatewayRelay(clientWs, gatewayRelayUrl(targetUrl), clientOrigin, connId, injectToken);
  });
}

/**
 * Create a relay between a browser WebSocket and the gateway.
 *
 * Injects Nerve's device identity into the connect handshake for full
 * operator scopes. The connect message is held until the gateway sends a
 * `connect.challenge` nonce so that device identity can always be injected.
 * If the nonce doesn't arrive within `_internals.challengeTimeoutMs`, the
 * connect message is sent without identity (graceful degradation).
 *
 * If the gateway rejects the device (pairing required, token mismatch),
 * transparently retries without device identity.
 */
function createGatewayRelay(
  clientWs: WebSocket,
  targetUrl: URL,
  clientOrigin: string,
  connId: string,
  injectToken: boolean,
): void {
  const tag = `[ws-proxy:${connId}]`;
  const connStartTime = Date.now();
  let clientToGatewayCount = 0;
  let gatewayToClientCount = 0;
  let gwWs: WebSocket;
  let gwSender: BoundedWebSocketSender | null = null;
  const clientSender = new BoundedWebSocketSender(clientWs, {
    label: `${tag} gateway->client`,
    closeReason: 'Client backlog exceeded',
    onOverflow: () => {
      if (gwWs?.readyState === WebSocket.OPEN) gwWs.close(1013, 'Client backlog exceeded');
    },
  });

  // ─── Keepalive: ping both sides every 30s, kill dead connections ────────
  const PING_INTERVAL = 30_000;
  let clientAlive = true;
  let gatewayAlive = true;

  clientWs.on('pong', () => { clientAlive = true; });

  const pingTimer = setInterval(() => {
    // Check client
    if (!clientAlive) {
      console.log(`${tag} Client pong timeout — terminating`);
      clientWs.terminate();
      return;
    }
    clientAlive = false;
    if (clientWs.readyState === WebSocket.OPEN) clientWs.ping();

    // Check gateway
    if (gwWs && !gatewayAlive) {
      console.log(`${tag} Gateway pong timeout — terminating`);
      gwWs.terminate();
      return;
    }
    gatewayAlive = false;
    if (gwWs?.readyState === WebSocket.OPEN) gwWs.ping();
  }, PING_INTERVAL);

  let challengeNonce: string | null = null;
  let handshakeComplete = false;
  let serviceAuth = false;
  let sessionFences: boolean | undefined;
  let useDeviceIdentity = true;
  let hasRetried = false;
  /** Saved connect message — held separately from pending until challenge arrives */
  let savedConnectMsg: Record<string, unknown> | null = null;
  /** Whether the saved connect message has been dispatched to the gateway */
  let connectSent = false;
  /** Timeout handle for challenge nonce deadline */
  let challengeTimer: ReturnType<typeof setTimeout> | null = null;

  // Buffer client messages until gateway connection is open (with cap)
  const MAX_PENDING = 100;
  const MAX_BYTES = 1024 * 1024;
  let pending: { data: Buffer | string; isBinary: boolean }[] = [];
  let pendingBytes = 0;

  /** Queue a client message for deferred forwarding. Returns false if limits exceeded. */
  function enqueuePending(data: Buffer | string, isBinary: boolean): boolean {
    const size = typeof data === 'string' ? Buffer.byteLength(data) : data.length;
    if (pending.length >= MAX_PENDING || pendingBytes + size > MAX_BYTES) {
      return false;
    }
    pendingBytes += size;
    pending.push({ data, isBinary });
    return true;
  }

  /** Flush buffered messages to gateway in FIFO order. Preserves the unsent tail
   *  if `sendToGateway` returns false (e.g., backpressure), so frames aren't dropped. */
  function flushPending(): void {
    if (!gwWs || gwWs.readyState !== WebSocket.OPEN || !gwSender) return;
    let flushed = 0;
    while (flushed < pending.length) {
      const msg = pending[flushed]!;
      if (!sendToGateway(msg.data, msg.isBinary)) break;
      pendingBytes -= typeof msg.data === 'string' ? Buffer.byteLength(msg.data) : msg.data.length;
      flushed++;
    }
    pending = pending.slice(flushed);
  }

  /** Clear the challenge nonce timeout if active. */
  function clearChallengeTimer(): void {
    if (challengeTimer) {
      clearTimeout(challengeTimer);
      challengeTimer = null;
    }
  }

  /**
   * Dispatch the saved connect message to the gateway.
   * Injects device identity when `useDeviceIdentity` is true and a nonce is available.
   */
  function dispatchConnect(nonce: string | null): void {
    if (!savedConnectMsg || connectSent) return;
    if (gwWs.readyState !== WebSocket.OPEN) return;
    connectSent = true;
    clearChallengeTimer();

    let modified = savedConnectMsg;
    // Inject gateway token proxy-side for trusted clients if not provided by browser
    if (injectToken && config.gatewayToken && !(modified.params as ConnectParams)?.auth?.token) {
      serviceAuth = true;
      modified = {
        ...modified,
        params: {
          ...(modified.params as object),
          auth: {
            ...((modified.params as ConnectParams)?.auth as object),
            token: config.gatewayToken,
          },
        },
      };
    }

    const final = (useDeviceIdentity && nonce)
      ? injectDeviceIdentity(modified, nonce)
      : modified;

    if (!sendToGateway(JSON.stringify(final), false)) return;
    handshakeComplete = true;
    flushPending();
  }

  function closeClientForGatewayBackpressure(): void {
    if (clientWs.readyState === WebSocket.OPEN || clientWs.readyState === WebSocket.CONNECTING) {
      clientWs.close(1013, 'Gateway backlog exceeded');
    }
  }

  function sendToGateway(data: Buffer | string, isBinary: boolean): boolean {
    if (!gwSender) return false;
    // Check at dispatch (including buffered requests and the device retry).
    // Parse the actual frame, not a substring: escaped methods and binary JSON
    // have the same authority as text.
    if (serviceAuth && handshakeComplete) {
      try {
        const req = JSON.parse(data.toString());
        const exact = (value: unknown) => typeof value === 'string' && Boolean(value.trim());
        const broad = sessionFences !== false && (
          (req?.method === 'chat.abort' && (!exact(req.params?.sessionId) || !exact(req.params?.runId))) ||
          (['sessions.reset', 'sessions.delete'].includes(req?.method) && !exact(req.params?.expectedSessionId)));
        if (req?.type === 'req' && (broad || req.method === 'chat.steerNow' || req.method === 'sessions.abort' ||
          (req.method === 'chat.abort' && req.params?.discardPendingInput !== undefined) ||
          req.method === 'chat.pendingInputs.own' || req.method === 'chat.pendingInputs.dismiss' ||
          req.method === 'sessions.processes.list' || req.method === 'sessions.processes.stop')) {
          sendToClient(JSON.stringify({ type: 'res', id: req.id, ok: false,
            error: { code: 'FORBIDDEN', message: broad ? 'Refresh and select the exact target.' :
              'Connect with your own Gateway token to intervene.' } }), false);
          return true;
        }
      } catch {
        /* The Gateway rejects invalid frames. */
      }
    }
    const sent = gwSender.send(data, isBinary);
    if (sent) clientToGatewayCount++;
    return sent;
  }

  function sendToClient(data: Buffer | string, isBinary: boolean): boolean {
    const bytes = Buffer.byteLength(data);
    const eligible = handshakeComplete && !isBinary && bytes <= MAX_DEFLATE_BYTES;
    const sent = clientSender.send(eligible ? projectSessionList(data, bytes) : data, isBinary, eligible && bytes >= MIN_DEFLATE_BYTES);
    if (sent) gatewayToClientCount++;
    return sent;
  }

  /** Start a deadline timer — sends connect without identity on expiry. */
  function startChallengeDeadline(): void {
    clearChallengeTimer();
    challengeTimer = setTimeout(() => {
      console.log('[ws-proxy] Challenge nonce timeout — sending connect without device identity');
      dispatchConnect(null);
    }, _internals.challengeTimeoutMs);
  }

  function openGateway(): void {
    gwSender?.dispose();
    gwSender = null;
    gatewayAlive = true;
    challengeNonce = null;
    handshakeComplete = false;
    sessionFences = undefined;
    connectSent = false;
    clearChallengeTimer();

    gwWs = new WebSocket(targetUrl.toString(), {
      headers: { Origin: clientOrigin },
    });
    gwSender = new BoundedWebSocketSender(gwWs, {
      label: `${tag} client->gateway`,
      closeReason: 'Gateway backlog exceeded',
      onOverflow: closeClientForGatewayBackpressure,
    });

    gwWs.on('pong', () => { gatewayAlive = true; });

    // Gateway → Client
    gwWs.on('message', (data: Buffer | string, isBinary: boolean) => {
      if (serviceAuth && handshakeComplete && sessionFences === undefined) {
        try {
          const answer = JSON.parse(data.toString());
          if (answer?.type === 'res' && answer.id === savedConnectMsg?.id && answer.ok === true) {
            sessionFences = hasSessionFences(answer.payload);
          }
        } catch {
          /* No hello evidence: fail closed on broad actions. */
        }
      }
      // Capture challenge nonce before handshake completes
      if (!handshakeComplete && !isBinary) {
        try {
          const msg = JSON.parse(data.toString());
          if (msg.type === 'event' && msg.event === 'connect.challenge' && msg.payload?.nonce) {
            challengeNonce = msg.payload.nonce;
            // If we have a deferred connect message waiting, send it now with identity
            if (savedConnectMsg && !connectSent && gwWs.readyState === WebSocket.OPEN) {
              dispatchConnect(challengeNonce);
            }
          }
        } catch {
          /* ignore */
        }
      }

      if (clientWs.readyState === WebSocket.OPEN) sendToClient(data, isBinary);
    });

    gwWs.on('open', () => {
      // Handle deferred connect message first. Non-connect pending messages are
      // flushed only after connect is dispatched to preserve protocol ordering.
      if (savedConnectMsg && !connectSent) {
        if (hasRetried) {
          // Retry path — send immediately without device identity
          dispatchConnect(null);
        } else if (challengeNonce) {
          // Challenge already arrived — send with identity
          dispatchConnect(challengeNonce);
        } else {
          // Wait for challenge nonce; timeout sends without identity (graceful degradation)
          startChallengeDeadline();
        }
      } else {
        // No deferred connect waiting — safe to flush pending traffic immediately.
        flushPending();
      }
    });

    gwWs.on('error', (err) => {
      console.error(`${tag} Gateway error:`, err.message);
      clearChallengeTimer();
      if (!hasRetried || handshakeComplete) clientWs.close();
    });

    gwWs.on('close', (code, reason) => {
      const reasonStr = reason?.toString() || '';
      console.log(`${tag} Gateway closed: code=${code}, reason=${reasonStr}`);
      clearChallengeTimer();

      // Device auth rejected — retry without device identity
      const isDeviceRejection = code === 1008 && (
        reasonStr.includes('device token mismatch') ||
        reasonStr.includes('device signature invalid') ||
        reasonStr.includes('unknown device') ||
        reasonStr.includes('pairing required')
      );

      if (useDeviceIdentity && !hasRetried && isDeviceRejection && clientWs.readyState === WebSocket.OPEN) {
        console.log(`${tag} Device rejected (${reasonStr}) — retrying without device identity`);
        useDeviceIdentity = false;
        hasRetried = true;
        openGateway();
        return;
      }

      clientWs.close();
    });
  }

  // Client → Gateway (attached once, references mutable gwWs)
  clientWs.on('message', (data: Buffer | string, isBinary: boolean) => {
    if (!gwWs || gwWs.readyState !== WebSocket.OPEN) {
      // Gateway not open — intercept connect messages and hold them separately
      if (!isBinary) {
        try {
          const msg = JSON.parse(data.toString());
          if (msg.type === 'req' && msg.method === 'connect' && msg.params) {
            savedConnectMsg = msg;
            return;
          }
        } catch {
          /* pass through */
        }
      }

      if (!enqueuePending(data, isBinary)) {
        clientWs.close(1008, 'Too many pending messages');
        return;
      }
      return;
    }

    // Gateway is open, but if connect is still deferred, queue non-connect
    // traffic until connect is dispatched.
    if (!handshakeComplete && savedConnectMsg && !connectSent) {
      if (!isBinary) {
        try {
          const msg = JSON.parse(data.toString());
          if (msg.type === 'req' && msg.method === 'connect' && msg.params) {
            // Last-write-wins if multiple connect frames arrive before dispatch.
            savedConnectMsg = msg;
            if (challengeNonce) {
              dispatchConnect(challengeNonce);
            } else {
              startChallengeDeadline();
            }
            return;
          }
        } catch {
          /* pass through to pending queue */
        }
      }

      if (!enqueuePending(data, isBinary)) {
        clientWs.close(1008, 'Too many pending messages');
      }
      return;
    }

    // Once connect is dispatched, even large attachment requests can pass through unparsed.
    if (!handshakeComplete && !isBinary) {
      try {
        const msg = JSON.parse(data.toString());

        // Intercept connect request — defer until challenge nonce arrives
        if (msg.type === 'req' && msg.method === 'connect' && msg.params) {
          savedConnectMsg = msg;
          if (challengeNonce) {
            dispatchConnect(challengeNonce);
          } else {
            startChallengeDeadline();
          }
          return;
        }
      } catch {
        /* pass through */
      }
    }

    sendToGateway(data, isBinary);
  });

  clientWs.on('close', (code, reason) => {
    clearInterval(pingTimer);
    clearChallengeTimer();
    clientSender.dispose();
    gwSender?.dispose();
    const duration = Date.now() - connStartTime;
    console.log(`${tag} Client closed: code=${code}, reason=${reason?.toString()}`);
    console.log(`${tag} Summary: duration=${duration}ms, client->gw=${clientToGatewayCount}, gw->client=${gatewayToClientCount}`);
    if (gwWs) gwWs.close();
  });
  clientWs.on('error', (err) => {
    clearInterval(pingTimer);
    clearChallengeTimer();
    clientSender.dispose();
    gwSender?.dispose();
    console.error(`${tag} Client error:`, err.message);
    if (gwWs) gwWs.close();
  });

  openGateway();
}

/**
 * Inject Nerve's device identity into a connect request.
 */
interface ConnectParams {
  client?: { id?: string; mode?: string; instanceId?: string; [key: string]: unknown };
  role?: string;
  scopes?: string[];
  auth?: { token?: string };
}

function injectDeviceIdentity(msg: Record<string, unknown>, nonce: string, logTag = '[ws-proxy]'): Record<string, unknown> {
  const params = (msg.params || {}) as ConnectParams;
  const clientId = params.client?.id || 'nerve-ui';
  const clientMode = params.client?.mode || 'webchat';
  const role = params.role || 'operator';
  const scopes = params.scopes || ['operator.admin', 'operator.read', 'operator.write'];
  const token = params.auth?.token || '';

  const scopeSet = new Set(scopes);
  scopeSet.add('operator.read');
  scopeSet.add('operator.write');
  const finalScopes = [...scopeSet] as string[];

  const device = createDeviceBlock({
    clientId,
    clientMode,
    role,
    scopes: finalScopes,
    token,
    nonce,
  });

  console.log(`${logTag} Injected device identity: ${device.id.substring(0, 12)}...`);

  return {
    ...msg,
    params: {
      ...params,
      scopes: finalScopes,
      device,
    },
  };
}
