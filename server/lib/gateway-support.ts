/**
 * What the connected gateway can serve, and the one answer a route gives when it cannot.
 *
 * A gateway lists the methods it takes in `hello-ok.features.methods`. One that implements only
 * part of OpenClaw's surface lists only that part, and an older OpenClaw sends no list at all.
 * `gateway-rpc.ts` reads the list from each connect reply and registers itself here as the probe;
 * a method counts as absent only when a list came and left it out, so with no list (or no probe)
 * nothing is known and a route goes on as it always has.
 *
 * A route whose gateway method, gateway tool, or local OpenClaw file or CLI is not there gives one
 * typed answer: the route's usual fields (an empty list, a `source`), then `ok: false`,
 * `code: 'gateway_unsupported'`, `error` and `missing`. The client tells it apart from a failure by
 * `code`, never by the status. On a full OpenClaw gateway, and on one that sends no method list,
 * no route gives it. Tools are not methods: a tool 404 counts as "not there" only from a gateway
 * that lists its methods without `tools.invoke` (no tools at all, see `gateway-client.ts`); from
 * one that has tools it is an ordinary failure, as before.
 *
 * The status depends on what the request was, and the difference is deliberate:
 *
 * - A read the page makes on its own (on load, on a timer, when a view opens: the crons list, the
 *   model catalog, usage, workspace files, skills, the Desk summaries) answers **200**
 *   (`gatewayUnsupportedRead`). "This gateway does not offer that" is a complete answer to such a
 *   read, not a failed request. A browser logs every non-2xx fetch as a console error, and page
 *   code cannot stop it, so a 501 here would put red lines in the console of a page that works.
 * - A request that carries out something the operator asked for (run a Kanban task, change a
 *   session, save a file, restart, call, store a memory) answers **501**
 *   (`gatewayUnsupportedAction`). The action did not happen, once, at the moment of the click, and a
 *   client that is not ours (an agent driving the API) must not read the refusal as success.
 *
 * Do not move a read back to 501 to make it look like an error, or an action to 200 to quiet it.
 * A read whose 200 means something else to its consumer (image bytes from `/api/sessions/media`)
 * stays an action-style 501.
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
 * "Not available on this gateway" for a read the page makes on its own: HTTP 200 with the typed
 * body, after the route's usual fields so a client that reads only those still finds them. 200 on
 * purpose (see the module comment): it is an answer, not a failure, and a non-2xx read would log a
 * console error in every page that works as it should.
 */
export function gatewayUnsupportedRead(c: Context, missing: string, extra: Record<string, unknown> = {}) {
  return c.json({ ...extra, ...gatewayUnsupportedBody(missing) }, 200);
}

/**
 * "Not available on this gateway" for a request that carries out an action the operator asked for:
 * HTTP 501 with the typed body. The action did not happen, and a client must not read it as done.
 */
export function gatewayUnsupportedAction(c: Context, missing: string, extra: Record<string, unknown> = {}) {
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

/** No dedicated Stop/reset fence capability. Treat any native intervention
 * signal as modern, even on a partial method list. */
export function hasSessionFences(hello: unknown): boolean {
  const features = (hello as { features?: { methods?: unknown; capabilities?: unknown } })?.features;
  const methods = features?.methods;
  const caps = features?.capabilities;
  return (Array.isArray(caps) && caps.includes('chat-input-custody-v1')) ||
    (Array.isArray(methods) && ['chat.steerNow', 'chat.pendingInputs.own', 'chat.pendingInputs.dismiss',
      'sessions.processes.list', 'sessions.processes.stop'].some(name => methods.includes(name)));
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
  /** Whether the gateway listed `method` at connect (connecting first): false without a list. */
  listsAfterConnect?: (method: string) => Promise<boolean>;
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

/**
 * Whether the connected gateway listed `method` at connect, connecting first if needed. False when
 * it sent no list or there is no connection: only a gateway that says it takes a method is asked
 * for it in place of something else.
 */
export async function gatewayLists(method: string): Promise<boolean> {
  if (!probe?.listsAfterConnect) return false;
  try {
    return await probe.listsAfterConnect(method);
  } catch {
    return false;
  }
}
