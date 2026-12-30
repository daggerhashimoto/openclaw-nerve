import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DAY_SUMMARY_MAX_POLLS,
  DAY_SUMMARY_POLL_DELAYS_MS,
  useDaySummary,
} from './useDaySummary';
import { dayReading } from './dayReading';

const NOW = new Date(2026, 11, 7, 16, 0, 0).getTime();
const MINUTE = 60_000;

const BASE_FACTS = {
  day: '2026-12-07',
  counts: { sessions: 1, done: 3, merged: 1, cronFailed: 0 },
  waiting: [],
  failing: [],
  done: ['15:00 Task done: Ship patch'],
  chats: [],
  missing: [],
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('useDaySummary regressions (D-05, D-46)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('shows live counts on timeout, flags partial data, and recovers without another click', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockImplementationOnce((_url, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      }))
      .mockResolvedValueOnce(jsonResponse({ summary: { status: 'ready', text: 'Fresh brief.' } }));
    vi.stubGlobal('fetch', fetchMock);
    const { result } = renderHook(() => useDaySummary({ active: true, facts: BASE_FACTS, signal: 'sig' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(16_000); });
    expect(dayReading(result.current, BASE_FACTS)).toEqual({
      status: 'ready', text: 'Today: one session, three tasks completed, one PR merged.',
    });
    expect(dayReading(result.current, {
      counts: { sessions: 2, done: 0, merged: 0, cronFailed: 1 }, missing: ['tasks'],
    })?.text).toMatch(/^Partial count today: one scheduled job failed, two sessions/);
    expect(dayReading({ status: 'error', error: 'HTTP 500' }, BASE_FACTS)?.status).toBe('error');
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(dayReading(result.current, BASE_FACTS)?.text).toBe('Fresh brief.');
  });

  it('keeps local counts when a timeout is followed by pending recovery', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockImplementationOnce((_url, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      }))
      .mockResolvedValueOnce(jsonResponse({ summary: { status: 'pending' } }))
      .mockResolvedValue(jsonResponse({ summary: { status: 'ready', text: 'Back.' } }));
    vi.stubGlobal('fetch', fetchMock);
    const { result } = renderHook(() => useDaySummary({ active: true, facts: BASE_FACTS, signal: 'sig' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(76_000); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(dayReading(result.current, BASE_FACTS)?.text).toContain('three tasks completed');
    await act(async () => { await vi.advanceTimersByTimeAsync(180_000); });
    expect(dayReading(result.current, BASE_FACTS)?.text).toBe('Back.');
  });

  it('D-05a: keeps polling with bounded backoff when server returns status=ready with stale=true', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({
        summary: { status: 'ready', stale: true, text: 'Stale 11:07 brief.', updatedAt: NOW - 49 * MINUTE },
      }))
      .mockResolvedValueOnce(jsonResponse({
        summary: { status: 'ready', text: 'Fresh 11:56 brief.', updatedAt: NOW },
      }));
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useDaySummary({ active: true, facts: BASE_FACTS, signal: 'sig-1' }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(result.current?.stale).toBe(true);

    // Must retry within 65s and recover to the fresh brief without freezing.
    await act(async () => { await vi.advanceTimersByTimeAsync(65_000); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.current?.status).toBe('ready');
    expect(result.current?.stale).toBeUndefined();
    expect(result.current?.text).toBe('Fresh 11:56 brief.');
  });

  it('keeps today’s previous brief and its stale status on timeout', () => {
    const previous = { status: 'error' as const, error: 'Timed out', text: 'Earlier brief.', stale: true };
    expect(dayReading(previous, BASE_FACTS)).toBe(previous);
  });

  it('D-05b: recovers when Day Brief stays pending past DAY_SUMMARY_MAX_POLLS and later becomes ready', async () => {
    let calls = 0;
    const fetchMock = vi.fn<typeof fetch>(async () => {
      calls += 1;
      if (calls <= DAY_SUMMARY_MAX_POLLS + 1) {
        return jsonResponse({ summary: { status: 'pending', text: 'Old brief.', updatedAt: NOW - 40 * MINUTE } });
      }
      return jsonResponse({ summary: { status: 'ready', text: 'Fresh updated brief.', updatedAt: NOW } });
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useDaySummary({ active: true, facts: BASE_FACTS, signal: 'sig-1' }));
    const totalDelay = DAY_SUMMARY_POLL_DELAYS_MS.reduce((a, b) => a + b, 0) + 15 * 30_000;
    await act(async () => { await vi.advanceTimersByTimeAsync(totalDelay); });

    expect(result.current?.status).toBe('ready');
    expect(result.current?.text).toBe('Fresh updated brief.');
  });

  it('D-46a: settles to status=error when pending exceeds DAY_SUMMARY_MAX_POLLS forever', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse({ summary: { status: 'pending' } }));
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useDaySummary({ active: true, facts: BASE_FACTS, signal: 'sig-1' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(400_000); });

    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(DAY_SUMMARY_MAX_POLLS);
    expect(result.current?.status).toBe('error');
  });

  it('D-46b: treats 200 OK {} as status=error instead of leaving summary undefined/shimmering forever', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse({}));
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useDaySummary({ active: true, facts: BASE_FACTS, signal: 'sig-1' }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(result.current?.status).toBe('error');
  });

  it('D-46c: aborts a hung request after timeout and settles to status=error', async () => {
    let observedSignal: AbortSignal | undefined;
    const fetchMock = vi.fn<typeof fetch>((_url, init) => {
      observedSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useDaySummary({ active: true, facts: BASE_FACTS, signal: 'sig-1' }));
    await act(async () => { await Promise.resolve(); });
    expect(observedSignal).toBeDefined();
    expect(observedSignal?.aborted).toBe(false);

    await act(async () => { await vi.advanceTimersByTimeAsync(35_000); });
    expect(observedSignal?.aborted).toBe(true);
    expect(result.current?.status).toBe('error');
  });

  it('bounds the wait across changing facts and refreshes, then recovers without restarting the shimmer', async () => {
    let ready = false;
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      summary: ready ? { status: 'ready', text: 'Recovered.' } : { status: 'pending' },
    })));
    const { result, rerender } = renderHook(
      (n) => useDaySummary({ active: true, facts: { ...BASE_FACTS, chats: [`Chat ${n}`] }, signal: String(n) }),
      { initialProps: 0 },
    );
    for (let n = 1; n <= 6; n++) {
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      rerender(n);
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(result.current).toMatchObject({ status: 'error', error: 'Timed out' });
    ready = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(65_000); });
    expect(result.current).toMatchObject({ status: 'ready', text: 'Recovered.' });
  });

  it('settles even when abort is ignored and discards a late response after a successful retry', async () => {
    let finish!: (response: Response) => void;
    const hung = new Promise<Response>((resolve) => { finish = resolve; });
    vi.stubGlobal('fetch', vi.fn<typeof fetch>()
      .mockReturnValueOnce(hung)
      .mockResolvedValueOnce(jsonResponse({ summary: { status: 'ready', text: 'New brief.' } })));
    const { result } = renderHook(() => useDaySummary({ active: true, facts: BASE_FACTS, signal: 'first' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(16_000); });
    expect(result.current).toMatchObject({ status: 'error', error: 'Timed out' });
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(result.current?.text).toBe('New brief.');
    await act(async () => { finish(jsonResponse({ summary: { status: 'ready', text: 'Old brief.' } })); });
    expect(result.current?.text).toBe('New brief.');
  });

  it('D-46d: preserves previous brief text while surfacing error on HTTP 500 and clears error on recovery', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ summary: { status: 'ready', text: 'Initial brief.', updatedAt: NOW - 5 * MINUTE } }))
      .mockResolvedValueOnce(jsonResponse({ error: 'boom' }, 500))
      .mockResolvedValueOnce(jsonResponse({ summary: { status: 'ready', text: 'Recovered brief.', updatedAt: NOW } }));
    vi.stubGlobal('fetch', fetchMock);

    const { result, rerender } = renderHook(
      ({ signal }) => useDaySummary({ active: true, facts: BASE_FACTS, signal }),
      { initialProps: { signal: 'sig-1' } },
    );
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(result.current).toMatchObject({ status: 'ready', text: 'Initial brief.' });

    rerender({ signal: 'sig-2' });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(result.current?.status).toBe('error');
    expect(result.current?.text).toBe('Initial brief.');
    expect((result.current as { error?: string } | undefined)?.error).toBeTruthy();

    await act(async () => { await vi.advanceTimersByTimeAsync(65_000); });
    expect(result.current).toMatchObject({ status: 'ready', text: 'Recovered brief.' });
    expect((result.current as { error?: string } | undefined)?.error).toBeUndefined();
  });

  it('pauses requests while offline and triggers one catch-up fetch when back online', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ summary: { status: 'ready', text: 'Online brief.', updatedAt: NOW } }));
    vi.stubGlobal('fetch', fetchMock);
    const origDesc = Object.getOwnPropertyDescriptor(navigator, 'onLine');
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false });
    try {
      const { result } = renderHook(() => useDaySummary({ active: true, facts: BASE_FACTS, signal: 'sig-1' }));
      await act(async () => { await Promise.resolve(); await vi.advanceTimersByTimeAsync(120_000); });
      expect(fetchMock).toHaveBeenCalledTimes(0);

      Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });
      await act(async () => {
        window.dispatchEvent(new Event('online'));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(result.current).toMatchObject({ status: 'ready', text: 'Online brief.' });
    } finally {
      if (origDesc) Object.defineProperty(navigator, 'onLine', origDesc);
      else Reflect.deleteProperty(navigator, 'onLine');
    }
  });
});
