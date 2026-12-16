import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import { demoTiming } from '../lib/demo-timing.js';

const timingDigest = '6a207bc9d0efdff806ec8ddee4880fa593c4d5f4a2f126c0c59012e627d6ba0f';
const hash = (text: string) => createHash('sha256').update(text);

export function reviewedPage(html: string) {
  if (hash(html).digest('hex') !== timingDigest) return null;
  const script = html.match(/<script>([\s\S]*?)<\/script>/);
  const style = html.match(/<style>([\s\S]*?)<\/style>/);
  if (!script || !style) return null;
  const policy = [
    'sandbox allow-scripts',
    "default-src 'none'",
    `script-src 'sha256-${hash(script[1]).digest('base64')}'`,
    `style-src 'sha256-${hash(style[1]).digest('base64')}'`,
    "img-src 'none'",
    "connect-src 'none'",
    "font-src 'none'",
    "frame-src 'none'",
    "worker-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'self'",
  ].join('; ');
  return { html, policy };
}

const pages = new Map<string, NonNullable<ReturnType<typeof reviewedPage>>>();
const timing = reviewedPage(demoTiming);
if (timing) pages.set(timingDigest, timing);

const canvas = new Hono();
canvas.get('/api/canvas/:digest', c => {
  const page = pages.get(c.req.param('digest'));
  if (!page) return c.notFound();
  return new Response(page.html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': page.policy,
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=(), payment=(), usb=(), display-capture=(), fullscreen=()',
    },
  });
});

export default canvas;
