/** Tests for the security headers middleware. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';

describe('securityHeaders middleware', () => {
  let origEnv: string | undefined;

  beforeEach(() => {
    origEnv = process.env.NODE_ENV;
    vi.resetModules();
  });

  afterEach(() => {
    process.env.NODE_ENV = origEnv;
    vi.restoreAllMocks();
  });

  async function buildApp() {
    const { securityHeaders } = await import('./security-headers.js');
    const app = new Hono();
    app.use('*', securityHeaders);
    app.get('/test', (c) => c.text('ok'));
    return app;
  }

  it('sets Content-Security-Policy header', async () => {
    const app = await buildApp();
    const res = await app.request('/test');
    const csp = res.headers.get('Content-Security-Policy');
    expect(csp).toBeTruthy();
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("worker-src 'self'");
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).toMatch(/frame-src [^;]*https:\/\/www\.google\.com/);
  });

  it('allows the root-scoped service worker', async () => {
    const { securityHeaders } = await import('./security-headers.js');
    const app = new Hono();
    app.use('*', securityHeaders);
    app.get('/sw.js', (c) => c.body('worker'));

    const res = await app.request('/sw.js');

    expect(res.headers.get('Service-Worker-Allowed')).toBe('/');
  });

  it('sets X-Frame-Options to SAMEORIGIN', async () => {
    const app = await buildApp();
    const res = await app.request('/test');
    expect(res.headers.get('X-Frame-Options')).toBe('SAMEORIGIN');
  });

  it('sets X-Content-Type-Options to nosniff', async () => {
    const app = await buildApp();
    const res = await app.request('/test');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });

  it('sets X-XSS-Protection', async () => {
    const app = await buildApp();
    const res = await app.request('/test');
    expect(res.headers.get('X-XSS-Protection')).toBe('1; mode=block');
  });

  it('sets Referrer-Policy', async () => {
    const app = await buildApp();
    const res = await app.request('/test');
    expect(res.headers.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
  });

  it('sets Cache-Control to no-store when not already set', async () => {
    const app = await buildApp();
    const res = await app.request('/test');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });

  it('preserves existing Cache-Control if set by route', async () => {
    const { securityHeaders } = await import('./security-headers.js');
    const app = new Hono();
    app.use('*', securityHeaders);
    app.get('/cached', (c) => {
      c.header('Cache-Control', 'public, max-age=3600');
      return c.text('ok');
    });
    const res = await app.request('/cached');
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=3600');
  });

  it('preserves a Content-Security-Policy set by the route', async () => {
    const { securityHeaders } = await import('./security-headers.js');
    const app = new Hono();
    app.use('*', securityHeaders);
    app.get('/sandboxed', (c) => {
      c.header('Content-Security-Policy', "sandbox; default-src 'none'");
      return c.text('ok');
    });
    const res = await app.request('/sandboxed');
    expect(res.headers.get('Content-Security-Policy')).toBe("sandbox; default-src 'none'");
  });

  it('CSP includes connect-src with websocket origins', async () => {
    const app = await buildApp();
    const res = await app.request('/test');
    const csp = res.headers.get('Content-Security-Policy')!;
    expect(csp).toContain('ws://localhost:*');
    expect(csp).toContain('wss://localhost:*');
  });

  // The service worker fetches Google Fonts itself to cache them, and a
  // worker's fetch() is checked against connect-src, not style-src/font-src.
  it('lets the service worker fetch Google Fonts', async () => {
    const app = await buildApp();
    const res = await app.request('/test');
    const connectSrc = res.headers.get('Content-Security-Policy')!
      .split('; ')
      .find((directive) => directive.startsWith('connect-src '))!
      .split(' ');
    expect(connectSrc).toContain('https://fonts.googleapis.com');
    expect(connectSrc).toContain('https://fonts.gstatic.com');
  });
});
