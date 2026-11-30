/** GET /api/sessions/media for the artifact ids current OpenClaw uses: transcript images and managed images. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

describe('GET /api/sessions/media by artifact id', () => {
  const sessionKey = 'agent:taylor:main';
  const timestamp = 1775131617235;
  const transcriptId = `artifact_transcript_image_${Buffer.from(JSON.stringify({ source: 'sqlite', rawSeq: 7 })).toString('base64url')}`;
  const managedId = 'artifact_managed_image_85bc29bc-8958-456f-9572-939ad350a9cc';
  let gatewayRpcCallMock: ReturnType<typeof vi.fn>;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.resetModules();
    gatewayRpcCallMock = vi.fn();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function buildApp() {
    vi.doMock('../lib/config.js', () => ({
      config: { home: '/nonexistent', sessionsDir: '/nonexistent', auth: false, port: 3000, host: '127.0.0.1', sslPort: 3443, gatewayUrl: 'ws://127.0.0.1:18789' },
      SESSION_COOKIE_NAME: 'nerve_session_3000',
    }));
    vi.doMock('../middleware/rate-limit.js', () => ({
      rateLimitGeneral: vi.fn((_c: unknown, next: () => Promise<void>) => next()),
    }));
    vi.doMock('../lib/subagent-spawn.js', () => ({ spawnSubagent: vi.fn() }));
    vi.doMock('../lib/gateway-rpc.js', () => ({ gatewayRpcCall: gatewayRpcCallMock }));
    const mod = await import('./sessions.js');
    const app = new Hono();
    app.route('/', mod.default);
    return app;
  }

  const mediaUrl = (artifactId: string) => `/api/sessions/media?${new URLSearchParams({
    sessionKey, timestamp: String(timestamp), imageIndex: '0', artifactId,
  }).toString()}`;

  it.each([
    ['a transcript image', transcriptId],
    ['a managed image', managedId],
  ])('downloads %s from the gateway when the bytes come inline', async (_name, artifactId) => {
    gatewayRpcCallMock.mockResolvedValueOnce({
      artifact: { id: artifactId, type: 'image', mimeType: 'image/png' },
      encoding: 'base64',
      data: Buffer.from('inline-bytes').toString('base64'),
    });
    const app = await buildApp();

    const res = await app.request(mediaUrl(artifactId));

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await res.arrayBuffer()).toString('utf-8')).toBe('inline-bytes');
    expect(gatewayRpcCallMock).toHaveBeenCalledWith('artifacts.download', { sessionKey, artifactId }, expect.any(Number));
  });

  describe('a managed image the gateway answers with a short-lived URL', () => {
    const answer = (url: string) => ({ artifact: { id: managedId, type: 'image', mimeType: 'image/png' }, url, expiresAt: Date.now() + 300_000 });
    const png = (body = 'ticketed-bytes', headers: Record<string, string> = {}) =>
      new Response(body, { status: 200, headers: { 'Content-Type': 'image/png', ...headers } });

    it('fetches the image from the gateway\'s own origin, without the gateway credential', async () => {
      gatewayRpcCallMock.mockResolvedValueOnce(answer('/api/artifacts/download/ticket-1'));
      fetchMock.mockResolvedValueOnce(png());
      const app = await buildApp();

      const res = await app.request(mediaUrl(managedId));

      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/png');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(Buffer.from(await res.arrayBuffer()).toString('utf-8')).toBe('ticketed-bytes');
      const [target, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
      expect(target.toString()).toBe('http://127.0.0.1:18789/api/artifacts/download/ticket-1');
      expect(init.redirect).toBe('manual');
      expect(init.headers).toBeUndefined();
    });

    it('takes the type from the gateway\'s response, falling back to the artifact\'s', async () => {
      gatewayRpcCallMock.mockResolvedValueOnce(answer('http://127.0.0.1:18789/t/2'));
      fetchMock.mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
      const app = await buildApp();

      const res = await app.request(mediaUrl(managedId));

      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/png');
    });

    it.each(['https://example.test/image.png', 'http://127.0.0.1:9999/other'])('does not fetch %s, which is not the gateway', async (url) => {
      gatewayRpcCallMock.mockResolvedValueOnce(answer(url));
      const app = await buildApp();

      const res = await app.request(mediaUrl(managedId));

      expect(res.status).toBe(404);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('answers 404 when the ticket URL says the image is gone', async () => {
      gatewayRpcCallMock.mockResolvedValueOnce(answer('/t/3'));
      fetchMock.mockResolvedValueOnce(new Response('gone', { status: 404 }));
      const app = await buildApp();

      expect((await app.request(mediaUrl(managedId))).status).toBe(404);
    });

    it('answers 502 when the gateway fails or cannot be reached', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const app = await buildApp();
      gatewayRpcCallMock.mockResolvedValue(answer('/t/4'));

      fetchMock.mockResolvedValueOnce(new Response('boom', { status: 500 }));
      expect((await app.request(mediaUrl(managedId))).status).toBe(502);

      fetchMock.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
      expect((await app.request(mediaUrl(managedId))).status).toBe(502);
    });

    it('refuses an image of another type, or one over 12 MiB', async () => {
      const app = await buildApp();
      gatewayRpcCallMock.mockResolvedValue(answer('/t/5'));

      fetchMock.mockResolvedValueOnce(new Response('<svg/>', { status: 200, headers: { 'Content-Type': 'image/svg+xml' } }));
      expect((await app.request(mediaUrl(managedId))).status).toBe(415);

      fetchMock.mockResolvedValueOnce(png('x', { 'Content-Length': String(13 * 1024 * 1024) }));
      expect((await app.request(mediaUrl(managedId))).status).toBe(404);

      const oversized = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(8 * 1024 * 1024));
          controller.enqueue(new Uint8Array(8 * 1024 * 1024));
          controller.close();
        },
      });
      fetchMock.mockResolvedValueOnce(new Response(oversized, { status: 200, headers: { 'Content-Type': 'image/png' } }));
      expect((await app.request(mediaUrl(managedId))).status).toBe(404);
    });
  });

  it.each([
    'artifact_managed_media_de2e25dd-9cef-4166-b055-db519158e09e',
    'artifact_managed_image_a.b',
    'artifact_managed_image_',
    'artifact_other_image_abc',
    '../../etc/passwd',
    `artifact_managed_image_${'a'.repeat(8192)}`,
  ])('rejects the artifact id %#', async (badId) => {
    const app = await buildApp();

    const res = await app.request(mediaUrl(badId));

    expect(res.status).toBe(400);
    expect(gatewayRpcCallMock).not.toHaveBeenCalled();
  });
});
