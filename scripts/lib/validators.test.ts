import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('testGatewayConnection', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('passes only when an authenticated gateway route accepts the token', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ status: 'ok' }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, result: { session: 'main' } }));

    vi.stubGlobal('fetch', fetchMock);

    const { testGatewayConnection } = await import('./validators.js');
    const result = await testGatewayConnection('http://127.0.0.1:18789', 'real-token');

    expect(result.ok).toBe(true);
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'http://127.0.0.1:18789/tools/invoke',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Authorization: 'Bearer real-token',
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({ tool: 'sessions_list', args: { limit: 1 } }),
      }),
    );
  });

  it('fails when the auth token is wrong even if /health is healthy', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ status: 'ok' }))
      .mockResolvedValueOnce(new Response('unauthorized', { status: 401 }));

    vi.stubGlobal('fetch', fetchMock);

    const { testGatewayConnection } = await import('./validators.js');
    const result = await testGatewayConnection('http://127.0.0.1:18789', 'wrong-token');

    expect(result.ok).toBe(false);
    expect(result.message.toLowerCase()).toContain('token');
    expect(result.message.toLowerCase()).toContain('reject');
  });

  it('does not treat /health alone as sufficient auth validation when token correctness is being claimed', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ status: 'ok' }))
      .mockResolvedValueOnce(new Response('not found', { status: 404 }));

    vi.stubGlobal('fetch', fetchMock);

    const { testGatewayConnection } = await import('./validators.js');
    const result = await testGatewayConnection('http://127.0.0.1:18789', 'maybe-token');

    expect(result.ok).toBe(false);
    expect(result.message.toLowerCase()).toContain('auth');
    expect(result.message.toLowerCase()).toContain('confirm');
  });

  it('strips trailing slashes from gateway URL before fetching /health and /tools/invoke', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ status: 'ok' }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, result: { session: 'main' } }));

    vi.stubGlobal('fetch', fetchMock);

    const { testGatewayConnection, normalizeGatewayUrl } = await import('./validators.js');
    expect(normalizeGatewayUrl('https://gw.example.com///')).toBe('https://gw.example.com');
    const result = await testGatewayConnection('http://127.0.0.1:18789///', 'real-token');

    expect(result.ok).toBe(true);
    expect(fetchMock).toHaveBeenNthCalledWith(1, 'http://127.0.0.1:18789/health', expect.any(Object));
    expect(fetchMock).toHaveBeenNthCalledWith(2, 'http://127.0.0.1:18789/tools/invoke', expect.any(Object));
  });
});

describe('chooseFreePort', () => {
  const taken = new Set([3080]);
  const isAvailable = async (port: number) => !taken.has(port);

  it('keeps the port when nothing listens on it, without asking', async () => {
    const ask = vi.fn();
    const { chooseFreePort } = await import('./validators.js');

    await expect(chooseFreePort({ port: '3090', ask, isAvailable })).resolves.toBe('3090');
    expect(ask).not.toHaveBeenCalled();
  });

  it('asks again until the port is free when the one chosen is taken', async () => {
    const ask = vi.fn().mockResolvedValueOnce('3080').mockResolvedValueOnce('3091');
    const { chooseFreePort } = await import('./validators.js');

    await expect(chooseFreePort({ port: '3080', ask, isAvailable })).resolves.toBe('3091');
    expect(ask).toHaveBeenCalledTimes(2);
    expect(ask).toHaveBeenNthCalledWith(1, '3080');
    expect(ask).toHaveBeenNthCalledWith(2, '3080');
  });

  it('writes an answer with spaces around it as a plain port number', async () => {
    const ask = vi.fn().mockResolvedValueOnce(' 3090 ');
    const { chooseFreePort } = await import('./validators.js');

    await expect(chooseFreePort({ port: '3080', ask, isAvailable })).resolves.toBe('3090');
  });

  it('leaves the port already in .env alone, since a running Nerve holds it', async () => {
    const ask = vi.fn();
    const { chooseFreePort } = await import('./validators.js');

    await expect(chooseFreePort({ port: '3080', existingPort: '3080', ask, isAvailable })).resolves.toBe('3080');
    expect(ask).not.toHaveBeenCalled();
  });

  it('does not trust an invalid existingPort from .env and asks for a valid port instead', async () => {
    const ask = vi.fn().mockResolvedValueOnce('3092');
    const { chooseFreePort } = await import('./validators.js');

    await expect(
      chooseFreePort({ port: '3080; id', existingPort: '3080; id', ask, isAvailable }),
    ).resolves.toBe('3092');
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('sees a port something listens on as taken, by default', async () => {
    const net = await import('node:net');
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const busy = (server.address() as import('node:net').AddressInfo).port;
    const { isPortAvailable } = await import('./validators.js');
    try {
      await expect(isPortAvailable(busy)).resolves.toBe(false);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
