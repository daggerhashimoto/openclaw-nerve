import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import { expect, it, vi } from 'vitest';
import { demoTiming as catalog } from '../../src/features/canvas/catalog';
import { demoTiming } from '../lib/demo-timing.js';
import { authMiddleware } from '../middleware/auth.js';
import { securityHeaders } from '../middleware/security-headers.js';
import { createSession } from '../lib/session.js';
import canvas, { reviewedPage } from './canvas.js';

vi.mock('../lib/config.js', () => ({
  config: { auth: true, sessionSecret: 'canvas-test', sessionTtlMs: 60000 },
  SESSION_COOKIE_NAME: 'test_session',
}));

const app = new Hono();
app.use('*', securityHeaders);
app.use('*', authMiddleware);
app.route('/', canvas);
const path = '/api/canvas/' + catalog.digest;
const signed = () => ({ headers: { Cookie: 'test_session=' + createSession('canvas-test', 60000) } });

it('pins the reviewed bytes and refuses to register a modified copy', () => {
  expect(Buffer.byteLength(demoTiming)).toBe(8061);
  expect(createHash('sha256').update(demoTiming).digest('hex')).toBe('6a207bc9d0efdff806ec8ddee4880fa593c4d5f4a2f126c0c59012e627d6ba0f');
  expect(reviewedPage(demoTiming + ' ')).toBeNull();
});

it('requires a signed session before lookup', async () => {
  expect((await app.request(path)).status).toBe(401);
  expect((await app.request('/api/canvas/' + 'a'.repeat(64), signed())).status).toBe(404);
});

it('serves only the catalog entry with the reviewed block hashes', async () => {
  const res = await app.request(path, signed());
  expect(res.status).toBe(200);
  expect(await res.text()).toBe(demoTiming);
  const hash = (tag: string) => {
    const block = demoTiming.split('<' + tag + '>');
    expect(block).toHaveLength(2);
    return createHash('sha256').update(block[1].split('</' + tag + '>')[0]).digest('base64');
  };
  expect(res.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
  expect(res.headers.get('Cache-Control')).toBe('no-store');
  expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
  expect(res.headers.get('Permissions-Policy')).toBe('camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=(), payment=(), usb=(), display-capture=(), fullscreen=()');
  expect(res.headers.get('Content-Security-Policy')).toBe(
    `sandbox allow-scripts; default-src 'none'; script-src 'sha256-${hash('script')}'; style-src 'sha256-${hash('style')}'; ` +
    "img-src 'none'; connect-src 'none'; font-src 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
  );
});
