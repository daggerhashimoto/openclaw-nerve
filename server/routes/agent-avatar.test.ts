/** Tests for the GET /api/agent-avatar/:agentId gateway proxy. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';

describe('GET /api/agent-avatar/:agentId', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    vi.resetModules();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  async function importApp() {
    const mod = await import('./agent-avatar.js');
    const app = new Hono();
    app.route('/', mod.default);
    return app;
  }

  it('streams the gateway picture through with a short cache', async () => {
    const body = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array([1, 2, 3])); controller.close(); } });
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(body, { status: 200, headers: { 'content-type': 'image/png' } }));
    const app = await importApp();
    const res = await app.request('/api/agent-avatar/designer');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('cache-control')).toContain('max-age=300');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect(globalThis.fetch).toHaveBeenCalledWith(expect.stringContaining('/avatar/designer'), expect.anything());
  });

  it('passes a missing picture through as 404', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));
    const app = await importApp();
    const res = await app.request('/api/agent-avatar/ghost');
    expect(res.status).toBe(404);
  });

  it('rejects a malformed agent id', async () => {
    const app = await importApp();
    const res = await app.request('/api/agent-avatar/..%2Fetc');
    expect(res.status).toBe(400);
  });

  it('answers 502 when the gateway is unreachable', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    const app = await importApp();
    const res = await app.request('/api/agent-avatar/designer');
    expect(res.status).toBe(502);
  });

  it('uses the HTTP origin when the gateway is configured as a WebSocket URL', async () => {
    const previous = process.env.GATEWAY_URL;
    process.env.GATEWAY_URL = 'ws://127.0.0.1:9999/ws';
    try {
      globalThis.fetch = vi.fn().mockResolvedValue(new Response(new Uint8Array([1]), { status: 200, headers: { 'content-type': 'image/png' } }));
      const app = await importApp();
      const res = await app.request('/api/agent-avatar/designer');
      expect(res.status).toBe(200);
      expect(globalThis.fetch).toHaveBeenCalledWith('http://127.0.0.1:9999/avatar/designer', expect.anything());
    } finally {
      if (previous === undefined) delete process.env.GATEWAY_URL;
      else process.env.GATEWAY_URL = previous;
    }
  });
});
