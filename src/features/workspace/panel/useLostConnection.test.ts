import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useLostConnection } from './useLostConnection';

const T0 = new Date(2026, 10, 23, 10, 26, 20).getTime();
const gateway = {
  connectionState: 'connected', lostAt: null as number | null,
  retryNow: vi.fn(), reconnectAttempt: 0,
};
vi.mock('@/contexts/GatewayContext', () => ({ useGateway: () => ({ ...gateway }) }));

const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

describe('useLostConnection', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    Object.assign(gateway, { connectionState: 'connected', lostAt: null, reconnectAttempt: 0 });
    gateway.retryNow.mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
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

  it('counts a line that hangs and then closes as lost once', () => {
    Object.assign(gateway, { connectionState: 'reconnecting', lostAt: T0 });
    const { result, rerender } = renderHook(useLostConnection);
    // The socket read a last frame before it gave up
    gateway.lostAt = T0 + 60_000;
    rerender();
    expect(result.current.since).toBe(T0);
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
