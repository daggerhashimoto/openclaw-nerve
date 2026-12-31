/** Tests for the shared gateway RPC client (persistent WebSocket). */
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import { WebSocketServer } from 'ws';

// Mock config to point at our test server
let testPort: number;
vi.mock('./config.js', () => ({
  get config() {
    return {
      gatewayUrl: `http://127.0.0.1:${testPort}`,
      gatewayToken: 'test-token',
      port: 3080,
      publicOrigin: process.env.NERVE_PUBLIC_ORIGIN || '',
    };
  },
}));

const { createDeviceBlockMock } = vi.hoisted(() => ({
  createDeviceBlockMock: vi.fn(({ nonce, clientId, clientMode, role, scopes, token }) => ({
    id: 'device-123',
    publicKey: 'pubkey-123',
    signature: `sig-${nonce}`,
    signedAt: 1234567890,
    nonce,
    _debug: { clientId, clientMode, role, scopes, token },
  })),
}));

vi.mock('./device-identity.js', () => ({
  createDeviceBlock: createDeviceBlockMock,
}));

import {
  gatewayRpcCall,
  gatewayFilesList,
  gatewayFilesGet,
  gatewayFilesSet,
} from './gateway-rpc.js';

let wss: WebSocketServer;

async function importFreshGatewayRpc() {
  for (const client of wss.clients) client.close();
  await new Promise((resolve) => setTimeout(resolve, 10));
  vi.resetModules();
  return await import('./gateway-rpc.js');
}

describe('gateway-rpc (persistent WebSocket)', () => {
  /** Handler for incoming RPC method calls (after connect handshake) */
  let rpcHandler: (method: string, params: unknown) => unknown;
  let lastConnectParams: unknown = null;
  let lastRequestOrigin: string | undefined;
  let connectMode: 'accept' | 'reject' | 'close' = 'accept';

  beforeAll(async () => {
    rpcHandler = () => ({});

    wss = new WebSocketServer({ port: 0 });
    testPort = (wss.address() as { port: number }).port;

    wss.on('connection', (ws, req) => {
      lastRequestOrigin = req.headers.origin;

      // Send challenge immediately
      ws.send(JSON.stringify({
        type: 'event',
        event: 'connect.challenge',
        payload: { nonce: 'test-nonce', ts: Date.now() },
      }));

      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString());

        if (msg.method === 'connect') {
          lastConnectParams = msg.params;
          if (connectMode === 'reject') {
            ws.send(JSON.stringify({ type: 'res', id: msg.id, ok: false, error: { message: 'connect rejected by test server' } }));
            return;
          }
          if (connectMode === 'close') {
            ws.close();
            return;
          }
          ws.send(JSON.stringify({ type: 'res', id: msg.id, ok: true, payload: {} }));
          return;
        }

        // RPC call
        try {
          const result = rpcHandler(msg.method, msg.params);
          // A handler can answer with several frames on the same id (an ack, then the final).
          const frames = (result as { __frames?: unknown[] } | null)?.__frames;
          if (Array.isArray(frames)) {
            for (const payload of frames) ws.send(JSON.stringify({ type: 'res', id: msg.id, ok: true, payload }));
            return;
          }
          ws.send(JSON.stringify({ type: 'res', id: msg.id, ok: true, payload: result }));
        } catch (err) {
          ws.send(JSON.stringify({
            type: 'res', id: msg.id, ok: false,
            error: { ...(err as Error), message: (err as Error).message },
          }));
        }
      });
    });
  });

  afterAll(() => {
    wss.close();
  });

  beforeEach(() => {
    rpcHandler = () => ({});
    lastConnectParams = null;
    lastRequestOrigin = undefined;
    connectMode = 'accept';
    delete process.env.NERVE_PUBLIC_ORIGIN;
    delete process.env.ALLOWED_ORIGINS;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('gatewayRpcCall', () => {
    it('injects device identity into the gateway connect handshake', async () => {
      rpcHandler = () => ({ ok: true });

      await gatewayRpcCall('test.method', { foo: 'bar' });

      expect(createDeviceBlockMock).toHaveBeenCalledWith({
        clientId: 'openclaw-control-ui',
        clientMode: 'webchat',
        role: 'operator',
        scopes: ['operator.admin', 'operator.read', 'operator.write'],
        token: 'test-token',
        nonce: 'test-nonce',
      });
      expect(lastConnectParams).toMatchObject({
        minProtocol: 4,
        maxProtocol: 4,
        client: {
          id: 'openclaw-control-ui',
          mode: 'webchat',
        },
        auth: { token: 'test-token' },
        device: {
          id: 'device-123',
          publicKey: 'pubkey-123',
          signature: 'sig-test-nonce',
          nonce: 'test-nonce',
        },
      });
    });

    it('uses the configured public origin for the gateway websocket handshake', async () => {
      process.env.NERVE_PUBLIC_ORIGIN = 'https://192.168.192.252:3443';
      rpcHandler = () => ({ ok: true });

      const { gatewayRpcCall } = await importFreshGatewayRpc();
      await gatewayRpcCall('test.method', { foo: 'bar' });

      expect(lastRequestOrigin).toBe('https://192.168.192.252:3443');
    });

    it('falls back to the first non-loopback allowed origin when no public origin is configured', async () => {
      process.env.ALLOWED_ORIGINS = 'http://127.0.0.1:3080, https://192.168.192.252:3443';
      rpcHandler = () => ({ ok: true });

      const { gatewayRpcCall } = await importFreshGatewayRpc();
      await gatewayRpcCall('test.method', { foo: 'bar' });

      expect(lastRequestOrigin).toBe('https://192.168.192.252:3443');
    });

    it('falls back to localhost when no public or allowed origin is configured', async () => {
      rpcHandler = () => ({ ok: true });

      const { gatewayRpcCall } = await importFreshGatewayRpc();
      await gatewayRpcCall('test.method', { foo: 'bar' });

      expect(lastRequestOrigin).toBe('http://127.0.0.1:3080');
    });

    it('sends RPC request and returns payload', async () => {
      rpcHandler = (method, params) => {
        expect(method).toBe('test.method');
        expect(params).toEqual({ foo: 'bar' });
        return { result: 'ok' };
      };

      const result = await gatewayRpcCall('test.method', { foo: 'bar' });
      expect(result).toEqual({ result: 'ok' });
    });

    it('resolves with the accepted ack when the final is not expected', async () => {
      rpcHandler = () => ({ __frames: [{ status: 'accepted', runId: 'r1' }, { status: 'ok', result: { payloads: [] } }] });
      const result = await gatewayRpcCall('agent', {});
      expect(result).toEqual({ status: 'accepted', runId: 'r1' });
    });

    it('waits past the accepted ack for the final response when expectFinal is set', async () => {
      rpcHandler = () => ({
        __frames: [{ status: 'accepted', runId: 'r1' }, { status: 'ok', result: { payloads: [{ text: 'done' }] } }],
      });
      const result = await gatewayRpcCall('agent', {}, 5_000, { expectFinal: true });
      expect(result).toEqual({ status: 'ok', result: { payloads: [{ text: 'done' }] } });
    });

    it('rejects on RPC error response', async () => {
      rpcHandler = () => { throw new Error('not found'); };
      await expect(gatewayRpcCall('test.fail', {})).rejects.toThrow('not found');
    });

    it('keeps the code of an error reply apart from the reason in its details', async () => {
      rpcHandler = () => { throw Object.assign(new Error('Card changed'), { code: 'workboard_conflict', details: { type: 'workboard_card_conflict' } }); };
      const error = await gatewayRpcCall('workboard.cards.update', {}).catch((err: unknown) => err);
      expect(error).toMatchObject({ name: 'GatewayRpcResponseError', gatewayCode: 'workboard_conflict' });
      expect(error).not.toHaveProperty('code');
      expect((error as { reason?: string }).reason).toBeUndefined();
    });

    it('passes a busy refusal back with the delay and never resends the write', async () => {
      const write = vi.fn(() => { throw Object.assign(new Error('busy'), { retryable: true, retryAfterMs: 40_000 }); });
      rpcHandler = write;
      await expect(gatewayRpcCall('sessions.patch', {})).rejects.toMatchObject({
        retryable: true, retryAfterMs: 40_000,
      });
      expect(write).toHaveBeenCalledOnce();
    });

    it('handles multiple sequential calls on the same connection', async () => {
      let callCount = 0;
      rpcHandler = () => {
        callCount++;
        return { n: callCount };
      };

      const r1 = await gatewayRpcCall('call.one', {});
      const r2 = await gatewayRpcCall('call.two', {});
      expect(r1).toEqual({ n: 1 });
      expect(r2).toEqual({ n: 2 });
    });

    it('handles concurrent calls', async () => {
      rpcHandler = (_method, params) => {
        return { echo: (params as Record<string, unknown>).value };
      };

      const [r1, r2, r3] = await Promise.all([
        gatewayRpcCall('echo', { value: 'a' }),
        gatewayRpcCall('echo', { value: 'b' }),
        gatewayRpcCall('echo', { value: 'c' }),
      ]);
      expect(r1).toEqual({ echo: 'a' });
      expect(r2).toEqual({ echo: 'b' });
      expect(r3).toEqual({ echo: 'c' });
    });

    it('rejects when the gateway rejects the initial connect handshake', async () => {
      connectMode = 'reject';
      const { gatewayRpcCall } = await importFreshGatewayRpc();
      await expect(gatewayRpcCall('test.method', {})).rejects.toThrow('connect rejected by test server');
    });

    it('rejects when the socket closes before connect completes', async () => {
      connectMode = 'close';
      const { gatewayRpcCall } = await importFreshGatewayRpc();
      await expect(gatewayRpcCall('test.method', {})).rejects.toThrow(/closed before connect completed/i);
    });

    // A gateway restart drops the persistent socket; the 3 s background reconnect then meets a
    // gateway that is not up yet. Nothing awaits that reconnect, and an unhandled rejection
    // makes Node exit the whole Nerve process.
    it('survives a background reconnect that closes before connect completes', async () => {
      const { gatewayRpcCall } = await importFreshGatewayRpc();
      await gatewayRpcCall('test.method', {});

      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const tick = () => new Promise((resolve) => setImmediate(resolve));
      try {
        connectMode = 'close';
        let reconnect: import('ws').WebSocket | undefined;
        wss.once('connection', (socket) => { reconnect = socket; });
        for (const client of wss.clients) client.close();

        // The client arms its reconnect timer once it sees the close; run the clock until it dials.
        for (let i = 0; i < 200 && !reconnect; i++) {
          vi.advanceTimersByTime(3_000);
          await tick();
        }
        expect(reconnect).toBeDefined();
        await new Promise((resolve) => reconnect!.once('close', resolve));
        for (let i = 0; i < 20; i++) await tick();

        expect(unhandled).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
        process.off('unhandledRejection', unhandled);
      }
    });
  });

  describe('gatewayFilesList', () => {
    it('returns files from gateway response', async () => {
      const mockFiles = [
        { name: 'SOUL.md', path: 'SOUL.md', missing: false, size: 100, updatedAtMs: 1000 },
      ];
      rpcHandler = () => ({ files: mockFiles });

      const result = await gatewayFilesList('main');
      expect(result).toEqual(mockFiles);
    });

    it('returns empty array when no files', async () => {
      rpcHandler = () => ({});
      expect(await gatewayFilesList('main')).toEqual([]);
    });
  });

  describe('gatewayFilesGet', () => {
    it('extracts content from nested file field', async () => {
      rpcHandler = () => ({
        agentId: 'main',
        workspace: '/sandbox/.openclaw/workspace',
        file: { name: 'SOUL.md', missing: false, size: 7, updatedAtMs: 1000, content: '# Soul' },
      });

      const result = await gatewayFilesGet('main', 'SOUL.md');
      expect(result?.content).toBe('# Soul');
    });

    it('returns null for missing files', async () => {
      rpcHandler = () => ({ file: { name: 'X.md', missing: true } });
      expect(await gatewayFilesGet('main', 'X.md')).toBeNull();
    });

    it('accepts a single configured default for main but never redirects an explicit agent', async () => {
      rpcHandler = method => method === 'agents.list'
        ? { mainKey: 'main', defaultId: 'my-hermes', agents: [{ id: 'my-hermes' }] }
        : { agentId: 'my-hermes', file: { name: 'SOUL.md', missing: false, content: 'Hello' } };
      await expect(gatewayFilesGet('main', 'SOUL.md')).resolves.toMatchObject({ content: 'Hello' });
      await expect(gatewayFilesGet('another', 'SOUL.md')).rejects.toThrow(/wrong workspace/);
    });

    it('rejects a default alias when the gateway also has a separate main agent', async () => {
      rpcHandler = method => method === 'agents.list'
        ? { mainKey: 'main', defaultId: 'other', agents: [{ id: 'other' }, { id: 'main' }] }
        : { agentId: 'other', file: { name: 'MEMORY.md', missing: true } };
      await expect(gatewayFilesGet('main', 'MEMORY.md')).rejects.toThrow(/wrong workspace/);
    });

    it('propagates a failed read so it cannot be mistaken for a missing file', async () => {
      rpcHandler = () => { throw new Error('unsupported'); };
      await expect(gatewayFilesGet('main', 'bad.md')).rejects.toThrow('unsupported');
    });

    it.each([
      { file: { name: 'MEMORY.md', missing: false } },
      { file: { name: 'MEMORY.md', content: 42 } },
      { file: { name: 'MEMORY.md', missing: true, content: false } },
      { file: { name: 'MEMORY.md', missing: true, content: 'old' } },
      { file: { name: 'OTHER.md', missing: true } },
      { agentId: 'other', file: { name: 'MEMORY.md', missing: true } },
      { file: null },
    ])('rejects malformed or mismatched file responses: %j', async reply => {
      rpcHandler = () => reply;
      await expect(gatewayFilesGet('main', 'MEMORY.md')).rejects.toThrow(/Gateway returned/);
    });
  });

  describe('gatewayFilesSet', () => {
    it('passes the checked file hash to the writer and returns the acknowledged version', async () => {
      const hash = 'a'.repeat(64);
      const file = { name: 'MEMORY.md', content: 'canonical', hash: 'b'.repeat(64) };
      let sent: unknown;
      rpcHandler = (_m, params) => { sent = params; return { ok: true, file }; };
      await expect(gatewayFilesSet('main', file.name, 'draft', hash)).resolves.toEqual(file);
      expect(sent).toMatchObject({ expectedHash: hash });
    });

    it('sends correct params', async () => {
      let received: unknown;
      rpcHandler = (_m, p) => { received = p; return { ok: true }; };

      await gatewayFilesSet('main', 'SOUL.md', '# New');
      expect(received).toEqual({ agentId: 'main', name: 'SOUL.md', content: '# New' });
    });

    it('rejects on error', async () => {
      rpcHandler = () => { throw new Error('write failed'); };
      await expect(gatewayFilesSet('main', 'X', 'y')).rejects.toThrow('write failed');
    });
  });

  describe('closeGatewayRpc', () => {
    it('closes the active connection and rejects in-flight RPC calls cleanly', async () => {
      const mod = await importFreshGatewayRpc();
      // Establish connection first
      rpcHandler = () => ({ ok: true });
      await mod.gatewayRpcCall('health.ping', {});

      // Start an RPC whose handler sends no frames so it stays in-flight
      rpcHandler = () => ({ __frames: [] });
      const pendingCall = mod.gatewayRpcCall('slow.method', {}, 5000);
      await new Promise((r) => setTimeout(r, 20));

      mod.closeGatewayRpc();
      await expect(pendingCall).rejects.toThrow(/Gateway RPC closed|Gateway connection closed/);
    });

    it('drainAndCloseGatewayRpc waits for in-flight RPCs to settle and then rejects new calls permanently', async () => {
      const mod = await importFreshGatewayRpc();
      rpcHandler = () => ({ ok: true });
      await mod.gatewayRpcCall('health.ping', {});

      const drainPromise = mod.drainAndCloseGatewayRpc(500);
      await drainPromise;
      expect(mod.isGatewayRpcShuttingDown()).toBe(true);
      await expect(mod.gatewayRpcCall('after.shutdown', {})).rejects.toBeInstanceOf(mod.GatewayRpcNotSentError);
    });
  });

  describe('ping/pong keepalive watchdog', () => {
    it('terminates a half-open socket when pong is missed and reconnects on the next call', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const mod = await importFreshGatewayRpc();
      const prevPingMs = mod._internals.pingIntervalMs;
      mod._internals.pingIntervalMs = 40;
      try {
        rpcHandler = () => ({ ok: true });
        await mod.gatewayRpcCall('health.ping', {});

        // Pause the server-side TCP stream so pings receive no pong (simulates a half-open wedge).
        for (const client of wss.clients) {
          const rawSocket = (client as unknown as { _socket?: { pause: () => void } })._socket;
          rawSocket?.pause();
        }

        rpcHandler = () => ({ __frames: [] });
        const wedgedCall = mod.gatewayRpcCall('wedged.method', {}, 5_000);
        await expect(wedgedCall).rejects.toThrow(/Gateway connection closed/i);
        expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/pong timeout/i));

        // Subsequent calls establish a fresh connection and succeed.
        rpcHandler = () => ({ recovered: true });
        await expect(mod.gatewayRpcCall('after.recovery', {})).resolves.toEqual({ recovered: true });
      } finally {
        mod._internals.pingIntervalMs = prevPingMs;
        mod.closeGatewayRpc();
        warnSpy.mockRestore();
      }
    });
  });
});
