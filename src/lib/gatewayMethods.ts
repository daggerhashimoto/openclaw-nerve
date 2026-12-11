/**
 * The method list of the Gateway this page is connected to, for any feature to ask about.
 *
 * The socket hook publishes the list from every connect reply (`hello-ok.features.methods`) and
 * clears it on disconnect, so a reconnect to a different Gateway replaces it. A feature asks with
 * `useGatewayLacks` (React) or `gatewayLacksNow` (plain code) whether a method is known to be
 * absent; that is true only when the Gateway sent a list and left the method out. Before connect,
 * and for a Gateway that sends no list, the answer is false and the feature behaves as before.
 *
 * It lives outside React context so a hook deep in the tree can ask without a provider, and so a
 * test that renders a feature on its own sees "unknown", as it always did.
 *
 * It also keeps what Nerve's own routes answered with "not available on this gateway" (a typed
 * body with `code: 'gateway_unsupported'`): some of that only the server knows (no OpenClaw config,
 * transcripts or CLI on its host, a workspace that is not there). Read through `fetchGatewayRoute`,
 * such a route is asked once per connection: until the next connect reply, asking again answers from
 * memory with no request. The answer is recognised by its code, whatever the status: reads get it
 * with 200 and actions with 501 (see `isGatewayUnsupported` and `server/lib/gateway-support.ts`).
 */
import { useSyncExternalStore } from 'react';
import { gatewayLacks, isGatewayUnsupported } from './gatewayPolicy';

let current: ReadonlySet<string> | null = null;
const listeners = new Set<() => void>();

/** Set the list for this page's connection: a connect reply's list, or null for none / disconnected. */
export function publishGatewayMethods(methods: ReadonlySet<string> | null): void {
  if (current === methods) return;
  current = methods;
  for (const listener of listeners) listener();
}

/** Whether this connection's connect reply announced server capabilities (OpenClaw's does). */
let announcesCapabilities = false;

/** Set with each connect reply (`readGatewayAnnouncesCapabilities`); false when disconnected. */
export function publishGatewayAnnouncesCapabilities(announces: boolean): void {
  if (announcesCapabilities === announces) return;
  announcesCapabilities = announces;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function snapshot(): ReadonlySet<string> | null {
  return current;
}

/** Whether the connected Gateway is known not to take one of `names`, for code outside React. */
export function gatewayLacksNow(...names: string[]): boolean {
  return gatewayLacks(current, ...names);
}

/** Whether the connected Gateway is known not to take one of `names`; re-renders when a connect brings a new list. */
export function useGatewayLacks(...names: string[]): boolean {
  return gatewayLacks(useSyncExternalStore(subscribe, snapshot, snapshot), ...names);
}

/**
 * Whether no subagent can be started on this gateway. The server starts one with sessions.create and
 * sessions.send, and falls back to asking the parent (sessions.list and chat.send) when the gateway
 * does not take those: only a gateway that lacks both ways has none.
 */
export function useSubagentSpawnAbsent(): boolean {
  const methods = useSyncExternalStore(subscribe, snapshot, snapshot);
  return gatewayLacks(methods, 'sessions.create', 'sessions.send') && gatewayLacks(methods, 'sessions.list', 'chat.send');
}

/** Typed "not available on this gateway" answers by route key, with their status, for the current connection. */
const unsupportedRoutes = new Map<string, { status: number; body: unknown }>();
/** The newest request made for each key, so a late answer to an older one is not remembered. */
const latestRequest = new Map<string, number>();
/**
 * Which connection the answers belong to: it moves on every reset, so an answer to a request made
 * on an earlier connection is never kept for the next one.
 */
let routeEpoch = 0;

/**
 * Forget every remembered route answer: a new connection began (a connect reply after an earlier
 * one, or the page let go of its socket), and it may be to a gateway that has what the last lacked.
 */
export function forgetGatewayRouteAnswers(): void {
  routeEpoch += 1;
  unsupportedRoutes.clear();
  // Every subscriber hears it; one whose own answer did not change does not render again
  for (const listener of listeners) listener();
}

/**
 * Forget one route's answer on this connection, for an operator who asks again on purpose (a
 * Refresh): what the route needs may have appeared on Nerve's host since (an OpenClaw CLI, say).
 */
export function forgetGatewayRouteAnswer(key: string): void {
  if (!unsupportedRoutes.delete(key)) return;
  for (const listener of listeners) listener();
}

/** The memory key of a route: its path, or what the caller names (a per-agent workspace, say). */
function routeKey(url: string): string {
  return url.split('?')[0];
}

/** Whether `key` answered "not available on this gateway" on this connection, for code outside React. */
export function gatewayRouteUnsupportedNow(key: string): boolean {
  return unsupportedRoutes.has(key);
}

/** Whether `key` answered "not available on this gateway" on this connection; re-renders when that changes. */
export function useGatewayRouteUnsupported(key: string): boolean {
  return useSyncExternalStore(subscribe, () => unsupportedRoutes.has(key), () => unsupportedRoutes.has(key));
}

/** The workspace files of one agent share one answer: there is no way to read them, or there is. */
export function workspaceFilesRouteKey(agentId: string): string {
  return `/api/workspace/*?agentId=${agentId}`;
}

/**
 * `fetch` for a request to a Nerve route that can answer "not available on this gateway". The
 * first such answer (a typed body, 200 for a read, 501 for an action) is remembered under `key`
 * (the path by default) until the next connect reply; asking again meanwhile gets the same answer, with
 * the same status, back at once and without a request. Any other answer passes through untouched,
 * so on a gateway that offers the route this is plain `fetch`.
 */
export async function fetchGatewayRoute(url: string, init?: RequestInit, key = routeKey(url)): Promise<Response> {
  const remembered = unsupportedRoutes.get(key);
  if (remembered !== undefined) {
    return new Response(JSON.stringify(remembered.body), {
      status: remembered.status,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  const request = (latestRequest.get(key) ?? 0) + 1;
  latestRequest.set(key, request);
  const epoch = routeEpoch;
  const res = init === undefined ? await fetch(url) : await fetch(url, init);
  // Only the newest request for a key, made on this connection, speaks for it: a late answer to an
  // older one, or to one made on an earlier connection, changes nothing
  const current = () => latestRequest.get(key) === request && routeEpoch === epoch;
  const json = typeof res.clone === 'function' && res.headers?.get?.('content-type')?.includes('json');
  if (json && current()) {
    const body: unknown = await res.clone().json().catch(() => null);
    if (isGatewayUnsupported(body) && current() && !unsupportedRoutes.has(key)) {
      unsupportedRoutes.set(key, { status: res.status, body });
      for (const listener of listeners) listener();
    }
  }
  return res;
}

/** The current connection's number, for code outside React (capture it before a request, compare after). */
export function gatewayRouteEpochNow(): number {
  return routeEpoch;
}

/** Changes on every new connection (every reset of the route answers); for state learned per connection. */
export function useGatewayRouteEpoch(): number {
  return useSyncExternalStore(subscribe, () => routeEpoch, () => routeEpoch);
}

/**
 * Whether the connected gateway serves the agent's memory through its own agent files, so a
 * workspace that is not on this host can still be managed in the Memory panel: it lists
 * `agents.files.get` and `agents.files.set`, and it is not OpenClaw, whose remote (sandboxed)
 * workspace keeps the sandbox notice as before. OpenClaw announces its server capabilities in
 * every operator connect reply; a gateway that lists the file methods and announces none keeps
 * those files itself. False with no method list, so an older gateway changes nothing.
 */
export function useGatewayServesMemoryFiles(): boolean {
  const methods = useSyncExternalStore(subscribe, snapshot, snapshot);
  const announces = useSyncExternalStore(subscribe, () => announcesCapabilities, () => announcesCapabilities);
  return !!methods && methods.has('agents.files.get') && methods.has('agents.files.set') && !announces;
}
