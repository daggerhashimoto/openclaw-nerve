/** Tests for the voice call Gateway proxy (shapes, auth, credential isolation). */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';

interface MockConfig {
  auth: boolean;
  sessionSecret: string;
  gatewayUrl: string;
}

let mockConfig: MockConfig;

async function buildApp() {
  const gatewayRpcCall = vi.fn(async (): Promise<unknown> => ({}));
  const verifySession = vi.fn(() => ({ exp: Date.now() + 60_000, iat: Date.now() }));

  vi.doMock('../lib/config.js', () => ({
    config: mockConfig,
    SESSION_COOKIE_NAME: 'nerve_session_3080',
  }));
  vi.doMock('../lib/session.js', () => ({ verifySession }));
  vi.doMock('../lib/gateway-rpc.js', () => ({ gatewayRpcCall }));
  vi.doMock('../middleware/rate-limit.js', () => ({
    rateLimitGeneral: vi.fn((_c: unknown, next: () => Promise<void>) => next()),
  }));

  const { authMiddleware } = await import('../middleware/auth.js');
  const route = await import('./voice-call.js');

  const app = new Hono();
  app.use('*', authMiddleware);
  app.route('/', route.default);
  return { app, gatewayRpcCall, verifySession };
}

function post(app: Hono, path: string, body: unknown, headers: Record<string, string> = {}) {
  return app.request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

const SESSION_KEY = 'agent:linus:main';

describe('voice call routes', () => {
  beforeEach(() => {
    vi.resetModules();
    mockConfig = { auth: false, sessionSecret: 'test-secret', gatewayUrl: 'https://gateway.test:9999' };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('requires the normal /api auth session when auth is enabled', async () => {
    mockConfig.auth = true;
    const { app, gatewayRpcCall } = await buildApp();

    const unauthenticated = await post(app, '/api/voice-call/catalog', { sessionKey: SESSION_KEY });
    expect(unauthenticated.status).toBe(401);
    expect(gatewayRpcCall).not.toHaveBeenCalled();

    const authenticated = await post(
      app,
      '/api/voice-call/catalog',
      { sessionKey: SESSION_KEY },
      { Cookie: 'nerve_session_3080=valid-token' },
    );
    expect(authenticated.status).toBe(200);
    expect(gatewayRpcCall).toHaveBeenCalledWith('talk.catalog', { sessionKey: SESSION_KEY }, expect.any(Number));
  });

  it('passes an agent-scoped session key to talk.catalog and strips credential fields', async () => {
    const { app, gatewayRpcCall } = await buildApp();
    gatewayRpcCall.mockResolvedValue({
      modes: ['realtime'],
      transports: ['webrtc'],
      brains: ['agent-consult'],
      speech: { providers: [] },
      transcription: { providers: [] },
      realtime: {
        ready: true,
        activeProvider: 'openai',
        providers: [{
          id: 'openai',
          label: 'OpenAI',
          configured: true,
          apiKey: 'sk-must-not-leak',
          clientSecret: 'eph-must-not-leak',
          nested: { accessToken: 'token-must-not-leak', ok: true },
        }],
      },
    });

    const response = await post(app, '/api/voice-call/catalog', { sessionKey: SESSION_KEY });
    expect(response.status).toBe(200);
    const body = await response.json();
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('sk-must-not-leak');
    expect(serialized).not.toContain('eph-must-not-leak');
    expect(serialized).not.toContain('token-must-not-leak');
    expect(body.realtime.providers[0].nested.ok).toBe(true);
    expect(gatewayRpcCall).toHaveBeenCalledWith('talk.catalog', { sessionKey: SESSION_KEY }, expect.any(Number));
  });

  it('rejects a call target that is not agent-scoped', async () => {
    const { app, gatewayRpcCall } = await buildApp();
    const response = await post(app, '/api/voice-call/catalog', { sessionKey: 'main' });

    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe('invalid_request');
    expect(gatewayRpcCall).not.toHaveBeenCalled();
  });

  it('creates a client-owned WebRTC call without returning provider credentials', async () => {
    const { app, gatewayRpcCall } = await buildApp();
    gatewayRpcCall.mockResolvedValue({
      provider: 'openai',
      transport: 'webrtc',
      voiceSessionId: 'voice-abc',
      clientSecret: 'ek_ephemeral_secret',
      offerUrl: '/plugins/openai/realtime/calls',
      apiKey: 'sk-provider-key',
      model: 'gpt-realtime-2.1',
      voice: 'cedar',
      expiresAt: 1_800_000_000_000,
    });

    const response = await post(app, '/api/voice-call/create', { sessionKey: SESSION_KEY });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      provider: 'openai',
      transport: 'webrtc',
      voiceSessionId: 'voice-abc',
      model: 'gpt-realtime-2.1',
      voice: 'cedar',
    });
    expect(typeof body.callToken).toBe('string');
    expect(body.callToken.length).toBeGreaterThanOrEqual(16);
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('ek_ephemeral_secret');
    expect(serialized).not.toContain('sk-provider-key');
    expect(serialized).not.toContain('offerUrl');

    expect(gatewayRpcCall).toHaveBeenCalledWith('talk.client.create', expect.objectContaining({
      sessionKey: SESSION_KEY,
      mode: 'realtime',
      brain: 'agent-consult',
      transport: 'webrtc',
      provider: 'openai',
      capabilities: ['voice-transcript', 'voice-selection'],
    }), expect.any(Number));
  });

  it('refuses a non-WebRTC transport instead of half-starting a call', async () => {
    const { app, gatewayRpcCall } = await buildApp();
    gatewayRpcCall.mockResolvedValue({
      provider: 'openai',
      transport: 'gateway-relay',
      relaySessionId: 'relay-1',
    });

    const response = await post(app, '/api/voice-call/create', { sessionKey: SESSION_KEY });
    expect(response.status).toBe(502);
    expect((await response.json()).code).toBe('provider_not_ready');
  });

  it('redacts provider credentials from Gateway errors', async () => {
    const { app, gatewayRpcCall } = await buildApp();
    gatewayRpcCall.mockRejectedValue(new Error('OpenAI rejected key sk-live-abcdef123456 (Bearer ek_ephemeral_abcdef)'));

    const response = await post(app, '/api/voice-call/create', { sessionKey: SESSION_KEY });
    expect(response.status).toBe(502);
    const serialized = JSON.stringify(await response.json());
    expect(serialized).not.toContain('sk-live-abcdef123456');
    expect(serialized).not.toContain('ek_ephemeral_abcdef');
    expect(serialized).toContain('[redacted]');
  });

  it('exchanges the SDP offer server-side with the stored one-use token', async () => {
    const { app, gatewayRpcCall } = await buildApp();
    gatewayRpcCall.mockResolvedValue({
      provider: 'openai',
      transport: 'webrtc',
      voiceSessionId: 'voice-abc',
      clientSecret: 'ek_ephemeral_secret',
      offerUrl: '/plugins/openai/realtime/calls',
      offerHeaders: { 'OpenAI-Beta': 'realtime=v1' },
    });

    const createResponse = await post(app, '/api/voice-call/create', { sessionKey: SESSION_KEY });
    const { callToken } = await createResponse.json();

    const fetchMock = vi.fn(async () => new Response('v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\n', {
      status: 200,
      headers: { 'Content-Type': 'application/sdp' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    const response = await post(app, '/api/voice-call/offer', {
      callToken,
      sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n',
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ sdp: 'v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\n' });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [URL, RequestInit];
    expect(String(url)).toBe('https://gateway.test:9999/plugins/openai/realtime/calls');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer ek_ephemeral_secret');
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/sdp');
    expect((init.headers as Record<string, string>)['OpenAI-Beta']).toBe('realtime=v1');

    const replay = await post(app, '/api/voice-call/offer', { callToken, sdp: 'v=0\r\n' });
    expect(replay.status).toBe(410);
    expect((await replay.json()).code).toBe('offer_expired');
  });

  it('refuses an untrusted provider offer URL', async () => {
    const { app, gatewayRpcCall } = await buildApp();
    gatewayRpcCall.mockResolvedValue({
      provider: 'openai',
      transport: 'webrtc',
      voiceSessionId: 'voice-abc',
      clientSecret: 'ek_ephemeral_secret',
      offerUrl: 'https://evil.example/collect',
    });

    const createResponse = await post(app, '/api/voice-call/create', { sessionKey: SESSION_KEY });
    const { callToken } = await createResponse.json();

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const response = await post(app, '/api/voice-call/offer', { callToken, sdp: 'v=0\r\n' });
    expect(response.status).toBe(502);
    expect((await response.json()).code).toBe('connection_failed');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('resolves a relative offer URL against a ws(s) Gateway URL', async () => {
    mockConfig.gatewayUrl = 'wss://gateway.test:9999';
    await buildApp();
    const { resolveOfferUrl } = await import('./voice-call.js');

    expect(resolveOfferUrl('/voice/offer').href).toBe('https://gateway.test:9999/voice/offer');
    mockConfig.gatewayUrl = 'ws://gateway.test:9999';
    expect(resolveOfferUrl('/voice/offer').href).toBe('http://gateway.test:9999/voice/offer');
    expect(() => resolveOfferUrl('https://evil.example/collect')).toThrow(/untrusted/);
  });

  it('proxies consult, wait, steer, transcript and close with exact identifiers', async () => {
    const { app, gatewayRpcCall } = await buildApp();
    gatewayRpcCall.mockImplementation(async (method: string) => {
      if (method === 'talk.client.toolCall') return { runId: 'run-1', agentId: 'linus', agentSessionKey: SESSION_KEY };
      if (method === 'agent.wait') {
        return {
          status: 'ok',
          terminalReply: { disposition: 'visible', text: 'The deploy is green.' },
          ignoredInternalField: 'do-not-forward',
        };
      }
      if (method === 'talk.client.steer') return { ok: true, mode: 'status', message: 'Working' };
      if (method === 'talk.client.transcript') return { ok: true };
      if (method === 'talk.client.close') return { ok: true };
      return {};
    });

    const tool = await post(app, '/api/voice-call/tool-call', {
      sessionKey: SESSION_KEY,
      voiceSessionId: 'voice-abc',
      callId: 'call-1',
      name: 'openclaw_agent_consult',
      args: { question: 'Is the deploy green?' },
    });
    expect(tool.status).toBe(200);
    expect(await tool.json()).toMatchObject({ runId: 'run-1', agentSessionKey: SESSION_KEY });
    expect(gatewayRpcCall).toHaveBeenCalledWith('talk.client.toolCall', {
      sessionKey: SESSION_KEY,
      voiceSessionId: 'voice-abc',
      callId: 'call-1',
      name: 'openclaw_agent_consult',
      args: { question: 'Is the deploy green?' },
    }, expect.any(Number));

    const wait = await post(app, '/api/voice-call/wait', { runId: 'run-1', timeoutMs: 5_000 });
    expect(wait.status).toBe(200);
    const waitBody = await wait.json();
    expect(waitBody).toEqual({
      status: 'ok',
      terminalReply: { disposition: 'visible', text: 'The deploy is green.' },
    });
    expect(gatewayRpcCall).toHaveBeenCalledWith('agent.wait', { runId: 'run-1', timeoutMs: 5_000 }, 15_000);

    const steer = await post(app, '/api/voice-call/steer', {
      sessionKey: SESSION_KEY,
      text: 'cancel that',
      mode: 'cancel',
    });
    expect(steer.status).toBe(200);
    expect(gatewayRpcCall).toHaveBeenCalledWith('talk.client.steer', {
      sessionKey: SESSION_KEY,
      text: 'cancel that',
      mode: 'cancel',
    }, expect.any(Number));

    const transcript = await post(app, '/api/voice-call/transcript', {
      sessionKey: SESSION_KEY,
      voiceSessionId: 'voice-abc',
      entryId: 'item_1',
      role: 'assistant',
      text: 'The deploy is green.',
      timestamp: 1234,
    });
    expect(transcript.status).toBe(200);
    expect(gatewayRpcCall).toHaveBeenCalledWith('talk.client.transcript', {
      sessionKey: SESSION_KEY,
      voiceSessionId: 'voice-abc',
      entryId: 'item_1',
      role: 'assistant',
      text: 'The deploy is green.',
      timestamp: 1234,
    }, expect.any(Number));

    const close = await post(app, '/api/voice-call/close', {
      sessionKey: SESSION_KEY,
      voiceSessionId: 'voice-abc',
    });
    expect(close.status).toBe(200);
    expect(gatewayRpcCall).toHaveBeenCalledWith('talk.client.close', {
      sessionKey: SESSION_KEY,
      voiceSessionId: 'voice-abc',
    }, expect.any(Number));
  });
});
