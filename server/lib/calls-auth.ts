/**
 * Who is calling /api/calls: the operator (Nerve session cookie, or any local
 * caller when NERVE_AUTH is off) or an agent/plugin holding NERVE_CALLS_TOKEN.
 *
 * The bearer token is separate from the operator password and only opens the
 * agent-facing call endpoints (create, read one, wait, cancel). Answer,
 * decline and the missed-call list stay operator-only.
 * @module
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import type { Context } from 'hono';
import { getCookie } from 'hono/cookie';
import { config, SESSION_COOKIE_NAME } from './config.js';
import { verifySession } from './session.js';

export type CallsCaller = 'operator' | 'agent';

/** Paths where a bearer calls token may stand in for the session cookie. */
export function isCallsApiPath(pathname: string): boolean {
  return pathname === '/api/calls' || pathname.startsWith('/api/calls/');
}

/** The bearer token from an Authorization header, or null. */
export function readBearerToken(header: string | undefined | null): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header.trim());
  return match ? match[1] : null;
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/** Constant-time check against NERVE_CALLS_TOKEN. Always false when it is unset. */
export function verifyCallsToken(token: string | null): boolean {
  const expected = config.calls?.token;
  if (!expected || !token) return false;
  return timingSafeEqual(digest(token), digest(expected));
}

/**
 * Resolve the caller. A request that presents a bearer token is judged on the
 * token alone (`'invalid'` when it does not match), so a wrong token never
 * falls back to operator access, even with auth disabled.
 */
export function resolveCallsCaller(c: Context): CallsCaller | 'invalid' | null {
  const bearer = readBearerToken(c.req.header('authorization'));
  if (bearer !== null) return verifyCallsToken(bearer) ? 'agent' : 'invalid';
  if (!config.auth) return 'operator';
  const cookie = getCookie(c, SESSION_COOKIE_NAME);
  if (!cookie) return null;
  return verifySession(cookie, config.sessionSecret) ? 'operator' : null;
}
