/** The whole app hears of a line that hangs from one place. */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GatewayProvider, useGateway } from './GatewayContext';

const T0 = new Date(2026, 10, 23, 10, 26, 20).getTime();
const { socket } = vi.hoisted(() => ({
  socket: { state: 'connected', lostAt: null as number | null, heard: 0, retryNow: vi.fn() },
}));
const heardAt = () => socket.heard;
const rpc = vi.fn(async () => ({}));

vi.mock('@/hooks/useWebSocket', () => ({
  useWebSocket: () => ({
    connectionState: socket.state, lostAt: socket.lostAt, heardAt, retryNow: socket.retryNow,
    connect: vi.fn(), disconnect: vi.fn(), rpc, onEvent: { current: null },
    connectError: '', reconnectAttempt: 0, attachmentPolicy: null, methods: null,
  }),
}));

const fetchMock = vi.fn();
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  Object.assign(socket, { state: 'connected', lostAt: null, heard: T0 });
  socket.retryNow.mockClear();
  fetchMock.mockReset().mockResolvedValue({ ok: true });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('reads as reconnecting while the line hangs, since the last word, and as connected when it is back', async () => {
  const { result, rerender } = renderHook(() => useGateway(), { wrapper: GatewayProvider });
  expect(result.current).toMatchObject({ connectionState: 'connected', lostAt: null });
  fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
  await advance(15_000);
  expect(result.current).toMatchObject({ connectionState: 'reconnecting', lostAt: T0 });

  // Try now looks again: there is no reconnect to hurry while the socket still counts as open
  fetchMock.mockClear().mockResolvedValue({ ok: true });
  await act(async () => { result.current.retryNow(); });
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(socket.retryNow).not.toHaveBeenCalled();
  expect(result.current).toMatchObject({ connectionState: 'connected', lostAt: null });

  Object.assign(socket, { state: 'reconnecting', lostAt: T0 });
  rerender();
  result.current.retryNow();
  expect(socket.retryNow).toHaveBeenCalledOnce();
});

it('stays lost without a gap when the socket gives up on a line that hung', async () => {
  const { result, rerender } = renderHook(() => useGateway(), { wrapper: GatewayProvider });
  fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
  await advance(15_000);
  Object.assign(socket, { state: 'reconnecting', lostAt: T0 });
  rerender();
  expect(result.current).toMatchObject({ connectionState: 'reconnecting', lostAt: T0 });
});
