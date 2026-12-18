/**
 * Authentication middleware for Hono.
 *
 * When `NERVE_AUTH` is enabled, requires a valid signed session cookie on all
 * `/api/*` routes except public ones (auth endpoints, health check). Static
 * files and SPA routes pass through — the frontend login gate handles those.
 *
 * On `/api/calls` and `/api/notes`, a bearer token scoped to that API
 * (`NERVE_CALLS_TOKEN`, `NERVE_NOTES_TOKEN`) stands in for the cookie. A
 * bearer is judged on its token alone, and each token opens only its own API.
 * @module
 */

import { createMiddleware } from 'hono/factory';
import { getCookie } from 'hono/cookie';
import { config, SESSION_COOKIE_NAME } from '../lib/config.js';
import { verifySession } from '../lib/session.js';
import { setSessionCookie } from '../lib/session-cookie.js';
import { isCallsApiPath, readBearerToken, verifyCallsToken } from '../lib/calls-auth.js';
import { isNotesApiPath, verifyNotesToken } from '../lib/notes-auth.js';

/** Routes that don't require authentication */
const PUBLIC_ROUTES = [
  '/api/auth/login',
  '/api/auth/logout',
  '/api/auth/status',
  '/api/version',
  '/health',
];

/**
 * Authentication middleware.
 * When NERVE_AUTH is enabled, requires a valid signed session cookie
 * on all /api/* routes except public ones. Static files pass through.
 */
export const authMiddleware = createMiddleware(async (c, next) => {
  // Every answer on the notes API is uncacheable, including the ones this
  // middleware refuses before the notes routes are reached.
  if (isNotesApiPath(c.req.path)) c.header('Cache-Control', 'no-store');

  // A request that presents a bearer token on a token-aware path is judged on
  // that token alone, whether or not sessions are enabled. The calls token
  // never opens notes, and the notes token never opens calls.
  const bearer = readBearerToken(c.req.header('authorization'));
  if (bearer !== null) {
    if (isCallsApiPath(c.req.path)) {
      return verifyCallsToken(bearer)
        ? next()
        : c.json({ error: 'Invalid calls token', code: 'unauthorized' }, 401);
    }
    if (isNotesApiPath(c.req.path)) {
      return verifyNotesToken(bearer)
        ? next()
        : c.json({ error: 'Invalid notes token', code: 'unauthorized' }, 401);
    }
  }

  // Auth disabled — pass through everything
  if (!config.auth) return next();

  // Non-API routes (static files, SPA) — pass through
  // The frontend login gate handles rendering the login page
  if (!c.req.path.startsWith('/api/') && c.req.path !== '/health') return next();

  // Public API routes — always accessible
  if (PUBLIC_ROUTES.some(route => c.req.path === route)) return next();

  // Check session cookie
  const token = getCookie(c, SESSION_COOKIE_NAME);
  if (!token) {
    return c.json({ error: 'Authentication required' }, 401);
  }

  const session = verifySession(token, config.sessionSecret);
  if (!session) {
    return c.json({ error: 'Invalid or expired session' }, 401);
  }

  // Slide the session: once more than half its lifetime has passed, the next
  // request hands out a fresh cookie, so a session in use does not run out
  // after one fixed stretch from sign-in.
  if (Date.now() - session.iat > config.sessionTtlMs / 2) {
    setSessionCookie(c);
  }

  return next();
});
