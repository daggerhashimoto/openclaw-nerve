import { createContext } from 'react';

interface ConnectDefaults {
  wsUrl: string;
  token: string | null;
  authEnabled?: boolean;
  serverSideAuth?: boolean;
}

export interface TimeoutSignalHandle {
  signal: AbortSignal;
  clear: () => void;
}

/**
 * Safari-safe timeout AbortSignal helper (AbortSignal.timeout() is missing in Safari < 16.4).
 * Callers must invoke `clear()` in a `finally` block so fallback timers are released promptly.
 */
export function timeoutSignal(ms: number): TimeoutSignalHandle {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return {
      signal: AbortSignal.timeout(ms),
      clear: () => {},
    };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return {
    signal: controller.signal,
    clear: () => clearTimeout(timer),
  };
}

// Only the server can attest to trusted token injection. Never infer this from a
// loopback-looking URL, saved browser config, or an operator scope.
let trustedRelayUrl: string | undefined;
export function isTrustedRelayTarget(url: string): boolean {
  return !!trustedRelayUrl && trustedRelayUrl === url;
}

export async function fetchConnectDefaults(ms = 3000) {
  const timeout = timeoutSignal(ms);
  try {
    const resp = await fetch('/api/connect-defaults', { signal: timeout.signal });
    const defaults: ConnectDefaults | null = resp.ok ? await resp.json() : null;
    trustedRelayUrl = defaults?.serverSideAuth === true ? defaults.wsUrl : undefined;
    return { defaults, timedOut: false };
  } catch {
    trustedRelayUrl = undefined;
    // Record the outcome now. A slow app chunk can consume the result after
    // the deadline even when the server already answered with an error.
    return { defaults: null, timedOut: timeout.signal.aborted };
  } finally {
    timeout.clear();
  }
}

export const InitialConnectDefaults = createContext<() => ReturnType<typeof fetchConnectDefaults>>(fetchConnectDefaults);
