/**
 * The connect handshake: `connect.challenge` → `connect` → `hello-ok`.
 *
 * Nerve's browser client sends connect with protocol 4 (src/hooks/useWebSocket.ts) and Nerve's
 * ws-proxy adds GATEWAY_TOKEN and a signed device block (server/lib/ws-proxy.ts). The reply follows
 * HelloOk in @openclaw/gateway-protocol 2026.12.2: `features.methods` lists exactly the methods this
 * sidecar implements, so Nerve's method-gated features (Better) stay off by themselves.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { MAX_TOKEN_LENGTH } from '../config.js';
import { invalidRequest, MethodError, ErrorCodes } from './frames.js';
import { parseDeviceBlock, type DeviceVerdict } from './device.js';
import { grantedScopes } from './scopes.js';

export const PROTOCOL_VERSION = 4;

export interface ConnectRequest {
  clientId: string;
  clientMode: string;
  clientVersion: string;
  instanceId: string | null;
  role: string;
  /** Scopes asked for that the sidecar knows. */
  scopes: string[];
  token: string | null;
  device: DeviceVerdict;
  caps: string[];
}

function shortText(value: unknown, max = 256): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : null;
}

/** Parse and check connect params. Throws INVALID_REQUEST for a shape or protocol mismatch. */
export function parseConnectParams(params: Readonly<Record<string, unknown>>): ConnectRequest {
  const min = params.minProtocol;
  const max = params.maxProtocol;
  if (typeof min !== 'number' || typeof max !== 'number' || !Number.isInteger(min) || !Number.isInteger(max)) {
    throw invalidRequest('minProtocol and maxProtocol are required');
  }
  if (min > PROTOCOL_VERSION || max < PROTOCOL_VERSION) {
    throw invalidRequest(`protocol mismatch: this gateway speaks protocol ${PROTOCOL_VERSION}`);
  }
  const client = params.client && typeof params.client === 'object' && !Array.isArray(params.client)
    ? params.client as Record<string, unknown>
    : null;
  if (!client) throw invalidRequest('client is required');
  const auth = params.auth && typeof params.auth === 'object' && !Array.isArray(params.auth)
    ? params.auth as Record<string, unknown>
    : {};
  const token = typeof auth.token === 'string' && auth.token.length <= MAX_TOKEN_LENGTH ? auth.token : null;
  const caps = Array.isArray(params.caps)
    ? params.caps.filter((cap): cap is string => typeof cap === 'string' && cap.length <= 64).slice(0, 32)
    : [];
  return {
    clientId: shortText(client.id, 64) ?? 'unknown',
    clientMode: shortText(client.mode, 64) ?? 'unknown',
    clientVersion: shortText(client.version, 64) ?? 'unknown',
    instanceId: shortText(client.instanceId, 128),
    role: shortText(params.role, 64) ?? 'operator',
    scopes: grantedScopes(params.scopes),
    token,
    device: parseDeviceBlock(params.device),
    caps,
  };
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/** Constant-time token check: equal-length digests, so neither length nor content leaks by timing. */
export function tokenMatches(given: string | null, expected: string): boolean {
  if (!expected) return false;
  const ok = timingSafeEqual(digest(given ?? ''), digest(expected));
  return ok && given !== null;
}

export function unauthorizedError(): MethodError {
  return new MethodError(ErrorCodes.UNAUTHORIZED, 'unauthorized: gateway token missing or invalid');
}

export interface ConnectionPolicy {
  maxPayload: number;
  maxBufferedBytes: number;
  tickIntervalMs: number;
}

export interface HelloOkInput {
  connId: string;
  serverVersion: string;
  methods: readonly string[];
  events: readonly string[];
  scopes: readonly string[];
  role: string;
  uptimeMs: number;
  policy: ConnectionPolicy;
}

/**
 * The hello-ok payload. No `policy.attachments`: the sidecar takes no attachments, which Nerve
 * reads as an older gateway (src/lib/gatewayPolicy.ts readGatewayAttachmentPolicy).
 */
export function buildHelloOk(input: HelloOkInput): Record<string, unknown> {
  return {
    type: 'hello-ok',
    protocol: PROTOCOL_VERSION,
    server: { version: input.serverVersion, connId: input.connId },
    features: { methods: [...input.methods], events: [...input.events] },
    snapshot: {
      presence: [],
      health: {},
      stateVersion: { presence: 0, health: 0 },
      uptimeMs: Math.max(0, Math.round(input.uptimeMs)),
    },
    auth: { method: 'token', role: input.role, scopes: [...input.scopes] },
    policy: {
      maxPayload: input.policy.maxPayload,
      maxBufferedBytes: input.policy.maxBufferedBytes,
      tickIntervalMs: input.policy.tickIntervalMs,
    },
  };
}
