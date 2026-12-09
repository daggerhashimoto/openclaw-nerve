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
 */
import { useSyncExternalStore } from 'react';
import { gatewayLacks } from './gatewayPolicy';

let current: ReadonlySet<string> | null = null;
const listeners = new Set<() => void>();

/** Set the list for this page's connection: a connect reply's list, or null for none / disconnected. */
export function publishGatewayMethods(methods: ReadonlySet<string> | null): void {
  if (current === methods) return;
  current = methods;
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
