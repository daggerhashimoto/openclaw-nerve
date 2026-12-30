/**
 * GET /api/chat-attachment?ref=media://inbound/<id>&name=<file name>[&view=image]
 *
 * Downloads a file that came with a chat prompt. The Gateway records such a file as a
 * `media://inbound/<id>` reference and documents no client call that returns its bytes,
 * so when Nerve runs on the Gateway's machine it reads the file from the Gateway's media
 * store (see lib/inbound-media.ts). On any other machine this answers 404 and the chat
 * lists the file without a download link (GET /api/chat-attachment/status says which).
 *
 * The file is sent as a download: `Content-Disposition: attachment`, a plain byte stream,
 * `nosniff`. With `view=image` it is sent to be drawn in the chat, only when its own bytes
 * say it is a raster image. An uploaded HTML or SVG file is never rendered from Nerve's origin.
 */

import fs from 'node:fs';
import { Readable } from 'node:stream';
import { Hono, type Context } from 'hono';
import { getConnInfo } from '@hono/node-server/conninfo';
import { isRequestTrusted } from '../lib/trust-utils.js';
import { inboundDownloadsAvailable, resolveInboundMediaFile } from '../lib/inbound-media.js';
import { rasterImageType, readFileHead } from '../lib/raster-image.js';
import { rateLimitGeneral } from '../middleware/rate-limit.js';

const app = new Hono();

/** The id the Gateway adds to a stored name: `notes---<uuid>.txt`. */
const STORED_NAME_SUFFIX = /---[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\.[^./]*$|$)/i;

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

/** A file name safe to put in a header: no path, quotes or control characters. */
export function safeDownloadName(requested: string | undefined, id: string): string {
  const clean = (value: string) => value
    // eslint-disable-next-line no-control-regex -- control characters are exactly what is removed
    .replace(/[\u0000-\u001f\u007f"\\/]/g, '')
    .trim()
    .slice(0, 200);
  return clean(requested ?? '') || clean(id.replace(STORED_NAME_SUFFIX, '')) || 'attachment';
}

/** A `Content-Disposition` with the file's name: an ASCII fallback and the real name as RFC 5987. */
function contentDisposition(kind: 'attachment' | 'inline', name: string): string {
  const fallback = name.replace(/[^\x20-\x7e]/g, '_').replace(/%/g, '_');
  return `${kind}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}

/** Whether downloads work here, so the chat shows a link only where it leads somewhere. */
app.get('/api/chat-attachment/status', rateLimitGeneral, (c) => c.json({ available: inboundDownloadsAvailable() }));

app.get('/api/chat-attachment', rateLimitGeneral, async (c) => {
  if (!isRequestTrusted(requestClient(c))) {
    return c.json({ ok: false, error: 'Attachments are only served to trusted clients' }, 403);
  }
  const view = c.req.query('view');
  if (view !== undefined && view !== 'image') return c.json({ ok: false, error: 'Unknown view' }, 400);
  if (!inboundDownloadsAvailable()) {
    return c.json({ ok: false, error: 'Downloads are not available: the Gateway does not keep its files on this server' }, 404);
  }

  const file = await resolveInboundMediaFile(c.req.query('ref') ?? '');
  if (!file.ok) {
    return file.reason === 'invalid'
      ? c.json({ ok: false, error: 'Not an inbound media reference' }, 400)
      : c.json({ ok: false, error: 'Attachment not found' }, 404);
  }

  const name = safeDownloadName(c.req.query('name'), file.id);
  let imageType: string | null = null;
  if (view === 'image') {
    try {
      imageType = rasterImageType(await readFileHead(file.filePath));
    } catch {
      return c.json({ ok: false, error: 'Attachment not found' }, 404);
    }
    if (!imageType) return c.json({ ok: false, error: 'Not a supported image type' }, 415);
  }

  const body = Readable.toWeb(fs.createReadStream(file.filePath)) as unknown as ReadableStream;
  if (imageType) {
    return new Response(body, {
      status: 200,
      headers: {
        'Content-Type': imageType,
        'Content-Length': String(file.size),
        'Content-Disposition': contentDisposition('inline', name),
        'X-Content-Type-Options': 'nosniff',
        // As for /api/sessions/media: a logged-out browser must not show it from its cache.
        'Cache-Control': 'private, no-cache',
      },
    });
  }
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(file.size),
      'Content-Disposition': contentDisposition('attachment', name),
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cache-Control': 'private, no-store',
    },
  });
});

export default app;
