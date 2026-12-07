import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DISMISS_STAMP } from './later';
import { LATER_POLL_MS, useLater } from './useLater';

const NOW = Date.UTC(2026, 11, 7, 16, 0, 0);
const MINUTE = 60_000;
const HOUR = 3_600_000;

function makeResponse(body: string, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => JSON.parse(body),
    text: async () => body,
  } as Response;
}

function setVisibility(state: 'visible' | 'hidden') {
  act(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

function setOnline(online: boolean) {
  act(() => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => online });
    window.dispatchEvent(new Event(online ? 'online' : 'offline'));
  });
}

async function flush(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe('useLater fault tolerance', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    localStorage.clear();
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    localStorage.clear();
    Reflect.deleteProperty(document, 'visibilityState');
    Reflect.deleteProperty(navigator, 'onLine');
  });

  it('preserves parked/dismissed entries and localStorage on HTTP 500, malformed JSON, empty body, and unexpected {} and recovers on 200', async () => {
    const seeded = [
      { key: 'tasks:parked-1:review', wake: 'time' as const, until: NOW + HOUR, parkedAt: NOW - 5 * MINUTE },
      { key: 'tasks:dismissed-1:task-failed', wake: 'change' as const, stamp: DISMISS_STAMP, parkedAt: NOW - 10 * MINUTE },
    ];
    localStorage.setItem('nerve:attention:later', JSON.stringify(seeded));

    const responses: Response[] = [
      makeResponse('{"error":"down"}', 500),
      makeResponse('<html>502</html>', 200),
      makeResponse('', 200),
      makeResponse('{}', 200),
      makeResponse(JSON.stringify({ later: seeded }), 200),
    ];
    let idx = 0;
    global.fetch = vi.fn(async () => responses[Math.min(idx++, responses.length - 1)]) as unknown as typeof fetch;

    const { result } = renderHook(() => useLater({ active: true }));
    await flush();

    // HTTP 500
    expect(result.current.status.state).toBe('error');
    expect(result.current.entries.size).toBe(2);
    expect(JSON.parse(localStorage.getItem('nerve:attention:later') ?? '[]')).toHaveLength(2);

    // Malformed JSON
    await flush(LATER_POLL_MS);
    expect(result.current.status.state).toBe('error');
    expect(result.current.entries.size).toBe(2);
    expect(JSON.parse(localStorage.getItem('nerve:attention:later') ?? '[]')).toHaveLength(2);

    // Empty body
    await flush(LATER_POLL_MS);
    expect(result.current.status.state).toBe('error');
    expect(result.current.entries.size).toBe(2);

    // Unexpected {}
    await flush(LATER_POLL_MS);
    expect(result.current.status.state).toBe('error');
    expect(result.current.entries.size).toBe(2);

    // Recovery
    await flush(LATER_POLL_MS);
    expect(result.current.status.state).toBe('live');
    expect(result.current.entries.size).toBe(2);
  });

  it('aborts a hung request on timeout, preserves last good entries, exposes error, deduplicates in-flight ticks, and recovers', async () => {
    const seeded = [{ key: 'tasks:parked-1:review', wake: 'time' as const, until: NOW + HOUR, parkedAt: NOW - 5 * MINUTE }];
    let hang = false;
    const signals: AbortSignal[] = [];

    global.fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      if (hang) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        });
      }
      return Promise.resolve(makeResponse(JSON.stringify({ later: seeded }), 200));
    }) as unknown as typeof fetch;

    const { result } = renderHook(() => useLater({ active: true }));
    await flush();
    expect(result.current.status.state).toBe('live');
    expect(result.current.entries.size).toBe(1);

    hang = true;
    await flush(LATER_POLL_MS);
    const hungSignal = signals.at(-1);
    expect(hungSignal).toBeDefined();

    await flush(20_000);
    expect(hungSignal!.aborted).toBe(true);
    expect(result.current.status.state).toBe('error');
    expect(result.current.entries.size).toBe(1);

    hang = false;
    await flush(LATER_POLL_MS);
    expect(result.current.status.state).toBe('live');
    expect(result.current.entries.size).toBe(1);
  });

  it('pauses polling while hidden, triggers one catch-up fetch on return, and allows explicit Refresh signal through', async () => {
    const fetchMock = vi.fn(async () => makeResponse(JSON.stringify({ later: [] }), 200));
    global.fetch = fetchMock as unknown as typeof fetch;

    const { rerender } = renderHook(({ signal }) => useLater({ active: true, signal }), { initialProps: { signal: 0 } });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    setVisibility('hidden');
    fetchMock.mockClear();
    await flush(6 * MINUTE);
    expect(fetchMock).toHaveBeenCalledTimes(0);

    // Returning to visible while AttentionView also bumps signal (>30m away) must coalesce to 1 fetch
    setVisibility('visible');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Explicit Refresh signal must always trigger a fresh read even right after visibility resume.
    rerender({ signal: 1 });
    await flush(50);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('pauses polling while offline and triggers one immediate recovery fetch on online', async () => {
    const fetchMock = vi.fn(async () => makeResponse(JSON.stringify({ later: [] }), 200));
    global.fetch = fetchMock as unknown as typeof fetch;

    renderHook(() => useLater({ active: true }));
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    setOnline(false);
    fetchMock.mockClear();
    await flush(6 * MINUTE);
    expect(fetchMock).toHaveBeenCalledTimes(0);

    setOnline(true);
    await flush(50);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
