/**
 * Who is calling /api/notes: the operator (Nerve session cookie, or any local
 * caller when NERVE_AUTH is off) or an agent/plugin holding NERVE_NOTES_TOKEN.
 *
 * The bearer token is separate from the operator password and only opens the
 * notes API (read, search, create, edit). Deleting stays operator-only; an
 * agent archives instead.
 * @module
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import type { Context } from 'hono';
import { getCookie } from 'hono/cookie';
import { config, SESSION_COOKIE_NAME } from './config.js';
import { verifySession } from './session.js';
import { readBearerToken } from './calls-auth.js';

export type NotesCaller = 'operator' | 'agent';

/** Paths where a bearer notes token may stand in for the session cookie. */
export function isNotesApiPath(pathname: string): boolean {
  return pathname === '/api/notes' || pathname.startsWith('/api/notes/');
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/** Constant-time check against NERVE_NOTES_TOKEN. Always false when it is unset. */
export function verifyNotesToken(token: string | null): boolean {
  const expected = config.notes?.token;
  if (!expected || !token) return false;
  return timingSafeEqual(digest(token), digest(expected));
}

/**
 * Resolve the caller. A request that presents a bearer token is judged on the
 * token alone (`'invalid'` when it does not match), so a wrong token never
 * falls back to operator access, even with auth disabled.
 */
export function resolveNotesCaller(c: Context): NotesCaller | 'invalid' | null {
  const bearer = readBearerToken(c.req.header('authorization'));
  if (bearer !== null) return verifyNotesToken(bearer) ? 'agent' : 'invalid';
  if (!config.auth) return 'operator';
  const cookie = getCookie(c, SESSION_COOKIE_NAME);
  if (!cookie) return null;
  return verifySession(cookie, config.sessionSecret) ? 'operator' : null;
}
