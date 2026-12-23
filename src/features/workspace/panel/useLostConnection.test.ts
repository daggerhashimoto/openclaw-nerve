import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useLostConnection } from './useLostConnection';

const T0 = new Date(2026, 10, 23, 10, 26, 20).getTime();
const gateway = {
  connectionState: 'connected', lostAt: null as number | null, heard: T0 as number | null, heardAt: () => gateway.heard,
  retryNow: vi.fn(), reconnectAttempt: 0,
};
vi.mock('@/contexts/GatewayContext', () => ({ useGateway: () => ({ ...gateway }) }));

const fetchMock = vi.fn();
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
/** A request that ends only when it is given up. */
const silence = (_: string, init: RequestInit) => new Promise((__, reject) => {
  init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
});

describe('useLostConnection', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    Object.assign(gateway, { connectionState: 'connected', lostAt: null, heard: T0, reconnectAttempt: 0 });
    gateway.retryNow.mockClear();
    fetchMock.mockReset().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('takes the time from the socket, and holds it until the gateway is back', () => {
    const { result, rerender } = renderHook(useLostConnection);
    expect(result.current.since).toBeNull();
    Object.assign(gateway, { connectionState: 'reconnecting', lostAt: T0 - 120_000 });
    rerender();
    expect(result.current.since).toBe(T0 - 120_000);
    Object.assign(gateway, { connectionState: 'connected', lostAt: null });
    rerender();
    expect(result.current.since).toBeNull();
  });

  it('says nothing about a first connection that is still being made', () => {
    gateway.connectionState = 'connecting';
    expect(renderHook(useLostConnection).result.current.since).toBeNull();
  });

  it('asks nobody while the gateway keeps talking', async () => {
    renderHook(useLostConnection);
    for (let i = 0; i < 8; i += 1) {
      gateway.heard = Date.now();
      await advance(5000);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('finds a line that hangs within 15 seconds, since the last thing that was heard', async () => {
    fetchMock.mockImplementation(silence);
    const { result } = renderHook(useLostConnection);
    await advance(12_000);
    expect(result.current.since).toBeNull();
    await advance(3000);
    expect(result.current.since).toBe(T0);
    // The socket gives up later. It is still the same loss.
    Object.assign(gateway, { connectionState: 'reconnecting', lostAt: T0 });
    await advance(5000);
    expect(result.current.since).toBe(T0);
  });

  it('believes a quiet gateway while Nerve answers, and a word that came in time', async () => {
    const { result } = renderHook(useLostConnection);
    await advance(60_000);
    expect(fetchMock.mock.calls.length).toBeGreaterThan(5);
    expect(result.current.since).toBeNull();
    fetchMock.mockImplementation(silence);
    await advance(3000);
    gateway.heard = Date.now();
    await advance(6000);
    expect(result.current.since).toBeNull();
  });

  it('looks at once when the browser goes offline, and again when it is back', async () => {
    const { result } = renderHook(useLostConnection);
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    await act(async () => { window.dispatchEvent(new Event('offline')); });
    expect(result.current.since).toBe(T0);
    fetchMock.mockResolvedValue({ ok: true });
    await act(async () => { window.dispatchEvent(new Event('online')); });
    expect(result.current.since).toBeNull();
  });

  it('says that it tries until the attempt has failed, and long enough to be seen', async () => {
    Object.assign(gateway, { connectionState: 'reconnecting', lostAt: T0, reconnectAttempt: 4 });
    const { result, rerender } = renderHook(useLostConnection);
    act(() => result.current.tryNow());
    expect(gateway.retryNow).toHaveBeenCalledOnce();
    expect(result.current.trying).toBe(true);
    gateway.reconnectAttempt = 0;
    rerender();
    expect(result.current.trying).toBe(true);
    gateway.reconnectAttempt = 1;
    rerender();
    expect(result.current.trying).toBe(true);
    await advance(800);
    expect(result.current.trying).toBe(false);
  });
});
