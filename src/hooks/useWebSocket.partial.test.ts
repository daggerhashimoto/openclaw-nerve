/**
 * A Gateway that lists only some methods: rpc() refuses the others itself, the way the Gateway would,
 * and the list reaches the method store; a Gateway without a list gets every call, as before.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useWebSocket } from './useWebSocket';
import { fetchGatewayRoute, forgetGatewayRouteAnswers, gatewayLacksNow, gatewayRouteUnsupportedNow, publishGatewayMethods, useGatewayServesMemoryFiles } from '@/lib/gatewayMethods';
import { GatewayRequestError } from '@/lib/gatewayRequestError';

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  readyState = 0;
  onopen: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  sentMessages: string[] = [];

  constructor(public url: string) {
    MockWebSocket.instances.push(this);
    setTimeout(() => {
      this.readyState = 1;
      this.onopen?.(new Event('open'));
    }, 0);
  }

  send(data: string) { this.sentMessages.push(data); }

  close() {
    this.readyState = 3;
    setTimeout(() => this.onclose?.(new CloseEvent('close')), 0);
  }

  simulateMessage(data: unknown) {
    this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(data) }));
  }

  methodsSent(): string[] {
    return this.sentMessages.map((m) => (JSON.parse(m) as { method: string }).method);
  }
}

function handshake(ws: MockWebSocket, helloPayload: unknown) {
  ws.simulateMessage({ type: 'event', event: 'connect.challenge', payload: { nonce: 'n' } });
  const connect = ws.sentMessages.map((m) => JSON.parse(m) as { id: string; method: string }).find((m) => m.method === 'connect')!;
  ws.simulateMessage({ type: 'res', id: connect.id, ok: true, payload: helloPayload });
}

describe('useWebSocket with a partial method list', () => {
  let originalWebSocket: typeof WebSocket;

  beforeEach(() => {
    originalWebSocket = (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket;
    (globalThis as unknown as { WebSocket: typeof MockWebSocket }).WebSocket = MockWebSocket;
    MockWebSocket.instances = [];
    window.sessionStorage.clear();
    publishGatewayMethods(null);
    vi.useFakeTimers();
  });

  afterEach(() => {
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = originalWebSocket;
    publishGatewayMethods(null);
    vi.useRealTimers();
  });

  async function connectWith(helloPayload: unknown) {
    const hook = renderHook(() => useWebSocket());
    act(() => { void hook.result.current.connect('ws://localhost:18789', 'token'); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    const ws = MockWebSocket.instances[0];
    act(() => handshake(ws, helloPayload));
    return { hook, ws };
  }

  it('refuses a method the Gateway did not list without sending it, with the Gateway\'s own error', async () => {
    const { hook, ws } = await connectWith({ type: 'hello-ok', features: { methods: ['chat.send', 'chat.history'] } });

    const refusal = await hook.result.current.rpc('cron.list', {}).catch((err: unknown) => err);

    expect(refusal).toBeInstanceOf(GatewayRequestError);
    expect((refusal as GatewayRequestError).message).toBe('unknown method: cron.list');
    expect((refusal as GatewayRequestError).code).toBe('INVALID_REQUEST');
    expect(ws.methodsSent()).not.toContain('cron.list');
  });

  it('sends a listed method', async () => {
    const { hook, ws } = await connectWith({ type: 'hello-ok', features: { methods: ['chat.history'] } });

    void hook.result.current.rpc('chat.history', { sessionKey: 'agent:main:main' }).catch(() => {});

    expect(ws.methodsSent()).toContain('chat.history');
  });

  it('sends a method OpenClaw serves without listing it (sessions.usage)', async () => {
    const { hook, ws } = await connectWith({ type: 'hello-ok', features: { methods: ['chat.history'] } });

    void hook.result.current.rpc('sessions.usage', {}).catch(() => {});

    expect(ws.methodsSent()).toContain('sessions.usage');
  });

  it('sends every method when the Gateway sent no list, and says nothing is absent', async () => {
    const { hook, ws } = await connectWith({ type: 'hello-ok' });

    void hook.result.current.rpc('cron.list', {}).catch(() => {});

    expect(ws.methodsSent()).toContain('cron.list');
    expect(gatewayLacksNow('cron.list')).toBe(false);
  });

  it('keeps what the routes said through a drop, and forgets it when the next connection replies', async () => {
    const { ws } = await connectWith({ type: 'hello-ok', features: { methods: ['chat.send'] } });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: false, code: 'gateway_unsupported', missing: 'x' })));
    try {
      await fetchGatewayRoute('/api/tokens');
      expect(gatewayRouteUnsupportedNow('/api/tokens')).toBe(true);

      act(() => ws.close());
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(gatewayRouteUnsupportedNow('/api/tokens')).toBe(true);

      // The reconnect: a new socket, then its connect reply
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      const next = MockWebSocket.instances[MockWebSocket.instances.length - 1];
      expect(next).not.toBe(ws);
      act(() => handshake(next, { type: 'hello-ok', features: { methods: ['chat.send', 'cron.list'] } }));

      expect(gatewayRouteUnsupportedNow('/api/tokens')).toBe(false);
    } finally {
      vi.unstubAllGlobals();
      forgetGatewayRouteAnswers();
    }
  });

  it('keeps answers given before the first connect reply, as the first connection\'s', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: false, code: 'gateway_unsupported', missing: 'x' })));
    try {
      await fetchGatewayRoute('/api/tokens');
      await connectWith({ type: 'hello-ok', features: { methods: ['chat.send'] } });
      expect(gatewayRouteUnsupportedNow('/api/tokens')).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      forgetGatewayRouteAnswers();
    }
  });

  it('forgets what the routes said when connect() replaces an open socket and the new one replies', async () => {
    const { hook } = await connectWith({ type: 'hello-ok', features: { methods: ['chat.send'] } });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: false, code: 'gateway_unsupported', missing: 'x' })));
    try {
      await fetchGatewayRoute('/api/tokens');
      expect(gatewayRouteUnsupportedNow('/api/tokens')).toBe(true);

      act(() => { void hook.result.current.connect('ws://localhost:18790', 'token').catch(() => {}); });
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      const next = MockWebSocket.instances[MockWebSocket.instances.length - 1];
      act(() => handshake(next, { type: 'hello-ok', features: { methods: ['chat.send'] } }));

      expect(gatewayRouteUnsupportedNow('/api/tokens')).toBe(false);
    } finally {
      vi.unstubAllGlobals();
      forgetGatewayRouteAnswers();
    }
  });

  it('tells the app whether the connect reply announced server capabilities, and forgets it on disconnect', async () => {
    const files = ['chat.send', 'agents.files.get', 'agents.files.set'];
    const memory = renderHook(() => useGatewayServesMemoryFiles());
    const { hook } = await connectWith({ type: 'hello-ok', features: { methods: files, capabilities: ['some.capability'] } });
    expect(memory.result.current).toBe(false);

    act(() => { void hook.result.current.connect('ws://localhost:18790', 'token').catch(() => {}); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    act(() => handshake(MockWebSocket.instances[MockWebSocket.instances.length - 1], { type: 'hello-ok', features: { methods: files } }));
    expect(memory.result.current).toBe(true);

    act(() => hook.result.current.disconnect());
    expect(memory.result.current).toBe(false);
  });

  it('publishes the list for the rest of the app, and clears it on disconnect', async () => {
    const { hook } = await connectWith({ type: 'hello-ok', features: { methods: ['chat.send'] } });

    expect(gatewayLacksNow('cron.list')).toBe(true);
    expect(gatewayLacksNow('chat.send')).toBe(false);

    act(() => hook.result.current.disconnect());

    expect(gatewayLacksNow('cron.list')).toBe(false);
  });
});
