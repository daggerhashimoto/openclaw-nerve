/**
 * Shared gateway RPC client.
 *
 * Makes direct WebSocket RPC calls to the OpenClaw gateway for workspace
 * file access. Uses a single persistent connection that multiplexes all
 * RPC calls, avoiding the overhead and session conflicts of per-request
 * connections.
 *
 * Used as a fallback when the workspace directory is not locally accessible
 * (e.g. Nerve on DGX host, workspace in OpenShell sandbox).
 * @module
 */

import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { config } from './config.js';
import { createDeviceBlock } from './device-identity.js';
import { hasSessionFences, noteGatewayConnect, noteGatewayDisconnect, setGatewayMethodProbe } from './gateway-support.js';

// ── Types ────────────────────────────────────────────────────────────

export interface GatewayFileEntry {
  name: string;
  path: string;
  missing: boolean;
  size: number;
  updatedAtMs: number;
}

export interface GatewayFileWithContent extends GatewayFileEntry {
  content: string;
  hash?: string;
}

// ── Persistent connection ────────────────────────────────────────────

const DEFAULT_TIMEOUT_MS = 10_000;
const CONNECT_TIMEOUT_MS = 10_000;
const RECONNECT_DELAY_MS = 3_000;

/** @internal — exported for test overrides */
export const _internals = { pingIntervalMs: 30_000 };

/** Derive the WebSocket URL from the HTTP gateway URL. */
function getGatewayWsUrl(): string {
  const httpUrl = config.gatewayUrl;
  let wsUrl: string;
  if (httpUrl.startsWith('ws://') || httpUrl.startsWith('wss://')) {
    wsUrl = httpUrl;
  } else {
    wsUrl = httpUrl.replace(/^http/, 'ws');
  }
  if (!wsUrl.endsWith('/ws')) {
    wsUrl = wsUrl.replace(/\/$/, '') + '/ws';
  }
  return wsUrl;
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  /** Keep waiting past an `accepted` ack for the second, final response on the same id. */
  expectFinal: boolean;
  method: string;
}

export interface GatewayRpcOptions {
  /**
   * Methods such as `agent` first answer `{ status: 'accepted' }` and later send the run's
   * result on the same request id. With this set the call resolves with that final response,
   * and the timeout covers the whole wait.
   */
  expectFinal?: boolean;
}

export class GatewayRpcTransportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GatewayRpcTransportError';
  }
}

/** Only for failures before the request could reach the socket. */
export class GatewayRpcNotSentError extends GatewayRpcTransportError {
  override name = 'GatewayRpcNotSentError';
}

export class GatewayRpcClosedError extends GatewayRpcTransportError {
  constructor(message = 'Gateway RPC closed') {
    super(message);
    this.name = 'GatewayRpcClosedError';
  }
}

export class GatewayRpcResponseError extends Error {
  readonly fileConflict: boolean;
  readonly retryable?: boolean;
  readonly retryAfterMs?: number;
  /** The gateway's own name for the refusal, for example CRON_JOB_CHANGED. Its words can change, this does not. */
  readonly reason?: string;
  /** The code of the gateway's error reply, for example INVALID_REQUEST or workboard_conflict. Not `code`, which reads as a Node error. */
  readonly gatewayCode?: string;

  constructor(message: string, retry?: { code?: string; retryable?: boolean; retryAfterMs?: number; details?: { type?: string; code?: string } }) {
    super(message);
    if (typeof retry?.details?.code === 'string') this.reason = retry.details.code;
    if (typeof retry?.code === 'string') this.gatewayCode = retry.code;
    this.fileConflict = retry?.details?.type === 'agent_file_conflict';
    this.name = 'GatewayRpcResponseError';
    if (typeof retry?.retryable === 'boolean') this.retryable = retry.retryable;
    const delay = retry?.retryAfterMs;
    if (typeof delay === 'number' && Number.isSafeInteger(delay) && delay >= 0) this.retryAfterMs = delay;
  }
}

/**
 * A request Nerve did not send because the gateway listed its methods without this one. The
 * message is the refusal the gateway itself would give, so code that already copes with
 * `unknown method: X` keeps coping.
 */
export class GatewayMethodUnsupportedError extends GatewayRpcResponseError {
  readonly method: string;
  /** What is missing, read by `unsupportedRequirement` in `gateway-support.ts`. */
  readonly gatewayUnsupported: string;
  constructor(method: string) {
    super(`unknown method: ${method}`);
    this.name = 'GatewayMethodUnsupportedError';
    this.method = method;
    this.gatewayUnsupported = method;
  }
}

// ── What the gateway takes ──────────────────────────────────────────

/**
 * Methods OpenClaw takes without listing them (its method policy marks them `advertise: false`;
 * checked on OpenClaw 2026.12.2). A list that leaves one of these out says nothing about it.
 */
const TAKEN_UNLISTED: ReadonlySet<string> = new Set(['sessions.get', 'sessions.usage', 'sessions.usage.logs']);

/** The method list of a connect reply, or null when the gateway sent none (an older OpenClaw). */
export function readAdvertisedMethods(hello: unknown): ReadonlySet<string> | null {
  if (!hello || typeof hello !== 'object') return null;
  const features = (hello as { features?: unknown }).features;
  if (!features || typeof features !== 'object') return null;
  const methods = (features as { methods?: unknown }).methods;
  if (!Array.isArray(methods) || !methods.every((method) => typeof method === 'string')) return null;
  return new Set(methods);
}

/** The list the current connection's gateway sent at connect; null before connect, after a drop, or when it sent none. */
let advertisedMethods: ReadonlySet<string> | null = null;
let sessionFences = false;
/**
 * Unlisted methods (see TAKEN_UNLISTED) that a gateway which did send a list refused as unknown on
 * this connection. The list cannot speak for them, so the refusal does, until the next connect.
 */
const refusedUnlisted = new Set<string>();

function noteRefusal(method: string, message: string): void {
  if (advertisedMethods !== null && TAKEN_UNLISTED.has(method) && message === `unknown method: ${method}`) {
    refusedUnlisted.add(method);
  }
}

/**
 * Whether the connected gateway is known not to take `method`: it listed its methods at connect
 * and left this one out. False without a connection or without a list, where nothing is known.
 * Forgotten when the connection drops and learned again from the next connect reply.
 */
export function gatewayLacksMethod(method: string): boolean {
  if (advertisedMethods === null || advertisedMethods.has(method)) return false;
  return !TAKEN_UNLISTED.has(method) || refusedUnlisted.has(method);
}

/**
 * `gatewayLacksMethod` for a route that must know before it starts: connects first when there is
 * no connection yet. A connection that cannot be made answers false (nothing known), and the
 * route goes on to fail the way it always has.
 */
export async function gatewayLacksMethodNow(method: string): Promise<boolean> {
  if (shuttingDown) return false;
  ensureConnection();
  if (!connected && connectPromise) {
    try {
      await connectPromise;
    } catch {
      return false;
    }
  }
  return gatewayLacksMethod(method);
}

/** Whether the gateway listed `method` at connect, connecting first; false with no list or no connection. */
export async function gatewayListsMethodNow(method: string): Promise<boolean> {
  if (shuttingDown) return false;
  ensureConnection();
  if (!connected && connectPromise) {
    try {
      await connectPromise;
    } catch {
      return false;
    }
  }
  return advertisedMethods?.has(method) === true;
}

setGatewayMethodProbe({ known: gatewayLacksMethod, afterConnect: gatewayLacksMethodNow, listsAfterConnect: gatewayListsMethodNow });

let ws: WebSocket | null = null;
let activeSocket: WebSocket | null = null;
let connected = false;
let connecting = false;
let suppressReconnect = false;
let shuttingDown = false;
const pending = new Map<string, PendingCall>();
const drainWaiters = new Set<() => void>();
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let connectTimer: ReturnType<typeof setTimeout> | null = null;
let pingTimer: ReturnType<typeof setInterval> | null = null;
let connectPromise: Promise<void> | null = null;
let connectResolve: (() => void) | null = null;
let connectReject: ((err: Error) => void) | null = null;

function notifyDrainWaiters(): void {
  if (pending.size > 0) return;
  for (const waiter of drainWaiters) waiter();
  drainWaiters.clear();
}

/** True once shutdown has begun draining or closed the gateway RPC client permanently. */
export function isGatewayRpcShuttingDown(): boolean {
  return shuttingDown;
}

function normalizeOrigin(value: string | undefined | null): string | null {
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function isLoopbackOrigin(origin: string): boolean {
  try {
    const { hostname } = new URL(origin);
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
  } catch {
    return false;
  }
}

function getGatewayRequestOrigin(): string {
  const configuredPublicOrigin = normalizeOrigin(config.publicOrigin);
  if (configuredPublicOrigin) return configuredPublicOrigin;

  const configuredAllowedOrigins = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((value) => normalizeOrigin(value.trim()))
    .filter((value): value is string => Boolean(value));

  const firstNonLoopbackOrigin = configuredAllowedOrigins.find((origin) => !isLoopbackOrigin(origin));
  if (firstNonLoopbackOrigin) return firstNonLoopbackOrigin;

  const firstAllowedOrigin = configuredAllowedOrigins[0];
  if (firstAllowedOrigin) return firstAllowedOrigin;

  return `http://127.0.0.1:${config.port}`;
}

function buildConnectParams(nonce: string) {
  const clientId = 'openclaw-control-ui';
  const clientMode = 'webchat';
  const role = 'operator';
  const scopes = ['operator.admin', 'operator.read', 'operator.write'];
  const token = config.gatewayToken;

  return {
    minProtocol: 4,
    maxProtocol: 4,
    client: {
      id: clientId,
      version: '0.1.0',
      platform: 'web',
      mode: clientMode,
      instanceId: `nerve-rpc-${randomUUID().slice(0, 8)}`,
    },
    role,
    scopes,
    auth: { token },
    device: createDeviceBlock({
      clientId,
      clientMode,
      role,
      scopes,
      token,
      nonce,
    }),
  };
}

/** Send a raw message, ensuring the connection is ready. */
function wsSend(data: string): boolean {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(data);
    return true;
  }
  return false;
}

/** Clean up all pending calls with an error. */
function rejectAllPending(reason: string, ErrorCtor: new (msg: string) => Error = Error): void {
  for (const [id, call] of pending) {
    clearTimeout(call.timer);
    call.reject(new ErrorCtor(reason));
    pending.delete(id);
  }
  notifyDrainWaiters();
}

function clearConnectTimer(): void {
  if (connectTimer) {
    clearTimeout(connectTimer);
    connectTimer = null;
  }
}

function clearPingTimer(): void {
  if (pingTimer) {
    clearInterval(pingTimer);
    pingTimer = null;
  }
}

/** Reject and clear the in-flight connect promise. */
function rejectConnect(reason: string, ErrorCtor: new (msg: string) => Error = Error): void {
  clearConnectTimer();
  if (connectReject) {
    connectReject(new ErrorCtor(reason));
  }
  connectPromise = null;
  connectResolve = null;
  connectReject = null;
}

/** Establish the persistent gateway connection. */
function ensureConnection(): void {
  if (shuttingDown) return;
  if (ws || connecting) return;
  if (!config.gatewayToken) return;

  suppressReconnect = false;
  connecting = true;
  connectPromise = new Promise<void>((resolve, reject) => {
    connectResolve = resolve;
    connectReject = reject;
  });
  // gatewayRpcCall awaits this, but the background reconnect after a dropped socket has no caller.
  // If that handshake fails (a restarting gateway refuses or cuts it), the rejection would go
  // unobserved and Node would exit the process. Awaiting callers still receive the rejection.
  connectPromise.catch(() => {});
  const wsUrl = getGatewayWsUrl();

  let socket: WebSocket;
  try {
    socket = new WebSocket(wsUrl, {
      headers: { Origin: getGatewayRequestOrigin() },
    });
  } catch (err) {
    connecting = false;
    rejectConnect(
      `Failed to create gateway WebSocket: ${err instanceof Error ? err.message : String(err)}`,
      GatewayRpcTransportError,
    );
    return;
  }

  activeSocket = socket;
  clearConnectTimer();
  connectTimer = setTimeout(() => {
    connectTimer = null;
    if (!connecting || activeSocket !== socket) return;
    connecting = false;
    activeSocket = null;
    rejectConnect(
      `Gateway connect handshake timeout after ${CONNECT_TIMEOUT_MS}ms`,
      GatewayRpcTransportError,
    );
    try {
      socket.close();
    } catch {
      // ignore close errors on timed-out socket
    }
  }, CONNECT_TIMEOUT_MS);
  connectTimer.unref();

  let alive = true;
  socket.on('pong', () => {
    alive = true;
  });

  socket.on('open', () => {
    // Wait for connect.challenge
  });

  socket.on('message', (data: Buffer | string) => {
    // Ignore late frames from a timed-out or replaced closing socket.
    if (activeSocket !== socket && ws !== socket) return;
    try {
      const msg = JSON.parse(data.toString());

      // Handle connect.challenge -> send connect
      if (msg.type === 'event' && msg.event === 'connect.challenge' && msg.payload?.nonce) {
        if (activeSocket !== socket) return;
        socket.send(JSON.stringify({
          type: 'req',
          id: '__connect__',
          method: 'connect',
          params: buildConnectParams(msg.payload.nonce),
        }));
        return;
      }

      // Handle connect response
      if (msg.type === 'res' && msg.id === '__connect__') {
        if (activeSocket !== socket) return;
        clearConnectTimer();
        connecting = false;
        if (msg.ok) {
          ws = socket;
          connected = true;
          advertisedMethods = readAdvertisedMethods(msg.payload);
          sessionFences = hasSessionFences(msg.payload);
          refusedUnlisted.clear();
          noteGatewayConnect(advertisedMethods !== null);
          clearPingTimer();
          alive = true;
          pingTimer = setInterval(() => {
            if (ws !== socket) {
              clearPingTimer();
              return;
            }
            if (!alive) {
              console.warn('[gateway-rpc] Gateway pong timeout — terminating socket');
              clearPingTimer();
              socket.terminate();
              return;
            }
            alive = false;
            if (socket.readyState === WebSocket.OPEN) {
              try {
                socket.ping();
              } catch {
                clearPingTimer();
                socket.terminate();
              }
            }
          }, _internals.pingIntervalMs);
          pingTimer.unref();
          if (connectResolve) {
            connectResolve();
          }
          connectResolve = null;
          connectReject = null;
          console.log('[gateway-rpc] Connected to gateway (persistent)');
        } else {
          const reason = msg.error?.message || 'Gateway connect rejected';
          console.error('[gateway-rpc] Gateway connect rejected:', reason);
          rejectConnect(reason);
          socket.close();
        }
        return;
      }

      // Handle RPC responses
      if (msg.type === 'res' && pending.has(msg.id)) {
        const call = pending.get(msg.id)!;
        if (call.expectFinal && msg.ok !== false && msg.payload?.status === 'accepted') return;
        pending.delete(msg.id);
        clearTimeout(call.timer);
        if (msg.ok === false) {
          noteRefusal(call.method, String(msg.error?.message ?? ''));
          call.reject(new GatewayRpcResponseError(msg.error?.message || 'RPC error', msg.error));
        } else {
          call.resolve(msg.payload ?? msg.result ?? msg);
        }
        notifyDrainWaiters();
        return;
      }

      // Ignore other events (chat messages, etc.)
    } catch {
      // Ignore parse errors
    }
  });

  socket.on('error', (err) => {
    if (activeSocket !== socket && ws !== socket) return;
    console.warn('[gateway-rpc] WebSocket error:', err.message);
  });

  socket.on('close', () => {
    if (activeSocket !== socket && ws !== socket) return;
    const wasConnected = connected;
    const wasConnecting = connecting;
    if (activeSocket === socket) activeSocket = null;
    if (ws === socket) ws = null;
    connected = false;
    connecting = false;
    advertisedMethods = null;
    sessionFences = false;
    refusedUnlisted.clear();
    noteGatewayDisconnect();
    clearConnectTimer();
    clearPingTimer();

    if (!wasConnected && wasConnecting) {
      rejectConnect('Gateway connection closed before connect completed', GatewayRpcTransportError);
    } else {
      connectPromise = null;
      connectResolve = null;
      connectReject = null;
    }

    rejectAllPending('Gateway connection closed', GatewayRpcTransportError);

    // Auto-reconnect after a delay (only if we had a working connection and are not closing)
    if (wasConnected && !reconnectTimer && !suppressReconnect && !shuttingDown) {
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        ensureConnection();
      }, RECONNECT_DELAY_MS);
      reconnectTimer.unref();
    }
  });
}

/** Close the persistent gateway RPC connection and cancel any pending reconnect. */
export function closeGatewayRpc(options: { permanent?: boolean } = {}): void {
  suppressReconnect = true;
  if (options.permanent) {
    shuttingDown = true;
  }
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  clearConnectTimer();
  clearPingTimer();
  const socketToClose = activeSocket ?? ws;
  activeSocket = null;
  ws = null;
  connected = false;
  connecting = false;
  advertisedMethods = null;
  sessionFences = false;
  refusedUnlisted.clear();
  noteGatewayDisconnect();
  rejectConnect('Gateway RPC closed', GatewayRpcClosedError);
  rejectAllPending('Gateway RPC closed', GatewayRpcClosedError);
  if (socketToClose) {
    try {
      socketToClose.close();
    } catch {
      // ignore close errors during shutdown
    }
  }
}

/**
 * Drain in-flight gateway RPC calls up to `timeoutMs`, then close the socket permanently.
 * Prevents server shutdown from cutting off in-flight RPCs or letting rollback paths reconnect.
 */
export async function drainAndCloseGatewayRpc(timeoutMs = 4_000): Promise<void> {
  shuttingDown = true;
  suppressReconnect = true;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (pending.size > 0 && timeoutMs > 0) {
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        drainWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      timer.unref();
      drainWaiters.add(done);
    });
  }
  closeGatewayRpc({ permanent: true });
}

// ── Core RPC call ────────────────────────────────────────────────────

/**
 * Execute a gateway RPC call via the persistent WebSocket connection.
 */
export async function gatewayRpcCall(
  method: string,
  params: Record<string, unknown>,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  options: GatewayRpcOptions = {},
): Promise<unknown> {
  if (shuttingDown) {
    throw new GatewayRpcNotSentError('Gateway RPC is shutting down');
  }
  // Ensure connection exists
  ensureConnection();

  // Wait for connection if not yet connected
  if (!connected && connectPromise) {
    try {
      await connectPromise;
    } catch (error) {
      throw new GatewayRpcNotSentError(error instanceof Error ? error.message : 'Gateway connection failed');
    }
  }

  // A method the gateway listed itself without would only be refused: refuse it here instead.
  if (gatewayLacksMethod(method)) {
    throw new GatewayMethodUnsupportedError(method);
  }

  if (method === 'sessions.delete' || method === 'sessions.reset') {
    if (sessionFences && (typeof params.expectedSessionId !== 'string' || !params.expectedSessionId.trim())) {
      throw new Error('Cannot verify the original physical session');
    }
    if (!sessionFences && params.expectedSessionId !== undefined) {
      params = { ...params };
      delete params.expectedSessionId;
    }
  }

  // The board stores a launch runId and child key, not a physical session ID.
  // Fence the exact launch on the same socket. Never retry a refused modern
  // Stop against the whole session, including when a child link arrived late.
  if (method === 'chat.abort' && !params.sessionId) {
    const { sessionKey, runId } = params;
    if (sessionFences) {
      if (typeof runId !== 'string' || !runId.trim() || typeof sessionKey !== 'string' ||
        !advertisedMethods?.has('sessions.describe')) throw new Error('No exact task run target');
      const socket = ws;
      const { session } = await gatewayRpcCall('sessions.describe', { key: sessionKey }, timeoutMs) as {
        session?: { key?: string; sessionId?: string; activeRunIds?: string[] };
      };
      // An empty list proves the session idle: the run ended by itself and there is nothing to stop.
      if (connected && socket === ws && session?.key === sessionKey && Array.isArray(session.activeRunIds) &&
        !session.activeRunIds.length) return { ok: true, aborted: false, runIds: [] };
      if (!connected || socket !== ws || session?.key !== sessionKey || !session.sessionId?.trim() ||
        !Array.isArray(session.activeRunIds) || !session.activeRunIds.includes(runId)) {
        throw new Error('Task run is not active on this connection');
      }
      params = { sessionKey, sessionId: session.sessionId, runId };
    } else {
      params = { sessionKey };
    }
  }

  return new Promise((resolve, reject) => {
    const reqId = randomUUID();

    const timer = setTimeout(() => {
      pending.delete(reqId);
      notifyDrainWaiters();
      reject(new GatewayRpcTransportError(`Gateway RPC timeout after ${timeoutMs}ms calling ${method}`));
    }, timeoutMs);

    pending.set(reqId, { resolve, reject, timer, expectFinal: options.expectFinal === true, method });

    const sent = wsSend(JSON.stringify({ type: 'req', id: reqId, method, params }));
    if (!sent) {
      pending.delete(reqId);
      clearTimeout(timer);
      notifyDrainWaiters();
      reject(new GatewayRpcNotSentError('Gateway connection not ready'));
    }
  });
}

// ── Typed file RPC wrappers ──────────────────────────────────────────

/**
 * List top-level workspace files for an agent via gateway RPC.
 */
export async function gatewayFilesList(agentId: string): Promise<GatewayFileEntry[]> {
  const result = await gatewayRpcCall('agents.files.list', { agentId }) as {
    files?: GatewayFileEntry[];
  };
  return result.files ?? [];
}

// Hermes accepts "main" as an alias but returns the configured id. Only
// accept that alias when this connection identifies a single default agent.
const pendingDefaultAgent = new WeakMap<WebSocket, Promise<string | null>>();

async function matchesDefaultAgent(returned: unknown): Promise<boolean> {
  const socket = ws;
  if (!socket || typeof returned !== 'string' || !returned) return false;
  let lookup = pendingDefaultAgent.get(socket);
  if (!lookup) {
    lookup = gatewayRpcCall('agents.list', {}).then(reply => {
      const roster = reply as { defaultId?: string; mainKey?: string; agents?: { id?: string }[] } | null;
      return roster?.mainKey === 'main' && Array.isArray(roster.agents) && roster.agents.length === 1
        && roster.agents[0]?.id === roster.defaultId ? roster.defaultId ?? null : null;
    }).finally(() => pendingDefaultAgent.delete(socket));
    pendingDefaultAgent.set(socket, lookup);
  }
  return await lookup === returned && ws === socket;
}

/**
 * Read a top-level workspace file via gateway RPC.
 * Only an explicit missing response is safe to treat as a new file. Propagate
 * refusals, transport errors and unsupported methods to the calling route.
 *
 * Gateway response shape: `{ agentId, workspace, file: { name, content, ... } }`
 */
export async function gatewayFilesGet(agentId: string, name: string): Promise<GatewayFileWithContent | null> {
  const result = await gatewayRpcCall('agents.files.get', { agentId, name }) as
    (GatewayFileWithContent & { agentId?: string; file?: GatewayFileWithContent }) | null;
  const file = result && typeof result === 'object' && 'file' in result ? result.file : result;
  const returned = result?.agentId;
  if (!file || file.name !== name || (returned !== undefined && returned !== agentId
    && !(agentId === 'main' && await matchesDefaultAgent(returned)))) {
    throw new Error('Gateway returned an invalid file or the wrong workspace');
  }
  if (file.missing === true && (file.content === undefined || file.content === '')) return null;
  if ((file.missing !== undefined && file.missing !== false) || typeof file.content !== 'string') {
    throw new Error('Gateway returned an incomplete file');
  }
  return file;
}

/**
 * Write a top-level workspace file via gateway RPC.
 */
export async function gatewayFilesSet(agentId: string, name: string, content: string, expectedHash?: string): Promise<GatewayFileWithContent | undefined> {
  const response = await gatewayRpcCall('agents.files.set', {
    agentId, name, content, ...(expectedHash ? { expectedHash } : {}),
  }) as { ok?: boolean; file?: GatewayFileWithContent } | null;
  if (response?.ok === false) throw new Error('Gateway refused the file write');
  return response?.file?.name === name ? response.file : undefined;
}
