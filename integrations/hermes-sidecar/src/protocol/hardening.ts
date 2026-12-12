/**
 * Protocol hardening: seam for HS-10 (security hardening).
 *
 * The endpoint and the HTTP server ask these hooks at each door. Today every hook admits, and the
 * limits are the core's defaults. HS-10 fills this file (with `protocol/device.ts`,
 * `protocol/scopes.ts` and, for redaction, `log.ts`):
 *
 * - `settings`: its environment settings (allowed devices, origins, peers, limits), declared with
 *   `defineSettings` and read with `ctx.settings.get(hardening.settings)`;
 * - `admitSocket`: before a WebSocket upgrade, by the HTTP request (origin, peer address);
 * - `admitConnect`: after `connect` parsed and its token matched, before hello-ok (the device block
 *   is on `conn.device`; `verifyDeviceBlock` in device.ts fills it);
 * - `admitRequest`: before each request is dispatched (rate limits);
 * - `admitHttp`: before `GET /health` and `POST /tools/invoke`;
 * - `limits`: the connection policy (payload and buffer sizes) and endpoint caps.
 *
 * A hook refuses by returning a `Refusal`. The endpoint answers the request with its error and,
 * where the socket cannot go on (upgrade, connect), closes it.
 */
import type { IncomingMessage } from 'node:http';
import type { SidecarContext } from '../methods/context.js';
import { defineSettings, type SettingsSpec } from '../settings.js';
import type { Connection } from './connection.js';
import type { ErrorCode, RequestFrame } from './frames.js';
import type { ConnectRequest, ConnectionPolicy } from './handshake.js';

export interface Refusal {
  code: ErrorCode;
  /** Sent to the client: never a secret. */
  message: string;
  /** For `admitSocket` and `admitHttp`: the HTTP status (403 by default). */
  httpStatus?: number;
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

export const hardeningSettings = defineSettings('hardening', () => ({}));

export const hardening: Hardening = {
  settings: hardeningSettings,
  admitSocket: () => null,
  admitConnect: () => null,
  admitRequest: () => null,
  admitHttp: () => null,
  limits: () => ({}),
};
