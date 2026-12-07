/** What the Gateway's connect reply says about attachment sizes reaches the app. */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useWebSocket } from './useWebSocket';

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];

  readyState = MockWebSocket.CONNECTING;
  onopen: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  sentMessages: string[] = [];

  constructor(public url: string) {
    MockWebSocket.instances.push(this);
    setTimeout(() => {
      this.readyState = MockWebSocket.OPEN;
      this.onopen?.(new Event('open'));
    }, 0);
  }

  send(data: string) { this.sentMessages.push(data); }

  close() {
    this.readyState = MockWebSocket.CLOSED;
    setTimeout(() => this.onclose?.(new CloseEvent('close')), 0);
  }

  simulateMessage(data: unknown) {
    this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(data) }));
  }

  requests(method: string): Array<Record<string, unknown>> {
    return this.sentMessages.map((m) => JSON.parse(m) as Record<string, unknown>).filter((m) => m.method === method);
  }
}

const MB = 1024 * 1024;

/** The Gateway's side of the handshake: the challenge, then the reply to the client's connect with this payload. */
function handshake(ws: MockWebSocket, helloPayload: unknown) {
  ws.simulateMessage({ type: 'event', event: 'connect.challenge', payload: { nonce: 'n' } });
  const connect = ws.requests('connect')[0];
  ws.simulateMessage({ type: 'res', id: connect.id, ok: true, payload: helloPayload });
}

describe('useWebSocket attachment policy', () => {
  let originalWebSocket: typeof WebSocket;

  beforeEach(() => {
    originalWebSocket = (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket;
    (globalThis as unknown as { WebSocket: typeof MockWebSocket }).WebSocket = MockWebSocket;
    MockWebSocket.instances = [];
    window.sessionStorage.clear();
    vi.useFakeTimers();
  });

  afterEach(() => {
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = originalWebSocket;
    vi.useRealTimers();
  });

  async function connected() {
    const hook = renderHook(() => useWebSocket());
    let connecting!: Promise<void>;
    act(() => { connecting = hook.result.current.connect('ws://localhost:18789', 'token'); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    return { hook, connecting, ws: MockWebSocket.instances[0] };
  }

  it('has no policy before it connects', () => {
    const { result } = renderHook(() => useWebSocket());
    expect(result.current.attachmentPolicy).toBeNull();
  });

  it('keeps the limits the connect reply advertises', async () => {
    const { hook, connecting, ws } = await connected();

    await act(async () => {
      handshake(ws, { type: 'hello-ok', policy: { maxPayload: 25 * MB, attachments: { maxBytes: 20 * MB, maxImageBytes: 6 * MB } } });
      await connecting;
    });

    expect(hook.result.current.connectionState).toBe('connected');
    expect(hook.result.current.attachmentPolicy).toEqual({ maxBytes: 20 * MB, maxImageBytes: 6 * MB, maxPayload: 25 * MB });
  });

  it('has no policy when an older Gateway advertises none', async () => {
    const { hook, connecting, ws } = await connected();

    await act(async () => {
      handshake(ws, { type: 'hello-ok', policy: { maxPayload: 25 * MB } });
      await connecting;
    });

    expect(hook.result.current.connectionState).toBe('connected');
    expect(hook.result.current.attachmentPolicy).toBeNull();
  });

  it('reads the limits again on a reconnect, and drops them on disconnect', async () => {
    const { hook, connecting, ws } = await connected();
    await act(async () => {
      handshake(ws, { policy: { attachments: { maxBytes: 20 * MB } } });
      await connecting;
    });
    expect(hook.result.current.attachmentPolicy?.maxBytes).toBe(20 * MB);

    // The socket drops; the client reconnects, and the Gateway now allows more
    await act(async () => {
      ws.close();
      await vi.advanceTimersByTimeAsync(5000);
    });
    const second = MockWebSocket.instances[1];
    expect(second).toBeTruthy();
    await act(async () => {
      handshake(second, { policy: { attachments: { maxBytes: 50 * MB } } });
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(hook.result.current.attachmentPolicy?.maxBytes).toBe(50 * MB);

    act(() => hook.result.current.disconnect());
    expect(hook.result.current.attachmentPolicy).toBeNull();
  });

  it('gives a request the time it asks for before it times out', async () => {
    const { hook, connecting, ws } = await connected();
    await act(async () => {
      handshake(ws, { policy: { attachments: { maxBytes: 20 * MB } } });
      await connecting;
    });

    let slow: Promise<unknown> | undefined;
    let ordinary: Promise<unknown> | undefined;
    act(() => {
      slow = hook.result.current.rpc('chat.send', {}, { timeoutMs: 120_000 });
      ordinary = hook.result.current.rpc('chat.history', {});
    });
    const outcomes: string[] = [];
    slow!.then(() => outcomes.push('slow ok'), (e: Error) => outcomes.push(`slow ${e.message}`));
    ordinary!.then(() => outcomes.push('ordinary ok'), (e: Error) => outcomes.push(`ordinary ${e.message}`));

    await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
    expect(outcomes).toEqual(['ordinary Timeout']);

    await act(async () => { await vi.advanceTimersByTimeAsync(100_000); });
    expect(outcomes).toEqual(['ordinary Timeout', 'slow Timeout']);
  });
});

describe('useWebSocket methods', () => {
  let originalWebSocket: typeof WebSocket;

  beforeEach(() => {
    originalWebSocket = (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket;
    (globalThis as unknown as { WebSocket: typeof MockWebSocket }).WebSocket = MockWebSocket;
    MockWebSocket.instances = [];
    window.sessionStorage.clear();
    vi.useFakeTimers();
  });

  afterEach(() => {
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = originalWebSocket;
    vi.useRealTimers();
  });

  async function connected() {
    const hook = renderHook(() => useWebSocket());
    let connecting!: Promise<void>;
    act(() => { connecting = hook.result.current.connect('ws://localhost:18789', 'token'); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    return { hook, connecting, ws: MockWebSocket.instances[0] };
  }

  it('has no method list before it connects', () => {
    const { result } = renderHook(() => useWebSocket());
    expect(result.current.methods).toBeNull();
  });

  it('keeps the methods the connect reply lists', async () => {
    const { hook, connecting, ws } = await connected();

    await act(async () => {
      handshake(ws, { type: 'hello-ok', features: { methods: ['chat.send', 'better-prompt.session.v1'] } });
      await connecting;
    });

    expect(hook.result.current.methods).toEqual(new Set(['chat.send', 'better-prompt.session.v1']));
  });

  it('has no method list when an older Gateway lists none, and clears it on disconnect', async () => {
    const { hook, connecting, ws } = await connected();
    await act(async () => {
      handshake(ws, { type: 'hello-ok' });
      await connecting;
    });
    expect(hook.result.current.methods).toBeNull();

    act(() => hook.result.current.disconnect());
    expect(hook.result.current.methods).toBeNull();
  });
});
