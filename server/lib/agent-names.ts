/**
 * Agents' display names, for messages that leave Nerve such as a phone's
 * incoming-call screen: the Gateway identity name (`main` → `Kim`), not the
 * agent id.
 *
 * Read with `agents.list` and cached for ten minutes. A lookup waits for the
 * Gateway only while nothing is cached yet, and never longer than the caller
 * allows; otherwise it answers from the cache and refreshes in the background.
 * @module
 */

import { gatewayRpcCall } from './gateway-rpc.js';

const TTL_MS = 10 * 60_000;
const RPC_TIMEOUT_MS = 5_000;

let names = new Map<string, string>();
let loadedAt = 0;
let inflight: Promise<void> | null = null;

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** `id → display name` from an `agents.list` result: the identity name, else the agent's own name. */
export function parseAgentNames(result: unknown): Map<string, string> {
  const parsed = new Map<string, string>();
  const list = (result as { agents?: unknown } | null)?.agents;
  if (!Array.isArray(list)) return parsed;
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const agent = entry as { id?: unknown; name?: unknown; identity?: { name?: unknown } | null };
    const id = text(agent.id);
    if (!id) continue;
    const identityName = text(agent.identity?.name);
    const ownName = text(agent.name);
    const name = identityName ?? (ownName && ownName !== id ? ownName : undefined);
    if (name) parsed.set(id, name);
  }
  return parsed;
}

function refresh(): Promise<void> {
  inflight ??= gatewayRpcCall('agents.list', {}, RPC_TIMEOUT_MS)
    .then((result) => {
      const parsed = parseAgentNames(result);
      if (parsed.size > 0) {
        names = parsed;
        loadedAt = Date.now();
      }
    })
    .catch(() => undefined)
    .finally(() => { inflight = null; });
  return inflight;
}

/**
 * The agent's display name, or undefined when the Gateway hasn't said. Waits up
 * to `maxWaitMs` only while the cache is empty.
 */
export async function lookupAgentDisplayName(agentId: string, maxWaitMs = 1_500): Promise<string | undefined> {
  if (Date.now() - loadedAt > TTL_MS) {
    const pending = refresh();
    if (names.size === 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([pending, new Promise<void>((resolve) => { timer = setTimeout(resolve, maxWaitMs); })]);
      clearTimeout(timer);
    }
  }
  return names.get(agentId);
}

/** Test hook: forget the cached names. */
export function resetAgentNames(): void {
  names = new Map();
  loadedAt = 0;
  inflight = null;
}
