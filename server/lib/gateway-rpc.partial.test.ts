/**
 * The server's own gateway connection with a partial method list: an absent method is refused
 * without a request, a listed or unlisted-but-served one goes out, no list means every call goes
 * out, and what was learned is forgotten when the connection drops.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws';

let testPort: number;
vi.mock('./config.js', () => ({
  get config() {
    return { gatewayUrl: `http://127.0.0.1:${testPort}`, gatewayToken: 'test-token', port: 3080, publicOrigin: '' };
  },
}));
vi.mock('./device-identity.js', () => ({
  createDeviceBlock: ({ nonce }: { nonce: string }) => ({ id: 'device', publicKey: 'pk', signature: `sig-${nonce}`, signedAt: 1, nonce }),
}));

let wss: WebSocketServer;
/** What the test gateway lists at connect; undefined sends no list. */
let advertised: string[] | undefined;
/** Methods the test gateway answers; anything else is refused as unknown. */
let served: Set<string>;
const received: string[] = [];
let described: unknown;
let aborted: unknown;

beforeAll(async () => {
  wss = new WebSocketServer({ port: 0 });
  testPort = (wss.address() as { port: number }).port;
  wss.on('connection', (ws: ServerSocket) => {
    ws.send(JSON.stringify({ type: 'event', event: 'connect.challenge', payload: { nonce: 'n', ts: Date.now() } }));
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString()) as { id: string; method: string; params: unknown };
      if (msg.method === 'connect') {
        ws.send(JSON.stringify({
          type: 'res', id: msg.id, ok: true,
          payload: { type: 'hello-ok', protocol: 4, ...(advertised ? { features: { methods: advertised } } : {}) },
        }));
        return;
      }
      received.push(msg.method);
      if (msg.method === 'chat.abort') aborted = msg.params;
      if (served.has(msg.method)) ws.send(JSON.stringify({ type: 'res', id: msg.id, ok: true,
        payload: msg.method === 'sessions.describe' ? { session: described } : { ok: true } }));
      else ws.send(JSON.stringify({ type: 'res', id: msg.id, ok: false, error: { code: 'INVALID_REQUEST', message: `unknown method: ${msg.method}` } }));
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => wss.close(() => resolve()));
});

async function freshRpc() {
  for (const client of wss.clients) client.close();
  await new Promise((resolve) => setTimeout(resolve, 10));
  vi.resetModules();
  const rpc = await import('./gateway-rpc.js');
  const support = await import('./gateway-support.js');
  return { rpc, support };
}

describe('gateway-rpc with a partial method list', () => {
  let close: (() => void) | null = null;

  beforeEach(() => {
    received.length = 0;
    described = aborted = undefined;
    advertised = ['chat.send', 'sessions.list'];
    served = new Set(['chat.send', 'sessions.list', 'cron.list', 'sessions.usage']);
  });

  afterEach(() => {
    close?.();
    close = null;
  });

  it('refuses an absent method with the gateway\'s refusal text, and sends nothing', async () => {
    const { rpc, support } = await freshRpc();
    close = () => rpc.closeGatewayRpc();
    await rpc.gatewayRpcCall('chat.send', {});

    const err = await rpc.gatewayRpcCall('cron.list', {}).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(rpc.GatewayMethodUnsupportedError);
    expect(err).toBeInstanceOf(rpc.GatewayRpcResponseError);
    expect((err as Error).message).toBe('unknown method: cron.list');
    expect(support.unsupportedRequirement(err)).toBe('cron.list');
    expect(received).toEqual(['chat.send']);
  });

  it('checks the exact board launch before stopping and never widens stale or unverified targets', async () => {
    advertised = ['chat.abort', 'sessions.describe', 'chat.steerNow'];
    served = new Set(advertised);
    const { rpc } = await freshRpc();
    close = () => rpc.closeGatewayRpc();
    const request = { sessionKey: 'child', runId: 'launch' };
    const row = { key: 'child', sessionId: 'physical' };
    for (described of [row, { ...row, activeRunIds: ['another'] }]) {
      await expect(rpc.gatewayRpcCall('chat.abort', request)).rejects.toThrow(/not active/);
    }
    described = { ...row, activeRunIds: [] };
    await expect(rpc.gatewayRpcCall('chat.abort', request)).resolves.toEqual({ ok: true, aborted: false, runIds: [] });
    await expect(rpc.gatewayRpcCall('chat.abort', { sessionKey: 'child' })).rejects.toThrow(/exact/);
    expect(aborted).toBeUndefined();
    described = { ...row, activeRunIds: ['another', 'launch'] };
    await rpc.gatewayRpcCall('chat.abort', request);
    expect(aborted).toEqual({ ...request, sessionId: 'physical' });
    expect(received.filter(method => method === 'chat.abort')).toHaveLength(1);
  });

  it('does not delete a replacement when automatic cleanup lacks the original session ID', async () => {
    advertised = ['sessions.delete', 'chat.steerNow'];
    served = new Set(advertised);
    const { rpc } = await freshRpc();
    close = () => rpc.closeGatewayRpc();
    await expect(rpc.gatewayRpcCall('sessions.delete', { key: 'child' })).rejects.toThrow(/physical/);
    expect(received).toHaveLength(0);
    await rpc.gatewayRpcCall('sessions.delete', { key: 'child', expectedSessionId: 'created' });
    expect(received).toEqual(['sessions.delete']);
  });

  it('preserves the legacy board stop wire contract', async () => {
    advertised = ['chat.abort'];
    served = new Set(advertised);
    const { rpc } = await freshRpc();
    close = () => rpc.closeGatewayRpc();
    await rpc.gatewayRpcCall('chat.abort', { sessionKey: 'legacy', runId: 'launch' });
    expect(aborted).toEqual({ sessionKey: 'legacy' });
  });

  it('sends a method OpenClaw serves without listing, and learns it only from a refusal', async () => {
    const { rpc } = await freshRpc();
    close = () => rpc.closeGatewayRpc();

    await rpc.gatewayRpcCall('sessions.usage', {});
    expect(received).toEqual(['sessions.usage']);
    expect(rpc.gatewayLacksMethod('sessions.usage')).toBe(false);

    // sessions.usage.logs is not served here: the first call goes out and is refused, then it is known
    await rpc.gatewayRpcCall('sessions.usage.logs', {}).catch(() => {});
    expect(rpc.gatewayLacksMethod('sessions.usage.logs')).toBe(true);
    await rpc.gatewayRpcCall('sessions.usage.logs', {}).catch(() => {});
    expect(received.filter((m) => m === 'sessions.usage.logs')).toHaveLength(1);
  });

  it('sends every method to a gateway that lists none, and learns nothing from its refusals', async () => {
    advertised = undefined;
    const { rpc, support } = await freshRpc();
    close = () => rpc.closeGatewayRpc();

    await rpc.gatewayRpcCall('cron.list', {});
    await rpc.gatewayRpcCall('sessions.usage.logs', {}).catch(() => {});
    await rpc.gatewayRpcCall('sessions.usage.logs', {}).catch(() => {});

    expect(received).toEqual(['cron.list', 'sessions.usage.logs', 'sessions.usage.logs']);
    expect(await support.gatewayLacks('anything')).toBe(false);
    expect(support.gatewayConnection().listsMethods).toBe(false);
  });

  it('answers gatewayLacks after connecting, and forgets the list when the connection closes', async () => {
    const { rpc, support } = await freshRpc();
    close = () => rpc.closeGatewayRpc();

    expect(await support.gatewayLacks('cron.list')).toBe(true);
    expect(support.gatewayKnownToLack('cron.list')).toBe(true);
    expect(await support.gatewayLacks('chat.send')).toBe(false);
    expect(support.gatewayConnection().listsMethods).toBe(true);

    rpc.closeGatewayRpc();
    expect(support.gatewayKnownToLack('cron.list')).toBe(false);
    expect(support.gatewayConnection().listsMethods).toBe(false);
  });
});
