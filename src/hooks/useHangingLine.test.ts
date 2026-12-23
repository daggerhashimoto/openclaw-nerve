import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useHangingLine } from './useHangingLine';

const T0 = new Date(2026, 10, 23, 10, 26, 20).getTime();
let heard: number | null = T0;
const heardAt = () => heard;
const fetchMock = vi.fn();
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
/** A request that ends only when it is given up. */
const silence = (_: string, init: RequestInit) => new Promise((__, reject) => {
  init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
});
const watch = () => renderHook(({ on }) => useHangingLine(on, heardAt), { initialProps: { on: true } });

function setVisible(state: DocumentVisibilityState) {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
}

describe('useHangingLine', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    heard = T0;
    fetchMock.mockReset().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    setVisible('visible');
  });

  it('asks a few times a minute on an idle page, and never while the gateway talks', async () => {
    const { result } = watch();
    for (let second = 1; second <= 300; second += 1) {
      await advance(1000);
      if (second % 30 === 0) heard = Date.now();
    }
    expect(fetchMock.mock.calls.length).toBeGreaterThan(5);
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(20);
    expect(result.current.since).toBeNull();

    heard = Date.now();
    fetchMock.mockClear();
    for (let second = 0; second < 60; second += 1) {
      await advance(1000);
      heard = Date.now();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([1, 9, 11, 19, 29])('says within 15 seconds that the line hangs, cut %i seconds after the last word', async (seconds) => {
    const { result } = watch();
    await advance(seconds * 1000);
    fetchMock.mockImplementation(silence);
    await advance(15_000);
    expect(result.current.since).toBe(T0);
  });

  it('takes the word back when Nerve answers again', async () => {
    fetchMock.mockImplementation(silence);
    const { result } = watch();
    await advance(15_000);
    expect(result.current.since).toBe(T0);
    fetchMock.mockResolvedValue({ ok: true });
    await advance(8000);
    expect(result.current.since).toBeNull();
  });

  it('believes a frame that came while it asked', async () => {
    fetchMock.mockImplementation(silence);
    const { result } = watch();
    await advance(11_000);
    heard = Date.now();
    await advance(4000);
    expect(result.current.since).toBeNull();
  });

  it('looks at once when the browser goes offline, and again when it is back', async () => {
    const { result } = watch();
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    await act(async () => { window.dispatchEvent(new Event('offline')); });
    expect(result.current.since).toBe(T0);
    fetchMock.mockResolvedValue({ ok: true });
    await act(async () => { window.dispatchEvent(new Event('online')); });
    expect(result.current.since).toBeNull();
  });

  it('asks nothing for a page nobody sees, nor before the first word', async () => {
    setVisible('hidden');
    watch();
    await advance(120_000);
    setVisible('visible');
    heard = null;
    await advance(120_000);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('has nothing to say once the socket has closed by itself', async () => {
    fetchMock.mockImplementation(silence);
    const { result, rerender } = watch();
    await advance(15_000);
    rerender({ on: false });
    expect(result.current.since).toBeNull();
    fetchMock.mockClear();
    await advance(60_000);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
