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

/** The starter IDENTITY.md's stand-in names; same rule as `isPlaceholderIdentityName` on the web. */
const PLACEHOLDER_NAMES = new Set(['pick something you like', 'your name', 'not set yet', 'agent', 'name']);

function isPlaceholderName(value: string): boolean {
  let cleaned = value.replace(/\*\*|__/g, '').trim();
  for (let pass = 0; pass < 3; pass += 1) {
    const next = cleaned.replace(/^[*_`~]+|[*_`~]+$/g, '').trim().replace(/[.!?\u2026]+$/g, '').trim();
    if (next === cleaned) break;
    cleaned = next;
  }
  cleaned = cleaned.replace(/^\((.*)\)$/s, '$1').trim().toLowerCase();
  return cleaned === '' || PLACEHOLDER_NAMES.has(cleaned);
}

/** A usable name: non-blank and not a placeholder. */
function text(value: unknown): string | undefined {
  return typeof value === 'string' && !isPlaceholderName(value) ? value.trim() : undefined;
}

/**
 * `id → display name` from an `agents.list` result: the identity name, else the
 * agent's own name. Null when the result isn't an agent list.
 */
export function parseAgentNames(result: unknown): Map<string, string> | null {
  const list = (result as { agents?: unknown } | null)?.agents;
  if (!Array.isArray(list)) return null;
  const parsed = new Map<string, string>();
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const agent = entry as { id?: unknown; name?: unknown; identity?: { name?: unknown } | null };
    const id = typeof agent.id === 'string' ? agent.id.trim() : '';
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
      // A valid list replaces the cache, even an empty one; an invalid answer keeps it.
      const parsed = parseAgentNames(result);
      if (parsed) {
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
