/**
 * What the connected gateway can serve, and the one answer a route gives when it cannot.
 *
 * A gateway lists the methods it takes in `hello-ok.features.methods`. One that implements only
 * part of OpenClaw's surface lists only that part, and an older OpenClaw sends no list at all.
 * `gateway-rpc.ts` reads the list from each connect reply and registers itself here as the probe;
 * a method counts as absent only when a list came and left it out, so with no list (or no probe)
 * nothing is known and a route goes on as it always has.
 *
 * A route whose gateway method, gateway tool, or local OpenClaw file or CLI is not there answers
 * HTTP 501 with `code: 'gateway_unsupported'`, so the client can show the feature as unavailable
 * instead of as a failure. On a full OpenClaw gateway nothing here changes what a route returns.
 *
 * This module imports nothing from the gateway clients, so a test that replaces them still gets
 * the real contract (and a probe that knows nothing).
 * @module
 */

import type { Context } from 'hono';

export const GATEWAY_UNSUPPORTED_CODE = 'gateway_unsupported';
export const GATEWAY_UNSUPPORTED_MESSAGE = 'Not available on this gateway.';

/** The typed body of a "not available on this gateway" answer. */
export interface GatewayUnsupportedBody {
  ok: false;
  code: typeof GATEWAY_UNSUPPORTED_CODE;
  error: string;
  /** What was missing: a gateway method (`cron.list`), a tool (`tool:memory_store`), or `openclaw-cli` / `openclaw-config`. */
  missing: string;
}

export function gatewayUnsupportedBody(missing: string): GatewayUnsupportedBody {
  return { ok: false, code: GATEWAY_UNSUPPORTED_CODE, error: GATEWAY_UNSUPPORTED_MESSAGE, missing };
}

/**
 * Answer "not available on this gateway": HTTP 501 with the typed body, after any fields the
 * route's usual response carries (an empty list, a `source`) so a client that reads only those
 * still finds them.
 */
export function gatewayUnsupported(c: Context, missing: string, extra: Record<string, unknown> = {}) {
  return c.json({ ...extra, ...gatewayUnsupportedBody(missing) }, 501);
}

/**
 * What a caught error says is missing when the gateway does not offer it, else null. The gateway
 * clients mark such errors with `gatewayUnsupported` (the method, or `tool:<name>`).
 */
export function unsupportedRequirement(err: unknown): string | null {
  const missing = (err as { gatewayUnsupported?: unknown } | null)?.gatewayUnsupported;
  return typeof missing === 'string' && missing ? missing : null;
}

let connectGeneration = 0;
let connectSentList = false;

/** Called by `gateway-rpc.ts` on each accepted connect, with whether the reply listed methods. */
export function noteGatewayConnect(sentList: boolean): void {
  connectGeneration += 1;
  connectSentList = sentList;
}

/** Called by `gateway-rpc.ts` when the connection drops or closes. */
export function noteGatewayDisconnect(): void {
  connectSentList = false;
}

/**
 * The current connection: a number that changes on every connect, and whether its gateway listed
 * its methods. What is learned about a gateway (a tool it lacks) holds for one generation, and only
 * for a gateway that lists its methods; with an older gateway nothing is remembered.
 */
export function gatewayConnection(): { generation: number; listsMethods: boolean } {
  return { generation: connectGeneration, listsMethods: connectSentList };
}

interface MethodProbe {
  /** What the current connection knows, without connecting. */
  known: (method: string) => boolean;
  /** The same, after connecting first if there is no connection yet. */
  afterConnect: (method: string) => Promise<boolean>;
}
let probe: MethodProbe | null = null;

/** Called once by `gateway-rpc.ts`: how to ask the live connection about a method. */
export function setGatewayMethodProbe(next: MethodProbe | null): void {
  probe = next;
}

/**
 * Whether the gateway Nerve is connected to right now is known not to take `method`, without
 * starting a connection. For a route that does not otherwise talk to the gateway (a local CLI or
 * file), so it never waits on one; false when not connected or nothing is known.
 */
export function gatewayKnownToLack(method: string): boolean {
  return probe ? probe.known(method) : false;
}

/**
 * Whether the connected gateway is known not to take `method` (it listed its methods without it).
 * Connects first if needed; false when nothing is known. For a route that must decide before it
 * starts; a plain `gatewayRpcCall` already refuses such a method by itself.
 */
export async function gatewayLacks(method: string): Promise<boolean> {
  if (!probe) return false;
  try {
    return await probe.afterConnect(method);
  } catch {
    return false;
  }
}
