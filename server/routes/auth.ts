/**
 * Authentication routes — login, logout, and status.
 *
 * POST /api/auth/login  — Authenticate with password, receive session cookie.
 * POST /api/auth/logout — Clear session cookie.
 * GET  /api/auth/status — Check auth configuration and current session state.
 * @module
 */

import crypto from 'node:crypto';
import { Hono } from 'hono';
import { deleteCookie, getCookie } from 'hono/cookie';
import { config, SESSION_COOKIE_NAME } from '../lib/config.js';
import { verifySession, verifyPassword } from '../lib/session.js';
import { setSessionCookie } from '../lib/session-cookie.js';
import { rateLimitAuth } from '../middleware/rate-limit.js';

const app = new Hono();

function matchesGatewayTokenFallback(password: string): boolean {
  if (config.passwordHash || !config.gatewayToken) {
    return false;
  }

  const provided = Buffer.from(password);
  const expected = Buffer.from(config.gatewayToken);

  if (provided.length !== expected.length) {
    return false;
  }

  return crypto.timingSafeEqual(provided, expected);
}

/**
 * POST /api/auth/login
 * Accepts { password: string }
 * Sets HttpOnly session cookie on success.
 */
app.post('/api/auth/login', rateLimitAuth, async (c) => {
  // If auth is disabled, always succeed
  if (!config.auth) {
    return c.json({ ok: true, message: 'Auth disabled' });
  }

  try {
    const body = await c.req.json() as { password?: string };
    const password = body.password?.trim();

    if (!password) {
      return c.json({ error: 'Password required' }, 400);
    }

    let valid = false;

    if (config.passwordHash) {
      valid = await verifyPassword(password, config.passwordHash);
    } else if (matchesGatewayTokenFallback(password)) {
      valid = true;
    }

    if (!valid) {
      return c.json({ error: 'Invalid password' }, 401);
    }

    // Set the signed session cookie (HttpOnly, SameSite=Strict)
    setSessionCookie(c);

    return c.json({ ok: true });
  } catch {
    return c.json({ error: 'Invalid request' }, 400);
  }
});

/**
 * POST /api/auth/logout
 * Clears the session cookie.
 */
app.post('/api/auth/logout', (c) => {
  deleteCookie(c, SESSION_COOKIE_NAME, { path: '/' });
  return c.json({ ok: true });
});

/**
 * GET /api/auth/status
 * Returns whether auth is enabled and whether the current request is authenticated.
 */
app.get('/api/auth/status', (c) => {
  if (!config.auth) {
    return c.json({ authEnabled: false, authenticated: true });
  }

  const token = getCookie(c, SESSION_COOKIE_NAME);
  const session = token ? verifySession(token, config.sessionSecret) : null;

  return c.json({
    authEnabled: true,
    authenticated: !!session,
    loginMethod: config.passwordHash ? 'password' : config.gatewayToken ? 'gateway-token' : null,
  });
});

export default app;
