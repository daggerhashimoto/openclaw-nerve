import { createContext } from 'react';

interface ConnectDefaults {
  wsUrl: string;
  token: string | null;
  authEnabled?: boolean;
  serverSideAuth?: boolean;
}

function timeoutSignal(ms: number): AbortSignal {
  // AbortSignal.timeout() is unavailable in Safari <16.4.
  if (typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms);
  return controller.signal;
}

// Only the server can attest to trusted token injection. Never infer this from a
// loopback-looking URL, saved browser config, or an operator scope.
let trustedRelayUrl: string | undefined;
export function isTrustedRelayTarget(url: string): boolean {
  return !!trustedRelayUrl && trustedRelayUrl === url;
}

export async function fetchConnectDefaults(ms = 3000) {
  const signal = timeoutSignal(ms);
  try {
    const resp = await fetch('/api/connect-defaults', { signal });
    const defaults: ConnectDefaults | null = resp.ok ? await resp.json() : null;
    trustedRelayUrl = defaults?.serverSideAuth === true ? defaults.wsUrl : undefined;
    return { defaults, timedOut: false };
  } catch {
    trustedRelayUrl = undefined;
    // Record the outcome now. A slow app chunk can consume the result after
    // the deadline even when the server already answered with an error.
    return { defaults: null, timedOut: signal.aborted };
  }
}

export const InitialConnectDefaults = createContext<() => ReturnType<typeof fetchConnectDefaults>>(fetchConnectDefaults);
