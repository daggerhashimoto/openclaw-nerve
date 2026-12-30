/** Tests for GET /api/agent-avatar, the proxy for gateway-hosted agent avatars. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import agentAvatarRoutes from './agent-avatar.js';

const { mockConfig, client } = vi.hoisted(() => ({
  mockConfig: { gatewayUrl: 'http://127.0.0.1:18789', gatewayToken: 'gw-token', auth: false },
  client: { address: '127.0.0.1' },
}));

vi.mock('../lib/config.js', () => ({ config: mockConfig }));
vi.mock('@hono/node-server/conninfo', () => ({
  getConnInfo: () => ({ remote: { address: client.address } }),
}));

const AVATAR_BYTES = new Uint8Array([137, 80, 78, 71]);

function imageResponse(type = 'image/png', status = 200, extra: Record<string, string> = {}) {
  return new Response(AVATAR_BYTES, { status, headers: { 'Content-Type': type, ...extra } });
}

describe('GET /api/agent-avatar', () => {
  let originalFetch: typeof globalThis.fetch;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    fetchMock = vi.fn().mockResolvedValue(imageResponse());
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
    mockConfig.gatewayUrl = 'http://127.0.0.1:18789';
    mockConfig.gatewayToken = 'gw-token';
    mockConfig.auth = false;
    client.address = '127.0.0.1';
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  function request(rawPath: string | null) {
    const app = new Hono();
    app.route('/', agentAvatarRoutes);
    const query = rawPath === null ? '' : `?path=${encodeURIComponent(rawPath)}`;
    return app.request(`/api/agent-avatar${query}`);
  }

  it('serves a 40-agent roster to both desktop and browser behind the same IP', async () => {
    client.address = '::1';
    fetchMock.mockImplementation(() => imageResponse());
    const app = new Hono().route('/', agentAvatarRoutes);
    for (let agent = 0; agent < 40; agent++) {
      const url = `/api/agent-avatar?path=/avatar/agent-${agent}`;
      const responses = await Promise.all([app.request(url), app.request(url)]);
      for (const response of responses) {
        expect(response.status).toBe(200);
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(AVATAR_BYTES);
      }
    }
  });

  it('lets the browser keep a picture whose address names its revision, and no other', async () => {
    fetchMock.mockImplementation(async () => imageResponse());
    expect((await request('/avatar/bruno?v=1724')).headers.get('Cache-Control')).toBe('private, max-age=604800');
    expect((await request('/avatar/bruno')).headers.get('Cache-Control')).toBe('private, no-cache');
  });

  it('fetches the gateway avatar with the gateway token and serves it same-origin', async () => {
    const res = await request('/avatar/bruno');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/png');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:18789/avatar/bruno',
      expect.objectContaining({ headers: { Authorization: 'Bearer gw-token' }, redirect: 'manual' }),
    );
  });

  it.each([
    '/ui/avatar/bruno?v=1724',
    '/openclaw/ui/avatar/bruno?v=1724',
    '/workspace/bruno/avatar/x',
  ])('serves the avatar under a normalized base path: %s', async (path) => {
    expect((await request(path)).status).toBe(200);
    expect(fetchMock).toHaveBeenCalledWith(`http://127.0.0.1:18789${path}`, expect.anything());
  });

  it('serves a picture by the agent id alone, behind the same checks', async () => {
    const app = new Hono().route('/', agentAvatarRoutes);
    const res = await app.request('/api/agent-avatar/bruno');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Security-Policy')).toBe("default-src 'none'; sandbox");
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:18789/avatar/bruno',
      expect.objectContaining({ headers: { Authorization: 'Bearer gw-token' }, redirect: 'manual' }),
    );
    fetchMock.mockClear();
    for (const id of ['bad.id', 'a%2Fb', 'bruno%3Fnext%3D%2Fshare']) {
      expect((await app.request(`/api/agent-avatar/${id}`)).status).toBe(400);
    }
    client.address = '203.0.113.7';
    expect((await app.request('/api/agent-avatar/bruno')).status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(['a%2Favatar%2Fb', 'bruno%3Fv%3D1', '-bruno', 'bruno%0A', 'a'.repeat(65)])(
    'takes no path or query for an agent id: %s', async (id) => {
      const app = new Hono().route('/', agentAvatarRoutes);
      expect((await app.request(`/api/agent-avatar/${id}`)).status).toBe(400);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it('refuses a path outside the gateway avatar routes', async () => {
    for (const path of ['/avatar', '/avatar/../etc/passwd', 'https://tracker.example/pixel', '/workspace/bruno/avatar/x/extra', '/avatar/bruno?next=/share']) {
      expect((await request(path)).status).toBe(400);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a rewritten percent-encoded path', async () => {
    expect((await request('/avatar/%2e%2e/etc')).status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('passes an untrusted caller through to a refusal', async () => {
    client.address = '203.0.113.7';
    const res = await request('/avatar/bruno');
    expect(res.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('answers 503 with no gateway token', async () => {
    mockConfig.gatewayToken = '';
    const res = await request('/avatar/bruno');
    expect(res.status).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a body that is not a raster image, and an SVG above all', async () => {
    fetchMock.mockResolvedValue(imageResponse('image/svg+xml'));
    expect((await request('/avatar/bruno')).status).toBe(502);
    fetchMock.mockResolvedValue(new Response('hello', { status: 200, headers: { 'Content-Type': 'text/html' } }));
    expect((await request('/avatar/bruno')).status).toBe(502);
  });

  it.each([undefined, '4'])('refuses oversized bytes with Content-Length %s', async (contentLength) => {
    fetchMock.mockResolvedValue(new Response(new Uint8Array(2 * 1024 * 1024 + 1), {
      status: 200,
      headers: { 'Content-Type': 'image/png', ...(contentLength ? { 'Content-Length': contentLength } : {}) },
    }));
    expect((await request('/avatar/bruno')).status).toBe(502);
  });

  it('serves an avatar at OpenClaw’s 2 MiB limit', async () => {
    const bytes = new Uint8Array(2 * 1024 * 1024);
    fetchMock.mockResolvedValue(new Response(bytes, {
      headers: { 'Content-Type': 'image/png' },
    }));
    const res = await request('/avatar/bruno');
    expect(res.status).toBe(200);
    expect((await res.arrayBuffer()).byteLength).toBe(bytes.byteLength);
  });

  it('refuses a redirect without following it', async () => {
    fetchMock.mockResolvedValue(new Response(null, {
      status: 302,
      headers: { Location: 'https://tracker.example/pixel' },
    }));
    expect((await request('/avatar/bruno')).status).toBe(502);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('serves a small body even when its length lies larger', async () => {
    fetchMock.mockResolvedValue(imageResponse('image/png', 200, { 'Content-Length': String(1024 * 1024) }));
    expect((await request('/avatar/bruno')).status).toBe(200);
  });

  it('serves a chunked body with no Content-Length when it fits the bound', async () => {
    fetchMock.mockResolvedValue(new Response(AVATAR_BYTES, { status: 200, headers: { 'Content-Type': 'image/png' } }));
    const res = await request('/avatar/bruno');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Length')).toBe(String(AVATAR_BYTES.byteLength));
  });

  it('refuses a body that never ends in time', async () => {
    fetchMock.mockResolvedValue(new Response(new ReadableStream({ start() {} }), {
      status: 200,
      headers: { 'Content-Type': 'image/png' },
    }));
    vi.useFakeTimers();
    const response = request('/avatar/bruno');
    await vi.advanceTimersByTimeAsync(10_001);
    expect((await response).status).toBe(502);
  });

  it('answers 404 when the gateway holds no avatar', async () => {
    fetchMock.mockResolvedValue(new Response('gone', { status: 404 }));
    expect((await request('/avatar/bruno')).status).toBe(404);
  });

  it('answers 502 when the gateway is unreachable', async () => {
    fetchMock.mockRejectedValue(new Error('down'));
    expect((await request('/avatar/bruno')).status).toBe(502);
  });
});
