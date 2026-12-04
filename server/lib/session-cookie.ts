/**
 * Session cookie — signs a fresh session and sets it on a response.
 *
 * Login and the sliding renewal in the auth middleware both use it, so the
 * cookie always carries the same options.
 * @module
 */

import type { Context } from 'hono';
import { setCookie } from 'hono/cookie';
import { config, SESSION_COOKIE_NAME } from './config.js';
import { createSession } from './session.js';

/** Set a freshly signed session cookie: HttpOnly, SameSite=Strict, and Secure when the request came over HTTPS. */
export function setSessionCookie(c: Context): void {
  setCookie(c, SESSION_COOKIE_NAME, createSession(config.sessionSecret, config.sessionTtlMs), {
    httpOnly: true,
    sameSite: 'Strict',
    secure: c.req.url.startsWith('https'),
    path: '/',
    maxAge: Math.floor(config.sessionTtlMs / 1000),
  });
}
