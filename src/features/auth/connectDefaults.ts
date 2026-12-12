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

export async function fetchConnectDefaults(ms = 3000) {
  const signal = timeoutSignal(ms);
  try {
    const resp = await fetch('/api/connect-defaults', { signal });
    const defaults: ConnectDefaults | null = resp.ok ? await resp.json() : null;
    return { defaults, timedOut: false };
  } catch {
    // Record the outcome now. A slow app chunk can consume the result after
    // the deadline even when the server already answered with an error.
    return { defaults: null, timedOut: signal.aborted };
  }
}

export const InitialConnectDefaults = createContext<() => ReturnType<typeof fetchConnectDefaults>>(fetchConnectDefaults);
