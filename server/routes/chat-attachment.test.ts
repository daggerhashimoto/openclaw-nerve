/* @vitest-environment node */
/** Tests for GET /api/chat-attachment, the download of a file that came with a chat prompt. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mockConfig = { gatewayUrl: 'ws://127.0.0.1:18789', home: '', auth: false };
const client = { address: '127.0.0.1' };

vi.mock('../lib/config.js', () => ({ config: mockConfig }));
vi.mock('../middleware/rate-limit.js', () => ({
  rateLimitGeneral: async (_c: unknown, next: () => Promise<void>) => next(),
}));
vi.mock('@hono/node-server/conninfo', () => ({
  getConnInfo: () => ({ remote: { address: client.address } }),
}));

let root: string;
let inbound: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'nerve-attachment-'));
  inbound = path.join(root, '.openclaw', 'media', 'inbound');
  fs.mkdirSync(inbound, { recursive: true });
  delete process.env.NERVE_INBOUND_MEDIA_DIR;
  delete process.env.OPENCLAW_STATE_DIR;
  delete process.env.OPENCLAW_CONFIG_PATH;
  delete process.env.OPENCLAW_PROFILE;
  delete process.env.OPENCLAW_HOME;
  mockConfig.gatewayUrl = 'ws://127.0.0.1:18789';
  mockConfig.home = root;
  mockConfig.auth = false;
  client.address = '127.0.0.1';
  vi.resetModules();
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

async function request(query: string) {
  const mod = await import('./chat-attachment.js');
  const app = new Hono();
  app.route('/', mod.default);
  return app.request(`/api/chat-attachment${query}`);
}

const ref = (id: string) => `?ref=${encodeURIComponent(`media://inbound/${id}`)}`;

describe('GET /api/chat-attachment', () => {
  it('sends the file as a download: attachment, plain byte stream, nosniff, no caching', async () => {
    fs.writeFileSync(path.join(inbound, 'notes---aa.txt'), 'nerve upload probe');

    const res = await request(`${ref('notes---aa.txt')}&name=${encodeURIComponent('notes.txt')}`);

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('nerve upload probe');
    expect(res.headers.get('Content-Type')).toBe('application/octet-stream');
    expect(res.headers.get('Content-Disposition')).toBe(`attachment; filename="notes.txt"; filename*=UTF-8''notes.txt`);
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Content-Length')).toBe('18');
    expect(res.headers.get('Cache-Control')).toContain('no-store');
    expect(res.headers.get('Content-Security-Policy')).toContain('sandbox');
  });

  it.each([
    ['page.html', '<script>alert(1)</script>'],
    ['logo.svg', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'],
  ])('never serves %s inline: it is an attachment of unknown type', async (name, body) => {
    fs.writeFileSync(path.join(inbound, `${name}`), body);

    const res = await request(`${ref(name)}&name=${encodeURIComponent(name)}`);

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/octet-stream');
    expect(res.headers.get('Content-Disposition')).toMatch(/^attachment;/);
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });

  it('names the download from the stored name, without the id the Gateway adds, when no name is given', async () => {
    fs.writeFileSync(path.join(inbound, 'probe---80cff79b-5311-4fb2-9b58-87afdbc29960.csv'), 'a,b');

    const res = await request(ref('probe---80cff79b-5311-4fb2-9b58-87afdbc29960.csv'));

    expect(res.headers.get('Content-Disposition')).toContain('filename="probe.csv"');
  });

  it('keeps a requested name from breaking out of the header or the directory', async () => {
    fs.writeFileSync(path.join(inbound, 'x---aa.txt'), 'x');

    const res = await request(`${ref('x---aa.txt')}&name=${encodeURIComponent('../../a"b\r\nSet-Cookie: x=1.txt')}`);

    const disposition = res.headers.get('Content-Disposition') ?? '';
    expect(disposition).not.toMatch(/[\r\n]/);
    expect(disposition).toBe('attachment; filename="....abSet-Cookie: x=1.txt"; filename*=UTF-8\'\'....abSet-Cookie%3A%20x%3D1.txt');
    expect(res.headers.get('Set-Cookie')).toBeNull();
  });

  it('encodes a name with other characters for the browser', async () => {
    fs.writeFileSync(path.join(inbound, 'r---aa.pdf'), 'x');

    const res = await request(`${ref('r---aa.pdf')}&name=${encodeURIComponent('Bericht Übersicht (1).pdf')}`);

    expect(res.headers.get('Content-Disposition')).toBe(
      `attachment; filename="Bericht _bersicht (1).pdf"; filename*=UTF-8''Bericht%20%C3%9Cbersicht%20%281%29.pdf`,
    );
  });

  it('answers 400 for a reference that is not an inbound file, whatever it points at', async () => {
    fs.writeFileSync(path.join(root, 'secret.txt'), 'secret');

    for (const query of ['', '?ref=', `?ref=${encodeURIComponent('media://inbound/../../secret.txt')}`, `?ref=${encodeURIComponent(path.join(root, 'secret.txt'))}`, `?ref=${encodeURIComponent('file:///etc/passwd')}`]) {
      const res = await request(query);
      expect(res.status, query).toBe(400);
    }
  });

  it('answers 404 for a file that is not there, or a link that leaves the directory', async () => {
    fs.writeFileSync(path.join(root, 'secret.txt'), 'secret');
    fs.symlinkSync(path.join(root, 'secret.txt'), path.join(inbound, 'link.txt'));

    expect((await request(ref('absent.txt'))).status).toBe(404);
    const linked = await request(ref('link.txt'));
    expect(linked.status).toBe(404);
    expect(await linked.text()).not.toContain('secret');
  });

  it('answers 404 when the Gateway is on another host, so the chat offers no download', async () => {
    fs.writeFileSync(path.join(inbound, 'notes---aa.txt'), 'x');
    mockConfig.gatewayUrl = 'wss://gateway.example.com';

    const res = await request(ref('notes---aa.txt'));

    expect(res.status).toBe(404);
    expect(await res.text()).toContain('does not keep its files on this server');
  });

  it('serves only trusted clients: a remote one with auth off is refused', async () => {
    fs.writeFileSync(path.join(inbound, 'notes---aa.txt'), 'x');
    client.address = '203.0.113.9';

    expect((await request(ref('notes---aa.txt'))).status).toBe(403);

    mockConfig.auth = true;
    expect((await request(ref('notes---aa.txt'))).status).toBe(200);
  });
});

describe('GET /api/chat-attachment?view=image', () => {
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('the rest of it')]);

  it('sends a raster image to be drawn, whole, under the type its bytes say', async () => {
    fs.writeFileSync(path.join(inbound, 'shot---aa.jpg'), PNG);

    const res = await request(`${ref('shot---aa.jpg')}&name=${encodeURIComponent('shot.jpg')}&view=image`);

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/png');
    expect(res.headers.get('Content-Length')).toBe(String(PNG.length));
    expect(res.headers.get('Content-Disposition')).toBe(`inline; filename="shot.jpg"; filename*=UTF-8''shot.jpg`);
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Cache-Control')).toBe('private, no-cache');
    expect(Buffer.from(await res.arrayBuffer()).equals(PNG)).toBe(true);
  });

  it.each([
    ['page.png', '<script>alert(1)</script>'],
    ['logo.svg', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'],
    ['empty.png', ''],
  ])('refuses %s, whose bytes are no raster image', async (name, body) => {
    fs.writeFileSync(path.join(inbound, name), body);

    const res = await request(`${ref(name)}&view=image`);

    expect(res.status).toBe(415);
    expect(await res.text()).not.toContain('<');
  });

  it('still sends the same image as a download without the view', async () => {
    fs.writeFileSync(path.join(inbound, 'shot---aa.png'), PNG);

    const res = await request(ref('shot---aa.png'));

    expect(res.headers.get('Content-Type')).toBe('application/octet-stream');
    expect(res.headers.get('Content-Disposition')).toMatch(/^attachment;/);
  });

  it('keeps every check of the download: reference, directory, links and client', async () => {
    fs.writeFileSync(path.join(root, 'secret.png'), PNG);
    fs.symlinkSync(path.join(root, 'secret.png'), path.join(inbound, 'link.png'));
    fs.writeFileSync(path.join(inbound, 'shot---aa.png'), PNG);

    expect((await request(`?ref=${encodeURIComponent(path.join(root, 'secret.png'))}&view=image`)).status).toBe(400);
    expect((await request(`?ref=${encodeURIComponent('media://inbound/../../secret.png')}&view=image`)).status).toBe(400);
    expect((await request(`${ref('link.png')}&view=image`)).status).toBe(404);
    expect((await request(`${ref('absent.png')}&view=image`)).status).toBe(404);
    expect((await request(`${ref('shot---aa.png')}&view=page`)).status).toBe(400);

    client.address = '203.0.113.9';
    expect((await request(`${ref('shot---aa.png')}&view=image`)).status).toBe(403);
  });
});

describe('GET /api/chat-attachment/status', () => {
  it('says whether downloads work from this server', async () => {
    const mod = await import('./chat-attachment.js');
    const app = new Hono();
    app.route('/', mod.default);

    expect(await (await app.request('/api/chat-attachment/status')).json()).toEqual({ available: true });

    mockConfig.gatewayUrl = 'wss://gateway.example.com';
    vi.resetModules();
    const remote = new Hono();
    remote.route('/', (await import('./chat-attachment.js')).default);
    expect(await (await remote.request('/api/chat-attachment/status')).json()).toEqual({ available: false });
  });
});
