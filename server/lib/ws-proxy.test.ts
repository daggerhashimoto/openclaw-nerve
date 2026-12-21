/** Tests for ws-proxy — connection, relaying, auth, and lifecycle. */
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { MockGateway } from '../../src/test/mock-gateway.js';

// Mock config before importing ws-proxy
vi.mock('./config.js', () => {
  const WS_ALLOWED_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
  return {
    config: {
      auth: false,
      host: '127.0.0.1',
      port: 3080,
      sslPort: 3443,
      sessionSecret: 'test-secret',
      gatewayToken: 'test-token',
      gatewayUrl: 'http://127.0.0.1:18789',
    },
    WS_ALLOWED_HOSTS,
    SESSION_COOKIE_NAME: 'nerve_session_3080',
  };
});

vi.mock('./session.js', () => ({
  verifySession: vi.fn(),
  parseSessionCookie: vi.fn(),
}));

vi.mock('./device-identity.js', () => ({
  getDeviceIdentity: vi.fn(() => ({
    deviceId: 'mock-device-id-' + '0'.repeat(48),
    publicKeyRaw: Buffer.alloc(32),
    publicKeyB64url: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    privateKeyPem: '',
  })),
  createDeviceBlock: vi.fn(() => ({
    id: 'mock-device-id-' + '0'.repeat(48),
    publicKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    signature: 'mock-signature',
    signedAt: Date.now(),
    nonce: 'test-nonce',
  })),
}));

vi.mock('./openclaw-bin.js', () => ({
  resolveOpenclawBin: vi.fn(() => '/usr/bin/echo'),
}));

import { setupWebSocketProxy, closeAllWebSockets, isConfiguredGatewayTarget, gatewayRelayUrl, _internals } from './ws-proxy.js';
import { config, WS_ALLOWED_HOSTS } from './config.js';
import { verifySession, parseSessionCookie } from './session.js';
import { createDeviceBlock } from './device-identity.js';
import { createServer as createHttpServer } from 'node:http';

const mockedConfig = config as { auth: boolean; sessionSecret: string; gatewayUrl: string };
const mockedVerifySession = verifySession as ReturnType<typeof vi.fn>;
const mockedParseSessionCookie = parseSessionCookie as ReturnType<typeof vi.fn>;

function waitForMessage(ws: WebSocket, timeoutMs = 3000): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WS message timeout')), timeoutMs);
    ws.once('message', (data) => {
      clearTimeout(timer);
      resolve(data.toString());
    });
  });
}

function waitForClose(ws: WebSocket, timeoutMs = 3000): Promise<{ code: number; reason: string }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WS close timeout')), timeoutMs);
    ws.once('close', (code, reason) => {
      clearTimeout(timer);
      resolve({ code, reason: reason.toString() });
    });
  });
}

/** Wait for close or error — useful when server rejects the upgrade entirely */
function waitForCloseOrError(ws: WebSocket, timeoutMs = 3000): Promise<{ code: number; reason: string }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WS close/error timeout')), timeoutMs);
    const done = (code: number, reason: string) => {
      clearTimeout(timer);
      resolve({ code, reason });
    };
    ws.once('close', (code, reason) => done(code, reason.toString()));
    ws.once('error', (err) => {
      // ws library throws errors for HTTP rejection or socket destruction
      done(1006, err.message);
    });
  });
}

describe('ws-proxy', () => {
  let mockGw: MockGateway;
  let proxyServer: Server;
  let proxyPort: number;

  beforeAll(async () => {
    mockGw = new MockGateway();
    await mockGw.start();
  });

  afterAll(async () => {
    closeAllWebSockets();
    await mockGw.close();
  });

  beforeEach(async () => {
    mockedConfig.auth = false;
    mockedConfig.gatewayUrl = mockGw.httpUrl;
    mockedVerifySession.mockReset();
    mockedParseSessionCookie.mockReset();
    mockGw.clearReceived();

    // Create a new HTTP server and attach ws-proxy
    proxyServer = createServer();
    setupWebSocketProxy(proxyServer);

    await new Promise<void>((resolve) => {
      proxyServer.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = proxyServer.address();
    proxyPort = typeof addr === 'object' && addr ? addr.port : 0;
  });

  afterEach(async () => {
    closeAllWebSockets();
    await new Promise<void>((resolve) => {
      proxyServer.close(() => resolve());
    });
  });

  describe('connection establishment', () => {
    it('rejects connections without ?target param', async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${proxyPort}/ws`);
      const { code, reason } = await waitForClose(ws);
      expect(code).toBe(1008);
      expect(reason).toContain('Missing');
    });

    it('rejects connections with invalid target URL', async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${proxyPort}/ws?target=not-a-url`);
      const { code } = await waitForClose(ws);
      expect(code).toBe(1008);
    });

    it('rejects connections with disallowed host', async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${proxyPort}/ws?target=ws://evil.com:9999`);
      const { code, reason } = await waitForClose(ws);
      expect(code).toBe(1008);
      expect(reason).toContain('not allowed');
    });

    describe('a remote GATEWAY_URL outside WS_ALLOWED_HOSTS', () => {
      /** The close the proxy sends within a short window, or null when it keeps the socket open. */
      async function closeWithin(target: string, ms = 750): Promise<{ code: number; reason: string } | null> {
        const ws = new WebSocket(`ws://127.0.0.1:${proxyPort}/ws?target=${encodeURIComponent(target)}`);
        const closed = await Promise.race([
          waitForCloseOrError(ws),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), ms)),
        ]);
        ws.terminate();
        return closed;
      }

      /**
       * Runs `fn` with no loopback host in WS_ALLOWED_HOSTS, so only the
       * GATEWAY_URL rule can let the mock gateway (on 127.0.0.1) through.
       */
      async function withLoopbackNotAllowed(fn: () => Promise<void>): Promise<void> {
        const removed = ['localhost', '127.0.0.1', '::1'].filter((host) => WS_ALLOWED_HOSTS.delete(host));
        try {
          await fn();
        } finally {
          for (const host of removed) WS_ALLOWED_HOSTS.add(host);
        }
      }

      it('connects upstream to the configured gateway even though its host is not in WS_ALLOWED_HOSTS', async () => {
        await withLoopbackNotAllowed(async () => {
          mockedConfig.gatewayUrl = mockGw.httpUrl;
          const ws = new WebSocket(
            `ws://127.0.0.1:${proxyPort}/ws?target=${encodeURIComponent(mockGw.url + '/ws')}`,
          );
          // The challenge comes from the mock gateway, so the proxy reached it upstream.
          const parsed = JSON.parse(await waitForMessage(ws));
          expect(parsed.type).toBe('event');
          expect(parsed.event).toBe('connect.challenge');
          ws.close();
        });
      });

      it('rejects that same host once GATEWAY_URL names another port', async () => {
        await withLoopbackNotAllowed(async () => {
          mockedConfig.gatewayUrl = 'http://127.0.0.1:1';
          const closed = await closeWithin(mockGw.url + '/ws');
          expect(closed).toEqual({ code: 1008, reason: 'Target not allowed' });
        });
      });

      it('still rejects another host', async () => {
        mockedConfig.gatewayUrl = 'https://gw.nerve.invalid';
        const closed = await closeWithin('wss://evil.nerve.invalid/ws');
        expect(closed).toEqual({ code: 1008, reason: 'Target not allowed' });
      });

      it('still rejects the gateway host on another port', async () => {
        mockedConfig.gatewayUrl = 'https://gw.nerve.invalid';
        const closed = await closeWithin('wss://gw.nerve.invalid:8443/ws');
        expect(closed).toEqual({ code: 1008, reason: 'Target not allowed' });
      });

      it('still rejects a scheme that is not ws or wss', async () => {
        mockedConfig.gatewayUrl = 'https://gw.nerve.invalid';
        const closed = await closeWithin('https://gw.nerve.invalid/ws');
        expect(closed).toEqual({ code: 1008, reason: 'Target not allowed' });
      });
    });

    it('allows root path for gateway target', async () => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${proxyPort}/ws?target=${encodeURIComponent(mockGw.url)}`,
      );
      const msg = await waitForMessage(ws);
      const parsed = JSON.parse(msg);
      expect(parsed.type).toBe('event');
      expect(parsed.event).toBe('connect.challenge');
      ws.close();
    });

    it('accepts connections to allowed gateway target', async () => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${proxyPort}/ws?target=${encodeURIComponent(mockGw.url + '/ws')}`,
      );
      // Should receive connect.challenge from mock gateway (relayed through proxy)
      const msg = await waitForMessage(ws);
      const parsed = JSON.parse(msg);
      expect(parsed.type).toBe('event');
      expect(parsed.event).toBe('connect.challenge');
      expect(parsed.payload.nonce).toBeTruthy();
      ws.close();
    });

    it('destroys non-/ws upgrade requests', async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${proxyPort}/other`);
      const { code } = await waitForCloseOrError(ws);
      // Socket gets destroyed = abnormal close
      expect(code).toBe(1006);
    });

    it('rejects websocket upgrades from disallowed browser origins', async () => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${proxyPort}/ws?target=${encodeURIComponent(mockGw.url + '/ws')}`,
        { origin: 'https://evil.example' },
      );
      const { code, reason } = await waitForCloseOrError(ws);
      expect(code).toBe(1006);
      expect(reason).toContain('Unexpected server response: 403');
    });

    it('answers 400 and keeps the server up when the upgrade auth check throws', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      mockedConfig.auth = true;
      mockedParseSessionCookie.mockImplementationOnce(() => {
        throw new URIError('URI malformed');
      });
      try {
        const ws = new WebSocket(
          `ws://127.0.0.1:${proxyPort}/ws?target=${encodeURIComponent(mockGw.url + '/ws')}`,
          { headers: { Cookie: 'nerve_session_3080=%E0%A4%A' } },
        );
        const { code, reason } = await waitForCloseOrError(ws);
        expect(code).toBe(1006);
        expect(reason).toContain('Unexpected server response: 400');
        expect(warnSpy).toHaveBeenCalledWith('[ws-proxy] Upgrade error:', 'URI malformed');

        mockedConfig.auth = false;
        const healthy = new WebSocket(
          `ws://127.0.0.1:${proxyPort}/ws?target=${encodeURIComponent(mockGw.url + '/ws')}`,
        );
        expect(JSON.parse(await waitForMessage(healthy)).event).toBe('connect.challenge');
        healthy.close();
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  describe('message relaying', () => {
    it('trims only opted-in session rows and keeps the list envelope and UI fields', async () => {
      const accepted = once(proxyServer, 'connection');
      const ws = new WebSocket(`ws://127.0.0.1:${proxyPort}/ws?target=${encodeURIComponent(mockGw.url + '/ws')}`);
      try {
        await waitForMessage(ws);
        ws.send(JSON.stringify({ type: 'req', method: 'connect', id: 'c1', params: {} }));
        expect(JSON.parse(await waitForMessage(ws)).ok).toBe(true);
        const [socket] = await accepted;
        const relay = async (data: string | Buffer) => {
          const next = once(ws, 'message', { signal: AbortSignal.timeout(3000) });
          mockGw.broadcast(data);
          const [received, binary] = await next;
          expect(binary).toBe(Buffer.isBuffer(data));
          return received.toString();
        };
        const rows = Array.from({ length: 166 }, (_, i) => ({
          key: 'room-' + i, label: 'Conversation 🌍', status: 'idle', hasActiveRun: false,
          parentSessionKey: 'main', spawnedBy: 'main', totalTokens: 0, model: 'test',
          agentRuntime: { id: 'native' }, thinkingLevels: [{ id: 'off', label: 'Off' }],
          thinkingOptions: ['off'], thinkingDefault: 'off', runtimeSelectionLocked: true,
          participants: [{ identity: { id: 'owner' } }],
        }));
        const sessions = rows.map(row => ({ ...row, origin: { provider: 'telegram', sender: 'omitted' }, unused: 'x'.repeat(1500) }));
        const payload = { sessions, count: rows.length, totalCount: 200, hasMore: true, nextOffset: rows.length };
        const frame = { type: 'res', id: 'nerve.sessions.v1:42', ok: true, payload };
        const raw = JSON.stringify(frame);
        const trimmed = await relay(raw);
        expect(trimmed.length).toBeLessThan(raw.length / 2);
        expect(JSON.parse(trimmed)).toEqual({ ...frame, payload: { ...payload, sessions: rows.map(row => ({ ...row, origin: { provider: 'telegram' } })) } });

        // Exercise actual relay frames, not just a standalone projection helper.
        const native = Array.from({ length: 240 }, (_, i) => ({
          key: 'agent:a:room-' + i, sessionId: 'instance-' + i, label: 'Example'.repeat(22),
          hasActiveRun: i !== 1, ...(i === 2 ? {} : { activeRunIds: i === 1 ? [] : ['run-' + i] }),
          agentStatus: { note: 'Please review', attention: 'hand', ...(i === 3 ? {} : { expiresAt: 1900000000000 }) },
          origin: { provider: 'telegram' },
        }));
        for (const count of [native.length, 1]) {
          const expected = native.slice(0, count);
          const list = { count, sessions: expected.map(row => ({
            ...row, origin: { ...row.origin, sender: 'private' }, lastMessage: 'not part of the roster',
            agentStatus: { ...row.agentStatus, extra: 'private' },
          })) };
          if (count > 1) {
            const legacy = JSON.parse(await relay(JSON.stringify({ ...frame, payload: list })));
            expect(legacy.payload.sessions[0]).toEqual(expected[0]);
          }
          for (const [nested, version] of [[false, 3], [true, 3], [false, 2], [true, 2]] as const) {
            const wrap = (value: object) => ({ ...frame, id: `nerve.sessions.v${version}:43`,
              payload: nested ? { subscribed: true, list: value } : value });
            const input = JSON.stringify(wrap(list));
            const before = socket.bytesWritten;
            const output = await relay(input);
            if (count > 1) {
              const wire = socket.bytesWritten - before;
              expect(wire).toBeLessThan(Buffer.byteLength(output) / 2);
              expect(Buffer.byteLength(output)).toBeGreaterThan(32768);
              expect(output.length).toBeLessThan(input.length);
            }
            expect(JSON.parse(output)).toEqual(wrap({ count, sessions: expected }));
          }
        }

        const malformed = JSON.parse(await relay(JSON.stringify({
          ...frame, id: 'nerve.sessions.v3:44', payload: { sessions: [{
            key: 'a', sessionId: {}, activeRunIds: ['valid', 123],
            agentStatus: { note: 'n'.repeat(200), attention: 'unknown', expiresAt: 42, raw: 'private' },
          }, { key: 'b', activeRunIds: null, agentStatus: { note: 'bad', expiresAt: {} } }] },
        })));
        expect(malformed.payload.sessions).toEqual([
          { key: 'a', agentStatus: { note: 'n'.repeat(120), expiresAt: 42 } }, { key: 'b' },
        ]);

        // Old clients, events, errors, malformed rows and binary payloads pass through verbatim.
        for (const other of [
          { ...frame, id: '42' }, { ...frame, id: 'nerve.sessions.v4:42' },
          { ...frame, id: 'nerve.sessions.v1:invalid' },
          { ...frame, type: 'event' }, { ...frame, ok: false },
          { ...frame, payload: { sessions: [...sessions, null] } },
          { ...frame, payload: { sessions: [...sessions, { unknownKey: 'new' }] } },
          { ...frame, payload: { messages: sessions } },
          // Shrinking below the compression threshold could grow the on-wire response.
          { ...frame, payload: { sessions: sessions.slice(0, 25) } },
        ]) {
          const text = JSON.stringify(other);
          expect(await relay(text)).toBe(text);
        }
        expect(await relay(Buffer.from(raw))).toBe(raw);
        expect(await relay(raw.slice(0, -1))).toBe(raw.slice(0, -1));
      } finally {
        ws.terminate();
      }
    });

    it.each([true, false])('preserves messages and reduces large text on the wire when negotiated (deflate %s)', async (perMessageDeflate) => {
      const accepted = once(proxyServer, 'connection');
      const ws = new WebSocket(`ws://127.0.0.1:${proxyPort}/ws?target=${encodeURIComponent(mockGw.url + '/ws')}`, { perMessageDeflate });
      let extensions = '';
      ws.on('upgrade', (res) => { extensions = res.headers['sec-websocket-extensions'] ?? ''; });
      try {
        const challenge = waitForMessage(ws);
        const [socket] = await accepted;
        await challenge;
        if (perMessageDeflate) {
          expect(extensions).toContain('server_no_context_takeover');
          expect(extensions).toContain('client_no_context_takeover');
        } else {
          expect(extensions).toBe('');
        }
        ws.send(JSON.stringify({ type: 'req', method: 'connect', id: 'c1', params: {} }));
        expect(JSON.parse(await waitForMessage(ws)).ok).toBe(true);

        // Measure actual server writes, including frame headers, after the upgrade and handshake.
        const relay = async (data: string | Buffer) => {
          const before = socket.bytesWritten;
          const next = once(ws, 'message', { signal: AbortSignal.timeout(3000) });
          mockGw.broadcast(data);
          const [received, binary] = await next;
          expect(binary).toBe(Buffer.isBuffer(data));
          expect(received.equals(Buffer.from(data))).toBe(true);
          return socket.bytesWritten - before;
        };
        const messages = Array.from({ length: 2000 }, (_, i) => ({ role: 'user', content: `Message ${i} 🌍` }));
        const history = JSON.stringify({ type: 'res', ok: true, payload: { messages } });
        const bytes = await relay(history);
        if (perMessageDeflate) expect(bytes).toBeLessThan(Buffer.byteLength(history) / 2);
        else expect(bytes).toBeGreaterThan(Buffer.byteLength(history));

        // Even highly compressible small updates, binary and oversized frames bypass the compressor.
        expect(await relay('a'.repeat(4096))).toBeGreaterThan(4096);
        expect(await relay(Buffer.alloc(65536))).toBeGreaterThan(65536);
        const huge = 'b'.repeat(2 * 1024 * 1024 + 1);
        expect(await relay(huge)).toBeGreaterThan(huge.length);
      } finally {
        ws.terminate();
      }
    });

    it.each(['openclaw-control-ui', 'nerve-ui'])('forwards a session mutation to the gateway as the client sent it (client id %s)', async (clientId) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${proxyPort}/ws?target=${encodeURIComponent(mockGw.url + '/ws')}`,
      );

      const challenge = await waitForMessage(ws);
      expect(JSON.parse(challenge).event).toBe('connect.challenge');

      ws.send(JSON.stringify({
        type: 'req',
        method: 'connect',
        id: 'c-control-1',
        params: { auth: { token: 'test-token' }, client: { id: clientId, mode: 'webchat' } },
      }));

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout waiting for connect response')), 5000);
        ws.on('message', (data) => {
          try {
            const msg = JSON.parse(data.toString());
            if (msg.type === 'res' && msg.id === 'c-control-1') {
              clearTimeout(timer);
              resolve();
            }
          } catch {
            /* ignore */
          }
        });
      });

      mockGw.clearReceived();
      ws.send(JSON.stringify({
        type: 'req',
        method: 'sessions.delete',
        id: 'delete-1',
        params: { key: 'agent:main:subagent:test', deleteTranscript: true },
      }));

      await mockGw.expectMessages(1);
      const deleteMsg = mockGw.received.find((m) => {
        const d = m.data as Record<string, unknown>;
        return d.type === 'req' && d.method === 'sessions.delete';
      });
      expect(deleteMsg).toBeTruthy();

      ws.close();
    });

    it('relays text after connect without parsing it or changing the wire opcode', async () => {
      // The echo gateway never parses the frame, so a parse of this payload would be the proxy's.
      const echo = new WebSocketServer({ host: '127.0.0.1', port: 0 });
      echo.on('connection', (peer) => {
        peer.on('message', (data, binary) => peer.send(data, { binary }));
        peer.send(JSON.stringify({ type: 'event', event: 'connect.challenge', payload: { nonce: 'echo' } }));
      });
      await once(echo, 'listening');
      const addr = echo.address();
      const target = `ws://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
      const ws = new WebSocket(`ws://127.0.0.1:${proxyPort}/ws?target=${encodeURIComponent(target)}`);
      const parse = vi.spyOn(JSON, 'parse');
      try {
        await waitForMessage(ws);
        ws.send(JSON.stringify({ type: 'req', method: 'connect', id: 'c1', params: {} }));
        expect(JSON.parse(await waitForMessage(ws)).params.device).toBeDefined();
        const frame = JSON.stringify({ type: 'req', method: 'chat.send', params: { message: 'hello 🌍' } });
        ws.send(frame);
        const [reply, isBinary] = await once(ws, 'message', { signal: AbortSignal.timeout(3000) });
        expect(isBinary).toBe(false);
        expect(reply.toString()).toBe(frame);
        expect(parse).not.toHaveBeenCalledWith(frame);
      } finally {
        parse.mockRestore();
        ws.terminate();
        echo.close();
      }
    });

    it('relays gateway messages to client', async () => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${proxyPort}/ws?target=${encodeURIComponent(mockGw.url + '/ws')}`,
      );
      // First message is the connect.challenge
      const challenge = await waitForMessage(ws);
      expect(JSON.parse(challenge).event).toBe('connect.challenge');

      // Gateway broadcasts a custom event
      mockGw.broadcast(JSON.stringify({ type: 'event', event: 'test', payload: { hello: true } }));

      const msg = await waitForMessage(ws);
      const parsed = JSON.parse(msg);
      expect(parsed.type).toBe('event');
      expect(parsed.event).toBe('test');
      expect(parsed.payload.hello).toBe(true);

      ws.close();
    });

    it('relays client messages to gateway', async () => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${proxyPort}/ws?target=${encodeURIComponent(mockGw.url + '/ws')}`,
      );
      await waitForMessage(ws);

      // Send a message from client through proxy
      ws.send(JSON.stringify({ type: 'req', method: 'ping', id: 'p1' }));

      // Wait for it to arrive at the mock gateway
      const msgs = await mockGw.expectMessages(1, 2000);
      const received = msgs[0].data as Record<string, unknown>;
      expect(received.type).toBe('req');
      expect(received.method).toBe('ping');

      ws.close();
    });
  });

  describe('auth enforcement', () => {
    it('rejects WS upgrade when auth is enabled and no cookie', async () => {
      mockedConfig.auth = true;
      mockedParseSessionCookie.mockReturnValue(null);

      const ws = new WebSocket(`ws://127.0.0.1:${proxyPort}/ws?target=${encodeURIComponent(mockGw.url + '/ws')}`);
      const { code } = await waitForCloseOrError(ws);
      // Should get rejected (socket destroyed = 1006 or HTTP 401)
      expect(code).toBe(1006);
    });

    it('rejects WS upgrade when auth is enabled and session is invalid', async () => {
      mockedConfig.auth = true;
      mockedParseSessionCookie.mockReturnValue('bad-token');
      mockedVerifySession.mockReturnValue(null);

      const ws = new WebSocket(`ws://127.0.0.1:${proxyPort}/ws?target=${encodeURIComponent(mockGw.url + '/ws')}`);
      const { code } = await waitForCloseOrError(ws);
      expect(code).toBe(1006);
    });

    it('allows WS upgrade when auth is enabled and session is valid', async () => {
      mockedConfig.auth = true;
      mockedParseSessionCookie.mockReturnValue('good-token');
      mockedVerifySession.mockReturnValue({ exp: Date.now() + 60000, iat: Date.now() });

      const ws = new WebSocket(
        `ws://127.0.0.1:${proxyPort}/ws?target=${encodeURIComponent(mockGw.url + '/ws')}`,
        { headers: { Cookie: 'nerve_session_3080=good-token' } },
      );
      const msg = await waitForMessage(ws);
      expect(JSON.parse(msg).event).toBe('connect.challenge');
      ws.close();
    });
  });

  describe('closeAllWebSockets', () => {
    it('closes all active connections', async () => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${proxyPort}/ws?target=${encodeURIComponent(mockGw.url + '/ws')}`,
      );
      await waitForMessage(ws);

      const closePromise = waitForClose(ws);
      closeAllWebSockets();
      const { code } = await closePromise;
      expect(code).toBe(1001);
    });
  });

  describe('challenge-nonce timing', () => {
    const mockedCreateDeviceBlock = createDeviceBlock as ReturnType<typeof vi.fn>;

    it('keeps exact Stop but blocks new intervention authority on injected service auth', async () => {
      mockedConfig.auth = true;
      mockedParseSessionCookie.mockReturnValue('good-token');
      mockedVerifySession.mockReturnValue({ exp: Date.now() + 60000, iat: Date.now() });
      const ws = new WebSocket(
        `ws://127.0.0.1:${proxyPort}/ws?target=${encodeURIComponent(mockGw.url + '/ws')}`,
        { headers: { Cookie: 'nerve_session_3080=good-token' } },
      );
      await waitForMessage(ws);
      ws.send(JSON.stringify({ type: 'req', method: 'connect', id: 'hello', params: {} }));
      await waitForMessage(ws);
      mockGw.clearReceived();
      for (const method of ['chat.steerNow', 'chat.pendingInputs.own', 'chat.pendingInputs.dismiss',
        'sessions.processes.list', 'sessions.processes.stop', 'chat.abort']) {
        ws.send(JSON.stringify({ type: 'req', method, id: method, params: { discardPendingInput: true } }),
          { binary: method === 'sessions.processes.stop' });
        expect(JSON.parse(await waitForMessage(ws))).toMatchObject({ id: method, ok: false, error: { code: 'FORBIDDEN' } });
      }
      expect(mockGw.received).toHaveLength(0);
      const params = { sessionKey: 'room', sessionId: 'physical', runId: 'exact' };
      ws.send(JSON.stringify({ type: 'req', method: 'chat.abort', id: 'stop', params }));
      await mockGw.expectMessages(1);
      expect(mockGw.received[0].data).toMatchObject({ method: 'chat.abort', params });
      ws.close();
    });

    it('injects gateway token when connect params omit token for authenticated clients', async () => {
      mockedConfig.auth = true;
      mockedParseSessionCookie.mockReturnValue('good-token');
      mockedVerifySession.mockReturnValue({ exp: Date.now() + 60000, iat: Date.now() });
      mockGw.clearReceived();

      const ws = new WebSocket(
        `ws://127.0.0.1:${proxyPort}/ws?target=${encodeURIComponent(mockGw.url + '/ws')}`,
        { headers: { Cookie: 'nerve_session_3080=good-token' } },
      );

      await new Promise<void>((resolve) => ws.on('open', resolve));
      ws.send(JSON.stringify({
        type: 'req',
        method: 'connect',
        id: 'c-token-1',
        params: { client: { id: 'nerve-ui', mode: 'webchat' } },
      }));

      // Wait for connect response
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout waiting for connect response')), 5000);
        ws.on('message', (data) => {
          try {
            const msg = JSON.parse(data.toString());
            if (msg.type === 'res' && msg.id === 'c-token-1') {
              clearTimeout(timer);
              resolve();
            }
          } catch {
            /* ignore */
          }
        });
      });

      const connectMsg = mockGw.received.find((m) => {
        const d = m.data as Record<string, unknown>;
        return d.type === 'req' && d.method === 'connect';
      });
      expect(connectMsg).toBeTruthy();
      const params = (connectMsg!.data as Record<string, unknown>).params as Record<string, unknown>;
      const auth = (params.auth as Record<string, unknown> | undefined) ?? {};
      expect(auth.token).toBe('test-token');

      ws.close();
    });

    it('injects gateway token when connect params provide empty token for authenticated clients', async () => {
      mockedConfig.auth = true;
      mockedParseSessionCookie.mockReturnValue('good-token');
      mockedVerifySession.mockReturnValue({ exp: Date.now() + 60000, iat: Date.now() });
      mockGw.clearReceived();

      const ws = new WebSocket(
        `ws://127.0.0.1:${proxyPort}/ws?target=${encodeURIComponent(mockGw.url + '/ws')}`,
        { headers: { Cookie: 'nerve_session_3080=good-token' } },
      );

      await new Promise<void>((resolve) => ws.on('open', resolve));
      ws.send(JSON.stringify({
        type: 'req',
        method: 'connect',
        id: 'c-token-2',
        params: { auth: { token: '' }, client: { id: 'nerve-ui', mode: 'webchat' } },
      }));

      // Wait for connect response
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout waiting for connect response')), 5000);
        ws.on('message', (data) => {
          try {
            const msg = JSON.parse(data.toString());
            if (msg.type === 'res' && msg.id === 'c-token-2') {
              clearTimeout(timer);
              resolve();
            }
          } catch {
            /* ignore */
          }
        });
      });

      const connectMsg = mockGw.received.find((m) => {
        const d = m.data as Record<string, unknown>;
        return d.type === 'req' && d.method === 'connect';
      });
      expect(connectMsg).toBeTruthy();
      const params = (connectMsg!.data as Record<string, unknown>).params as Record<string, unknown>;
      const auth = (params.auth as Record<string, unknown> | undefined) ?? {};
      expect(auth.token).toBe('test-token');

      ws.close();
    });

    it('injects device identity when connect is buffered before gateway opens', async () => {
      mockGw.clearReceived();

      const ws = new WebSocket(
        `ws://127.0.0.1:${proxyPort}/ws?target=${encodeURIComponent(mockGw.url + '/ws')}`,
      );

      // Wait for WS to open to the proxy, then send connect immediately
      // (will be buffered because gateway relay isn't open yet or just opened)
      await new Promise<void>((resolve) => ws.on('open', resolve));
      ws.send(JSON.stringify({
        type: 'req',
        method: 'connect',
        id: 'c1',
        params: { auth: { token: 'test-token' }, client: { id: 'nerve-ui', mode: 'webchat' } },
      }));

      // Wait for the connect response from mock gateway
      const messages: string[] = [];
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout waiting for connect response')), 5000);
        ws.on('message', (data) => {
          messages.push(data.toString());
          try {
            const msg = JSON.parse(data.toString());
            if (msg.type === 'res' && msg.id === 'c1') {
              clearTimeout(timer);
              resolve();
            }
          } catch {
            /* ignore */
          }
        });
      });

      // Verify the gateway received a connect message WITH device identity
      const connectMsg = mockGw.received.find((m) => {
        const d = m.data as Record<string, unknown>;
        return d.type === 'req' && d.method === 'connect';
      });
      expect(connectMsg).toBeTruthy();
      const params = (connectMsg!.data as Record<string, unknown>).params as Record<string, unknown>;
      expect(params.device).toBeTruthy();
      expect((params.device as Record<string, unknown>).id).toMatch(/^mock-device-id/);

      ws.close();
    });

    it('waits for challenge nonce before sending connect (not flushed early)', async () => {
      mockGw.clearReceived();
      mockedCreateDeviceBlock.mockClear();

      const ws = new WebSocket(
        `ws://127.0.0.1:${proxyPort}/ws?target=${encodeURIComponent(mockGw.url + '/ws')}`,
      );
      await new Promise<void>((resolve) => ws.on('open', resolve));

      // Send connect
      ws.send(JSON.stringify({
        type: 'req',
        method: 'connect',
        id: 'c2',
        params: { auth: { token: 'test-token' }, client: { id: 'nerve-ui', mode: 'webchat' } },
      }));

      // Wait for the connect response
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout')), 5000);
        ws.on('message', (data) => {
          try {
            const msg = JSON.parse(data.toString());
            if (msg.type === 'res' && msg.id === 'c2') {
              clearTimeout(timer);
              resolve();
            }
          } catch {
            /* ignore */
          }
        });
      });

      // createDeviceBlock should have been called (identity was injected)
      expect(mockedCreateDeviceBlock).toHaveBeenCalled();

      ws.close();
    });

    it('sends connect without device identity on challenge timeout', async () => {
      const originalTimeout = _internals.challengeTimeoutMs;
      _internals.challengeTimeoutMs = 200;

      // Create a minimal gateway that never sends a challenge
      const ncServer = createHttpServer();
      const ncWss = new WebSocketServer({ server: ncServer });
      const ncReceived: unknown[] = [];

      ncWss.on('connection', (ncWs: WebSocket) => {
        // Intentionally do NOT send connect.challenge
        ncWs.on('message', (data: Buffer | string) => {
          const raw = data.toString();
          try {
            const parsed = JSON.parse(raw);
            ncReceived.push(parsed);
            // Respond to connect
            if (parsed.type === 'req' && parsed.method === 'connect') {
              ncWs.send(JSON.stringify({
                type: 'res',
                id: parsed.id,
                ok: true,
                payload: { session: { id: 'test' }, scopes: ['operator.read'] },
              }));
            }
          } catch { ncReceived.push(raw); }
        });
      });

      await new Promise<void>((resolve) => {
        ncServer.listen(0, '127.0.0.1', () => resolve());
      });
      const addr = ncServer.address();
      const ncPort = typeof addr === 'object' && addr ? addr.port : 0;

      try {
        const ws = new WebSocket(
          `ws://127.0.0.1:${proxyPort}/ws?target=${encodeURIComponent(`ws://127.0.0.1:${ncPort}`)}`,
        );
        await new Promise<void>((resolve) => ws.on('open', resolve));

        ws.send(JSON.stringify({
          type: 'req',
          method: 'connect',
          id: 'c3',
          params: { auth: { token: 'test-token' }, client: { id: 'nerve-ui' } },
        }));

        // Wait for the connect response (arrives after 200ms timeout fires)
        const response = await waitForMessage(ws, 5000);
        const parsed = JSON.parse(response);
        expect(parsed.type).toBe('res');
        expect(parsed.id).toBe('c3');
        expect(parsed.ok).toBe(true);

        // Verify gateway received connect WITHOUT device block (timeout degradation)
        const connectMsg = ncReceived.find(
          (m: unknown) => (m as Record<string, unknown>).type === 'req' && (m as Record<string, unknown>).method === 'connect',
        ) as Record<string, unknown> | undefined;
        expect(connectMsg).toBeTruthy();
        expect((connectMsg!.params as Record<string, unknown>).device).toBeUndefined();

        ws.close();
      } finally {
        ncWss.close();
        await new Promise<void>((resolve) => ncServer.close(() => resolve()));
        _internals.challengeTimeoutMs = originalTimeout;
      }
    });

    it('preserves non-connect messages in pending buffer during nonce wait', async () => {
      mockGw.clearReceived();

      const ws = new WebSocket(
        `ws://127.0.0.1:${proxyPort}/ws?target=${encodeURIComponent(mockGw.url + '/ws')}`,
      );
      await new Promise<void>((resolve) => ws.on('open', resolve));

      // Send a non-connect message first, then connect
      ws.send(JSON.stringify({ type: 'req', method: 'ping', id: 'p1' }));
      ws.send(JSON.stringify({
        type: 'req',
        method: 'connect',
        id: 'c4',
        params: { auth: { token: 'test-token' }, client: { id: 'nerve-ui' } },
      }));

      // Wait for the connect response
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout')), 5000);
        ws.on('message', (data) => {
          try {
            const msg = JSON.parse(data.toString());
            if (msg.type === 'res' && msg.id === 'c4') {
              clearTimeout(timer);
              resolve();
            }
          } catch {
            /* ignore */
          }
        });
      });

      // Both ping and connect should have reached the gateway
      const allMsgs = mockGw.received;
      const pingMsg = allMsgs.find((m) => (m.data as Record<string, unknown>).method === 'ping');
      const connectMsg = allMsgs.find((m) => (m.data as Record<string, unknown>).method === 'connect');
      expect(pingMsg).toBeTruthy();
      expect(connectMsg).toBeTruthy();

      ws.close();
    });

    it('dispatches deferred connect before queued non-connect messages', async () => {
      // Gateway that delays connect.challenge to force nonce-wait buffering
      const delayedServer = createHttpServer();
      const delayedWss = new WebSocketServer({ server: delayedServer });
      const requestOrder: string[] = [];

      delayedWss.on('connection', (delayedWs: WebSocket) => {
        setTimeout(() => {
          delayedWs.send(JSON.stringify({
            type: 'event',
            event: 'connect.challenge',
            payload: { nonce: 'late-nonce' },
          }));
        }, 120);

        delayedWs.on('message', (data: Buffer | string) => {
          try {
            const parsed = JSON.parse(data.toString());
            if (parsed.type === 'req' && typeof parsed.method === 'string') {
              requestOrder.push(parsed.method);
              if (parsed.id) {
                delayedWs.send(JSON.stringify({
                  type: 'res',
                  id: parsed.id,
                  ok: true,
                  payload: {},
                }));
              }
            }
          } catch {
            /* ignore */
          }
        });
      });

      await new Promise<void>((resolve) => {
        delayedServer.listen(0, '127.0.0.1', () => resolve());
      });
      const addr = delayedServer.address();
      const delayedPort = typeof addr === 'object' && addr ? addr.port : 0;

      try {
        const ws = new WebSocket(
          `ws://127.0.0.1:${proxyPort}/ws?target=${encodeURIComponent(`ws://127.0.0.1:${delayedPort}`)}`,
        );
        await new Promise<void>((resolve) => ws.on('open', resolve));

        // Connect should be deferred until challenge; ping must remain queued behind it.
        ws.send(JSON.stringify({
          type: 'req',
          method: 'connect',
          id: 'c5',
          params: { auth: { token: 'test-token' }, client: { id: 'nerve-ui' } },
        }));
        ws.send(JSON.stringify({ type: 'req', method: 'ping', id: 'p5' }));

        // Wait until ping response confirms both requests were forwarded.
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('timeout waiting for ping response')), 5000);
          ws.on('message', (data) => {
            try {
              const msg = JSON.parse(data.toString());
              if (msg.type === 'res' && msg.id === 'p5') {
                clearTimeout(timer);
                resolve();
              }
            } catch {
              /* ignore */
            }
          });
        });

        const connectIndex = requestOrder.indexOf('connect');
        const pingIndex = requestOrder.indexOf('ping');
        expect(connectIndex).toBeGreaterThanOrEqual(0);
        expect(pingIndex).toBeGreaterThanOrEqual(0);
        expect(connectIndex).toBeLessThan(pingIndex);

        ws.close();
      } finally {
        delayedWss.close();
        await new Promise<void>((resolve) => delayedServer.close(() => resolve()));
      }
    });

    it('denies token injection for external users behind a local reverse proxy', async () => {
      mockGw.clearReceived();

      const ws = new WebSocket(
        `ws://127.0.0.1:${proxyPort}/ws?target=${encodeURIComponent(mockGw.url + '/ws')}`,
        {
          headers: {
            // Spoof/forward an external IP. Since the direct connection is 127.0.0.1,
            // the proxy will resolve the client IP to this external address.
            'X-Forwarded-For': '203.0.113.5',
          },
        },
      );

      await new Promise<void>((resolve) => ws.on('open', resolve));
      ws.send(JSON.stringify({
        type: 'req',
        method: 'connect',
        id: 'c-proxy-1',
        params: { client: { id: 'nerve-ui' } },
      }));

      // Wait for the connect request to be received by the gateway
      await mockGw.expectMessages(1);

      const connectMsg = mockGw.received.find((m) => {
        const d = m.data as Record<string, unknown>;
        return d.type === 'req' && d.method === 'connect';
      });
      expect(connectMsg).toBeTruthy();
      const params = (connectMsg!.data as Record<string, unknown>).params as Record<string, unknown>;
      const auth = (params.auth as Record<string, unknown> | undefined) ?? {};
      // Should NOT have injected the token because the resolved IP is not loopback
      expect(auth.token).toBeUndefined();

      ws.close();
    });
  });

  describe('gateway token target', () => {
    let frameCounter = 0;

    /** Connect as a trusted loopback client and return the connect params the gateway received. */
    async function forwardedConnectParams(target: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
      mockGw.clearReceived();
      const id = `c-target-${++frameCounter}`;
      const ws = new WebSocket(`ws://127.0.0.1:${proxyPort}/ws?target=${encodeURIComponent(target)}`);
      try {
        await new Promise<void>((resolve) => ws.on('open', resolve));
        const response = new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('timeout waiting for connect response')), 5000);
          ws.on('message', (data) => {
            try {
              const msg = JSON.parse(data.toString());
              if (msg.type === 'res' && msg.id === id) {
                clearTimeout(timer);
                resolve();
              }
            } catch {
              /* ignore */
            }
          });
        });
        ws.send(JSON.stringify({ type: 'req', method: 'connect', id, params }));
        await response;

        const connectMsg = mockGw.received.find((m) => {
          const d = m.data as Record<string, unknown>;
          return d.type === 'req' && d.method === 'connect';
        });
        expect(connectMsg).toBeTruthy();
        return (connectMsg!.data as Record<string, unknown>).params as Record<string, unknown>;
      } finally {
        ws.close();
      }
    }

    function authOf(params: Record<string, unknown>): Record<string, unknown> {
      return (params.auth as Record<string, unknown> | undefined) ?? {};
    }

    it('injects the gateway token when the target is GATEWAY_URL', async () => {
      const params = await forwardedConnectParams(mockGw.url + '/ws', { client: { id: 'nerve-ui' } });
      expect(authOf(params).token).toBe('test-token');
    });

    it('injects the gateway token when the target names GATEWAY_URL by a loopback alias', async () => {
      mockedConfig.gatewayUrl = `http://localhost:${mockGw.port}`;
      const params = await forwardedConnectParams(mockGw.url + '/ws', { client: { id: 'nerve-ui' } });
      expect(authOf(params).token).toBe('test-token');
    });

    it('accepts the bracketed [::1] alias and relays it to the configured gateway host', async () => {
      // GATEWAY_URL names 127.0.0.1, so the [::1] target must pass the host
      // allowlist and then be pinned to 127.0.0.1, where the mock gateway listens.
      mockedConfig.gatewayUrl = `http://127.0.0.1:${mockGw.port}`;
      const params = await forwardedConnectParams(`ws://[::1]:${mockGw.port}/ws`, { client: { id: 'nerve-ui' } });
      expect(authOf(params).token).toBe('test-token');
    });

    it('does not inject the gateway token toward another allowed host', async () => {
      // 127.0.0.1 is in WS_ALLOWED_HOSTS, but GATEWAY_URL names a different host
      mockedConfig.gatewayUrl = `http://gateway.example:${mockGw.port}`;
      const params = await forwardedConnectParams(mockGw.url + '/ws', { client: { id: 'nerve-ui' } });
      expect(authOf(params).token).toBeUndefined();
    });

    it('does not inject the gateway token toward an allowed host on another port', async () => {
      mockedConfig.gatewayUrl = `http://127.0.0.1:${mockGw.port + 1}`;
      const params = await forwardedConnectParams(mockGw.url + '/ws', { auth: { token: '' }, client: { id: 'nerve-ui' } });
      expect(authOf(params).token).toBe('');
    });

    it('forwards the client token unchanged toward another allowed host', async () => {
      mockedConfig.gatewayUrl = `http://gateway.example:${mockGw.port}`;
      const params = await forwardedConnectParams(mockGw.url + '/ws', {
        auth: { token: 'client-token' },
        client: { id: 'nerve-ui' },
      });
      expect(authOf(params).token).toBe('client-token');
    });
  });
});

describe('isConfiguredGatewayTarget', () => {
  const mockedGatewayConfig = config as { gatewayUrl: string };
  let originalGatewayUrl: string;

  beforeEach(() => {
    originalGatewayUrl = mockedGatewayConfig.gatewayUrl;
  });

  afterEach(() => {
    mockedGatewayConfig.gatewayUrl = originalGatewayUrl;
  });

  it('matches the ws endpoint of an http GATEWAY_URL on the same host and port', () => {
    mockedGatewayConfig.gatewayUrl = 'http://127.0.0.1:18789';
    expect(isConfiguredGatewayTarget(new URL('ws://127.0.0.1:18789/ws'))).toBe(true);
    expect(isConfiguredGatewayTarget(new URL('ws://127.0.0.1:18789'))).toBe(true);
  });

  it('treats localhost, 127.0.0.1 and ::1 as the same host', () => {
    mockedGatewayConfig.gatewayUrl = 'http://127.0.0.1:18789';
    expect(isConfiguredGatewayTarget(new URL('ws://localhost:18789/ws'))).toBe(true);
    expect(isConfiguredGatewayTarget(new URL('ws://[::1]:18789/ws'))).toBe(true);

    mockedGatewayConfig.gatewayUrl = 'http://localhost:18789';
    expect(isConfiguredGatewayTarget(new URL('ws://127.0.0.1:18789/ws'))).toBe(true);
  });

  it('compares default ports by each URL scheme', () => {
    mockedGatewayConfig.gatewayUrl = 'https://gateway.example';
    expect(isConfiguredGatewayTarget(new URL('wss://gateway.example/ws'))).toBe(true);
    expect(isConfiguredGatewayTarget(new URL('wss://gateway.example:443/ws'))).toBe(true);
    expect(isConfiguredGatewayTarget(new URL('ws://gateway.example/ws'))).toBe(false);
  });

  it('pins a loopback alias of GATEWAY_URL to the configured host', () => {
    mockedGatewayConfig.gatewayUrl = 'http://127.0.0.1:18789';
    expect(gatewayRelayUrl(new URL('ws://localhost:18789/ws')).toString()).toBe('ws://127.0.0.1:18789/ws');
    expect(gatewayRelayUrl(new URL('ws://[::1]:18789/ws')).toString()).toBe('ws://127.0.0.1:18789/ws');
    expect(gatewayRelayUrl(new URL('ws://127.0.0.1:18789/ws')).toString()).toBe('ws://127.0.0.1:18789/ws');
  });

  it('leaves targets that are not the configured gateway unchanged', () => {
    mockedGatewayConfig.gatewayUrl = 'http://127.0.0.1:18789';
    expect(gatewayRelayUrl(new URL('ws://localhost:18790/ws')).toString()).toBe('ws://localhost:18790/ws');
    expect(gatewayRelayUrl(new URL('ws://gateway.example:18789/ws')).toString()).toBe('ws://gateway.example:18789/ws');
  });

  it('requires the transport security GATEWAY_URL uses', () => {
    mockedGatewayConfig.gatewayUrl = 'https://gateway.example';
    expect(isConfiguredGatewayTarget(new URL('ws://gateway.example:443/ws'))).toBe(false);

    mockedGatewayConfig.gatewayUrl = 'wss://gateway.example:8443';
    expect(isConfiguredGatewayTarget(new URL('wss://gateway.example:8443/ws'))).toBe(true);
    expect(isConfiguredGatewayTarget(new URL('ws://gateway.example:8443/ws'))).toBe(false);

    mockedGatewayConfig.gatewayUrl = 'http://127.0.0.1:18789';
    expect(isConfiguredGatewayTarget(new URL('wss://127.0.0.1:18789/ws'))).toBe(false);
  });

  it('rejects another host or another port', () => {
    mockedGatewayConfig.gatewayUrl = 'http://127.0.0.1:18789';
    expect(isConfiguredGatewayTarget(new URL('ws://127.0.0.1:18790/ws'))).toBe(false);
    expect(isConfiguredGatewayTarget(new URL('ws://gateway.example:18789/ws'))).toBe(false);
    expect(isConfiguredGatewayTarget(new URL('ws://127.0.0.2:18789/ws'))).toBe(false);
  });

  it('rejects every target when GATEWAY_URL does not parse', () => {
    mockedGatewayConfig.gatewayUrl = 'not a url';
    expect(isConfiguredGatewayTarget(new URL('ws://127.0.0.1:18789/ws'))).toBe(false);
  });
});

// ── Observability tests (appended) ──────────────────────────────────
// These are added in a separate describe block outside the main one
// since the main describe block is already closed.

describe('ws-proxy observability', () => {
  let mockGw2: MockGateway;
  let proxyServer2: Server;
  let proxyPort2: number;

  beforeAll(async () => {
    mockGw2 = new MockGateway();
    await mockGw2.start();
  });

  afterAll(async () => {
    closeAllWebSockets();
    await mockGw2.close();
  });

  beforeEach(async () => {
    (config as { auth: boolean }).auth = false;
    proxyServer2 = createServer();
    setupWebSocketProxy(proxyServer2);
    await new Promise<void>((resolve) => {
      proxyServer2.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = proxyServer2.address();
    proxyPort2 = typeof addr === 'object' && addr ? addr.port : 0;
  });

  afterEach(async () => {
    closeAllWebSockets();
    await new Promise<void>((resolve) => {
      proxyServer2.close(() => resolve());
    });
  });

  it('logs connection ID in [ws-proxy:XXXXXXXX] format on new connection', async () => {
    const logSpy = vi.spyOn(console, 'log');
    const ws = new WebSocket(
      `ws://127.0.0.1:${proxyPort2}/ws?target=${encodeURIComponent(mockGw2.url + '/ws')}`,
    );
    await waitForMessage(ws);

    const newConnLog = logSpy.mock.calls.find(
      (args) => typeof args[0] === 'string' && args[0].includes('New connection'),
    );
    expect(newConnLog).toBeTruthy();
    expect(newConnLog![0]).toMatch(/\[ws-proxy:[0-9a-f]{8}\]/);

    ws.close();
    await new Promise((r) => setTimeout(r, 50));
    logSpy.mockRestore();
  });

  it('logs summary with duration and message counts on close', async () => {
    const logSpy = vi.spyOn(console, 'log');
    const ws = new WebSocket(
      `ws://127.0.0.1:${proxyPort2}/ws?target=${encodeURIComponent(mockGw2.url + '/ws')}`,
    );
    await waitForMessage(ws);

    const closePromise = waitForClose(ws);
    ws.close();
    await closePromise;
    await new Promise((r) => setTimeout(r, 100));

    const summaryLog = logSpy.mock.calls.find(
      (args) => typeof args[0] === 'string' && args[0].includes('Summary:'),
    );
    expect(summaryLog).toBeTruthy();
    expect(summaryLog![0]).toMatch(/\[ws-proxy:[0-9a-f]{8}\] Summary: duration=\d+ms/);
    expect(summaryLog![0]).toContain('client->gw=');
    expect(summaryLog![0]).toContain('gw->client=');

    logSpy.mockRestore();
  });

  it('uses unique connection IDs for concurrent connections', async () => {
    const logSpy = vi.spyOn(console, 'log');

    const ws1 = new WebSocket(
      `ws://127.0.0.1:${proxyPort2}/ws?target=${encodeURIComponent(mockGw2.url + '/ws')}`,
    );
    await waitForMessage(ws1);

    const ws2 = new WebSocket(
      `ws://127.0.0.1:${proxyPort2}/ws?target=${encodeURIComponent(mockGw2.url + '/ws')}`,
    );
    await waitForMessage(ws2);

    const connLogs = logSpy.mock.calls.filter(
      (args) => typeof args[0] === 'string' && args[0].includes('New connection'),
    );
    expect(connLogs.length).toBeGreaterThanOrEqual(2);

    const ids = connLogs.map((args) => {
      const match = (args[0] as string).match(/\[ws-proxy:([0-9a-f]{8})\]/);
      return match?.[1];
    });
    const uniqueIds = new Set(ids);
    expect(uniqueIds.size).toBe(ids.length);

    ws1.close();
    ws2.close();
    await new Promise((r) => setTimeout(r, 50));
    logSpy.mockRestore();
  });
});
