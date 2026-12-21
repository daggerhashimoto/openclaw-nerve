/**
 * Input validation functions for the setup CLI.
 */

import net from 'node:net';

/** Check if a string is a valid HTTP(S) URL. */
export function isValidUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return ['http:', 'https:'].includes(u.protocol);
  } catch {
    return false;
  }
}

/** Strip trailing slashes so health and tool paths never double-slash. */
export function normalizeGatewayUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

/** Check if a port number is valid (1–65535). */
export function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/** Check if a port is available for binding. */
export async function isPortAvailable(port: number, host: string = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => {
      server.close();
      resolve(true);
    });
    server.listen(port, host);
  });
}

/**
 * The port setup writes into .env: `port` when nothing listens on it, otherwise
 * the first port `ask` returns that nothing listens on. A port already in the
 * .env is kept unchecked, because a running Nerve holds it.
 */
export async function chooseFreePort(opts: {
  port: string;
  existingPort?: string;
  ask: (takenPort: string) => Promise<string>;
  isAvailable?: (port: number) => Promise<boolean>;
}): Promise<string> {
  const isAvailable = opts.isAvailable ?? isPortAvailable;
  let port = opts.port.trim();
  const existingPort = opts.existingPort?.trim();
  if (existingPort && port === existingPort && isValidPort(Number(existingPort))) {
    return String(Number(existingPort));
  }
  while (!isValidPort(Number(port)) || !(await isAvailable(Number(port)))) {
    // An answer such as " 3090 " is written as "3090": the port ends up in a URL.
    port = String(Number((await opts.ask(port)).trim()));
  }
  return String(Number(port));
}

/** Test if the OpenClaw gateway is reachable and, when provided, the token is actually accepted. */
export async function testGatewayConnection(url: string, token?: string): Promise<{ ok: boolean; message: string }> {
  const baseUrl = normalizeGatewayUrl(url);
  try {
    const healthResp = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(5000) });
    if (!healthResp.ok) {
      return { ok: false, message: `Gateway returned HTTP ${healthResp.status}` };
    }

    if (!token?.trim()) {
      return { ok: true, message: 'Gateway reachable' };
    }

    const authResp = await fetch(`${baseUrl}/tools/invoke`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ tool: 'sessions_list', args: { limit: 1 } }),
      signal: AbortSignal.timeout(5000),
    });

    if (!authResp.ok) {
      if (authResp.status === 401 || authResp.status === 403) {
        return { ok: false, message: 'Gateway auth token rejected' };
      }
      return { ok: false, message: `Could not confirm gateway auth, validation returned HTTP ${authResp.status}` };
    }

    const payload = await authResp.json() as { ok?: boolean; error?: { message?: string } };
    if (payload.ok === true) {
      return { ok: true, message: 'Gateway reachable and token validated' };
    }

    return {
      ok: false,
      message: `Could not confirm gateway auth, tool call failed: ${payload.error?.message || 'unexpected response'}`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, message: `Cannot reach gateway: ${msg}` };
  }
}

/** Loose validation for OpenAI API key format. */
export function isValidOpenAIKey(key: string): boolean {
  // OpenAI keys start with sk- and are long
  return key.startsWith('sk-') && key.length > 20;
}

/** Loose validation for Replicate API token format. */
export function isValidReplicateToken(token: string): boolean {
  // Replicate tokens are typically r8_ prefixed or just long alphanumeric
  return token.length > 10;
}
