/**
 * GET /api/agent-avatar?path=<gateway avatar path>
 * GET /api/agent-avatar/<agentId>: the same picture where only the id is known, `/avatar/<agentId>`
 *
 * Proxies the avatar image the gateway serves for an agent. OpenClaw holds an agent's avatar in
 * its identity and serves it from a same-origin control-UI route such as `/avatar/<agentId>`;
 * that path needs the gateway token, which the browser must never hold, so Nerve fetches it here.
 *
 * Only that one path shape is accepted, and only raster images are passed through (an SVG served
 * from Nerve's origin could run script). The token is used only for clients the WebSocket proxy
 * would inject it for: an authenticated session, or loopback when auth is off.
 */

import { Hono, type Context } from 'hono';
import { getConnInfo } from '@hono/node-server/conninfo';
import { config } from '../lib/config.js';
import { canInjectGatewayToken } from '../lib/trust-utils.js';
import { rateLimitPolling } from '../middleware/rate-limit.js';

const app = new Hono();

/**
 * OpenClaw's resource builder prepends a normalized control-UI base path, which may contain
 * multiple segments. Accept plain segments followed by `/avatar/<agent id>` and only `?v=<token>`.
 */
const AVATAR_PATH_RE = /^\/(?:[a-z0-9_-]+\/)*avatar\/[a-z0-9][a-z0-9_-]{0,63}$/i;
const AVATAR_QUERY_RE = /^v=[A-Za-z0-9._~-]+$/;
const AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

/** Raster image types Nerve serves from its own origin; never SVG, HTML or anything that can run script. */
export const ALLOWED_AVATAR_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']);

/** OpenClaw's avatar size limit, enforced on the actual response bytes. */
export const AVATAR_MAX_BYTES = 2 * 1024 * 1024;

const FETCH_TIMEOUT_MS = 30_000;
const BODY_TIMEOUT_MS = 10_000;

/**
 * The body read up to `maxBytes`, or null: anything beyond the bound, a body that never ends, or
 * one that fails midway is refused whole, never partly served.
 */
async function readBounded(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<Uint8Array | null> {
  if (!body) return null;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timer: NodeJS.Timeout | undefined;
  // The server's ES2022 library does not include Promise.withResolvers.
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('body timed out')), BODY_TIMEOUT_MS);
  });
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), timedOut]);
      if (next.done) {
        const all = new Uint8Array(size);
        let at = 0;
        for (const chunk of chunks) {
          all.set(chunk, at);
          at += chunk.byteLength;
        }
        return all;
      }
      size += next.value.byteLength;
      if (size > maxBytes) return null;
      chunks.push(next.value);
    }
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    reader.cancel().catch(() => {});
  }
}

/** The gateway's HTTP origin, also when it is configured as a WebSocket URL. */
export function gatewayOrigin(): string {
  const url = new URL(config.gatewayUrl.replace(/^ws(s?):/, 'http$1:'));
  return url.origin;
}

/** The caller as the trust check sees it: the socket address plus forwarding headers. */
function requestClient(c: Context) {
  let remoteAddress: string | undefined;
  try {
    remoteAddress = getConnInfo(c).remote.address;
  } catch {
    // No socket information (e.g. app.request in tests); treated as untrusted unless auth is on.
  }
  return { socket: { remoteAddress }, headers: c.req.header() };
}

/** The gateway URL for an accepted avatar path, or null when the path is refused. */
export function resolveAgentAvatarUrl(rawPath: string): string | null {
  const question = rawPath.indexOf('?');
  const path = question < 0 ? rawPath : rawPath.slice(0, question);
  const search = question < 0 ? '' : rawPath.slice(question + 1);
  if (!path || rawPath.length > 512 || !AVATAR_PATH_RE.test(path)) return null;
  if (search && !AVATAR_QUERY_RE.test(search)) return null;
  const origin = gatewayOrigin();
  const target = new URL(`${path}${search ? `?${search}` : ''}`, origin);
  // Percent-encoded dot segments are normalised by the URL parser; refuse anything it rewrote.
  if (target.origin !== origin || target.pathname !== path) return null;
  return target.toString();
}

async function serveAvatar(c: Context, path: string) {
  const target = resolveAgentAvatarUrl(path);
  if (!target) return c.json({ ok: false, error: 'Not an agent avatar path' }, 400);
  if (!config.gatewayToken) return c.json({ ok: false, error: 'Gateway token is not configured' }, 503);
  if (!canInjectGatewayToken(requestClient(c))) {
    return c.json({ ok: false, error: 'Agent avatars are only served to trusted clients' }, 403);
  }

  let upstream: Response;
  try {
    upstream = await fetch(target, {
      headers: { Authorization: `Bearer ${config.gatewayToken}` },
      redirect: 'manual',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    console.warn('[agent-avatar] gateway fetch failed:', (err as Error).message);
    return c.json({ ok: false, error: 'Gateway unreachable' }, 502);
  }

  if (upstream.status === 404) {
    await upstream.body?.cancel().catch(() => {});
    return c.json({ ok: false, error: 'Avatar not found' }, 404);
  }
  const contentType = (upstream.headers.get('Content-Type') ?? '').split(';')[0].trim().toLowerCase();
  if (!upstream.ok || !ALLOWED_AVATAR_TYPES.has(contentType)) {
    await upstream.body?.cancel().catch(() => {});
    return c.json({ ok: false, error: 'Gateway did not return an avatar' }, 502);
  }

  // A lying or absent Content-Length says nothing: the body itself is read up to the bound and
  // no further, so an oversized stream is cut off before it is ever held.
  const bytes = await readBounded(upstream.body, AVATAR_MAX_BYTES);
  if (!bytes) {
    return c.json({ ok: false, error: 'Gateway avatar is too large or does not end' }, 502);
  }

  const headers: Record<string, string> = {
    'Content-Type': contentType,
    'X-Content-Type-Options': 'nosniff',
    // The gateway's `?v=` changes with the picture, so what has one can stay in the browser
    'Cache-Control': target.includes('?v=') ? 'private, max-age=604800' : 'private, no-cache',
    'Content-Security-Policy': "default-src 'none'; sandbox",
  };
  headers['Content-Length'] = String(bytes.byteLength);
  return new Response(bytes, { status: 200, headers });
}

// A roster costs one request per agent, and desktop and browser share the same client IP.
app.get('/api/agent-avatar', rateLimitPolling, (c) => serveAvatar(c, c.req.query('path') ?? ''));
app.get('/api/agent-avatar/:agentId', rateLimitPolling, (c) => {
  // The id comes decoded, so it may hold a `/` or a `?` that the path check would let through
  const agentId = c.req.param('agentId');
  if (!AGENT_ID_RE.test(agentId)) return c.json({ ok: false, error: 'Not an agent id' }, 400);
  return serveAvatar(c, `/avatar/${agentId}`);
});

export default app;
