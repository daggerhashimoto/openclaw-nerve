/**
 * Nerve's own HTTPS listener: whether it starts, and the server it runs.
 *
 * HTTPS starts whenever the certificate pair exists, unless SSL_PORT is set to
 * an empty value. A missing SSL_PORT keeps the certificate-only behavior on any
 * bind address: older .env files have no SSL_PORT line because setup used to
 * omit the default 3443, and a Tailscale Serve endpoint may proxy to
 * https+insecure://localhost:3443. Setup writes `SSL_PORT=` to turn the
 * listener off while leaving certs/ in place.
 *
 * `scripts/setup.ts` applies the same rule in `--check` and `--defaults`.
 * @module
 */

import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';

export function httpsListenerEnabled(sslPortEnv: string | undefined, certsPresent: boolean): boolean {
  return certsPresent && sslPortEnv !== '';
}

/**
 * Start the HTTPS listener with the adapter the HTTP listener uses, so both
 * ports answer alike. Every body streams as the route produces it (video and
 * audio ranges, large downloads, SSE), the route gets the socket in
 * `env.incoming` for `getConnInfo()`, and the request URL is `https:`. The
 * size cap on `/api/*` request bodies is the `bodyLimit` middleware in app.ts.
 *
 * Returns the `https.Server`, for the WebSocket proxy to attach to and for
 * shutdown to close.
 */
export function startHttpsListener(
  options: {
    fetch: Parameters<typeof serve>[0]['fetch'];
    port: number;
    hostname: string;
    cert: Buffer;
    key: Buffer;
  },
  onListening?: (info: AddressInfo) => void,
): https.Server {
  return serve(
    {
      fetch: options.fetch,
      port: options.port,
      hostname: options.hostname,
      createServer: https.createServer,
      serverOptions: { cert: options.cert, key: options.key },
    },
    onListening,
  ) as unknown as https.Server;
}
