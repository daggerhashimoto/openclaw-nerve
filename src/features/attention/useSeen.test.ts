import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSeen } from './useSeen';

const NOW = Date.UTC(2026, 11, 7, 16, 0, 0);
const MINUTE = 60_000;
const POLL_MS = 2 * MINUTE;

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

describe('useSeen fault tolerance', () => {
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

  it('exposes degraded status on HTTP 500, malformed JSON, empty body, and unexpected {}, preserves seen keys, and clears on recovery', async () => {
    const key = 'tasks:t1:task-failed:100';
    localStorage.setItem('nerve:attention:seen', JSON.stringify([key]));

    const responses: Response[] = [
      makeResponse('{"error":"down"}', 500),
      makeResponse('<html>502</html>', 200),
      makeResponse('', 200),
      makeResponse('{}', 200),
      makeResponse(JSON.stringify({ seen: [key] }), 200),
    ];
    let idx = 0;
    global.fetch = vi.fn(async () => responses[Math.min(idx++, responses.length - 1)]) as unknown as typeof fetch;

    const { result } = renderHook(() => useSeen({ active: true }));
    await flush();

    const statusOf = () => (result.current as { status?: { state: string } }).status;

    // HTTP 500
    expect(statusOf()?.state).toBe('error');
    expect(result.current.seen.has(key)).toBe(true);

    // Malformed JSON
    await flush(POLL_MS);
    expect(statusOf()?.state).toBe('error');
    expect(result.current.seen.has(key)).toBe(true);

    // Empty body
    await flush(POLL_MS);
    expect(statusOf()?.state).toBe('error');

    // Unexpected {}
    await flush(POLL_MS);
    expect(statusOf()?.state).toBe('error');

    // Recovery
    await flush(POLL_MS);
    expect(statusOf()?.state).toBe('live');
    expect(result.current.seen.has(key)).toBe(true);
  });

  it('aborts hung requests on timeout, preserves seen keys, sets error status, and recovers cleanly', async () => {
    const key = 'tasks:t1:task-failed:100';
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
      return Promise.resolve(makeResponse(JSON.stringify({ seen: [key] }), 200));
    }) as unknown as typeof fetch;

    const { result } = renderHook(() => useSeen({ active: true }));
    await flush();
    expect(result.current.seen.has(key)).toBe(true);

    hang = true;
    await flush(POLL_MS);
    const hungSignal = signals.at(-1);
    expect(hungSignal).toBeDefined();

    await flush(20_000);
    expect(hungSignal!.aborted).toBe(true);
    expect((result.current as { status?: { state: string } }).status?.state).toBe('error');
    expect(result.current.seen.has(key)).toBe(true);

    hang = false;
    await flush(POLL_MS);
    expect((result.current as { status?: { state: string } }).status?.state).toBe('live');
  });

  it('pauses while hidden, coalesces visibilitychange + window.focus to one catch-up fetch, and allows explicit Refresh signal through', async () => {
    const fetchMock = vi.fn(async () => makeResponse(JSON.stringify({ seen: [] }), 200));
    global.fetch = fetchMock as unknown as typeof fetch;

    const { rerender } = renderHook(({ signal }) => useSeen({ active: true, signal }), { initialProps: { signal: 0 } });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    setVisibility('hidden');
    fetchMock.mockClear();
    await flush(6 * MINUTE);
    expect(fetchMock).toHaveBeenCalledTimes(0);

    setVisibility('visible');
    act(() => { window.dispatchEvent(new Event('focus')); });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Explicit Refresh signal must always trigger a fresh read even within the visibility/focus coalesce window.
    rerender({ signal: 1 });
    await flush(50);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('pauses while offline and triggers one immediate recovery fetch on online', async () => {
    const fetchMock = vi.fn(async () => makeResponse(JSON.stringify({ seen: [] }), 200));
    global.fetch = fetchMock as unknown as typeof fetch;

    renderHook(() => useSeen({ active: true }));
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

  it('reconciles cross-tab localStorage marks before computing unsent even when the server returns empty, while unchanged polls preserve references', async () => {
    const posted: string[][] = [];
    global.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { keys?: string[] };
        if (body.keys) posted.push(body.keys);
        return makeResponse(JSON.stringify({ ok: true }), 200);
      }
      return makeResponse(JSON.stringify({ seen: [] }), 200);
    }) as unknown as typeof fetch;

    const { result } = renderHook(() => useSeen({ active: true }));
    await flush();
    expect(result.current.status.state).toBe('live');

    // Unchanged poll keeps exact same seen and status references (0 extra commits).
    const seenBefore = result.current.seen;
    const statusBefore = result.current.status;
    await flush(POLL_MS);
    expect(result.current.seen).toBe(seenBefore);
    expect(result.current.status).toBe(statusBefore);

    // Another tab writes an offline mark to localStorage before the next poll.
    const crossTabKey = 'tasks:t-offline:task-failed:200';
    localStorage.setItem('nerve:attention:seen', JSON.stringify([crossTabKey]));

    await flush(POLL_MS);
    expect(result.current.seen.has(crossTabKey)).toBe(true);
    expect(posted).toEqual([[crossTabKey]]);
  });

  it('caps reconciled offline + cross-tab marks to 500 keys before posting unsent keys to the server', async () => {
    const initial500 = Array.from({ length: 500 }, (_, i) => `tasks:t-${i}:task-failed:${1000 + i}`);
    localStorage.setItem('nerve:attention:seen', JSON.stringify(initial500));

    const posted: string[][] = [];
    let pollNum = 0;
    global.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { keys?: string[] };
        if (body.keys) posted.push(body.keys);
        return makeResponse(JSON.stringify({ ok: true }), 200);
      }
      pollNum += 1;
      // First poll fails (offline), second poll returns empty server list after another tab wrote a 501st key.
      if (pollNum === 1) return makeResponse('down', 500);
      return makeResponse(JSON.stringify({ seen: [] }), 200);
    }) as unknown as typeof fetch;

    const { result } = renderHook(() => useSeen({ active: true }));
    await flush();
    expect(result.current.seen.size).toBe(500);

    // Another tab writes a brand-new 501st key into localStorage.
    const newestCrossTabKey = 'tasks:t-newest-501:task-failed:9999';
    localStorage.setItem('nerve:attention:seen', JSON.stringify([...initial500.slice(1), newestCrossTabKey]));

    await flush(POLL_MS);

    expect(posted).toHaveLength(1);
    expect(posted[0].length).toBeLessThanOrEqual(500);
    expect(posted[0]).toContain(newestCrossTabKey);
    expect(result.current.seen.size).toBeLessThanOrEqual(500);
    expect(result.current.seen.has(newestCrossTabKey)).toBe(true);
  });

  it('retains all 500 server keys when the server returns 500 keys different from 500 older local keys', async () => {
    const local500 = Array.from({ length: 500 }, (_, i) => `tasks:old-${i}:task-failed:${1000 + i}`);
    const server500 = Array.from({ length: 500 }, (_, i) => `tasks:srv-${i}:task-failed:${2000 + i}`);
    localStorage.setItem('nerve:attention:seen', JSON.stringify(local500));

    global.fetch = vi.fn(async () =>
      makeResponse(JSON.stringify({ seen: server500 }), 200),
    ) as unknown as typeof fetch;

    const { result } = renderHook(() => useSeen({ active: true }));
    await flush();

    expect(result.current.seen.size).toBe(500);
    for (const key of server500) {
      expect(result.current.seen.has(key)).toBe(true);
    }
    expect(result.current.seen.has(local500[0])).toBe(false);
  });

  it('preserves and uploads offline or failed marks at the newest tail even when the server already holds 500 keys', async () => {
    const server500 = Array.from({ length: 500 }, (_, i) => `tasks:srv-${i}:task-failed:${2000 + i}`);
    const offlineKey = 'tasks:offline-mark:task-failed:9999';
    let postFails = true;
    const posted: string[][] = [];

    global.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { keys?: string[] };
        if (body.keys) posted.push(body.keys);
        if (postFails) return makeResponse('{"error":"down"}', 500);
        return makeResponse(JSON.stringify({ ok: true }), 200);
      }
      return makeResponse(JSON.stringify({ seen: server500 }), 200);
    }) as unknown as typeof fetch;

    const { result } = renderHook(() => useSeen({ active: true }));
    await flush();
    expect(result.current.seen.size).toBe(500);

    // Mark a failure while POST fails; the key must survive the next full 500-key server sync and retry upload.
    act(() => { result.current.mark([offlineKey]); });
    await flush();
    expect(result.current.seen.has(offlineKey)).toBe(true);

    postFails = false;
    await flush(POLL_MS);

    expect(result.current.seen.size).toBe(500);
    expect(result.current.seen.has(offlineKey)).toBe(true);
    expect(posted.at(-1)).toEqual([offlineKey]);
    expect(JSON.parse(localStorage.getItem('nerve:attention:seen') ?? '[]').at(-1)).toBe(offlineKey);
    expect(localStorage.getItem('nerve:attention:seenPending')).toBeNull();
  });

  it('does not lose a mark whose POST succeeded while a 500-key GET was in flight', async () => {
    const server500 = Array.from({ length: 500 }, (_, i) => `tasks:srv-${i}:task-failed:${2000 + i}`);
    const racedKey = 'tasks:raced-mark:task-failed:8888';
    let resolveGet!: (res: Response) => void;
    const posted: string[][] = [];

    global.fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { keys?: string[] };
        if (body.keys) posted.push(body.keys);
        return Promise.resolve(makeResponse(JSON.stringify({ ok: true }), 200));
      }
      return new Promise<Response>((resolve) => {
        resolveGet = resolve;
      });
    }) as unknown as typeof fetch;

    const { result } = renderHook(() => useSeen({ active: true }));
    await flush();

    // Mark and confirm POST while the earlier GET (without racedKey) is still in flight.
    act(() => { result.current.mark([racedKey]); });
    await flush();
    expect(posted).toEqual([[racedKey]]);

    await act(async () => {
      resolveGet(makeResponse(JSON.stringify({ seen: server500 }), 200));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.seen.has(racedKey)).toBe(true);
    expect(result.current.seen.size).toBe(500);
    expect(posted).toHaveLength(1);
  });
});

describe('several readers on one page', () => {
  beforeEach(() => { localStorage.clear(); });
  afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });

  it('know at once what one of them marks, and ask the server for it once', () => {
    const post = vi.fn(async () => makeResponse('{"ok":true}'));
    vi.stubGlobal('fetch', post);
    const chat = renderHook(() => useSeen({ active: false }));
    const list = renderHook(() => useSeen({ active: false }));
    act(() => { chat.result.current.mark(['sessions:a:session-failed:1']); });
    expect(list.result.current.seen.has('sessions:a:session-failed:1')).toBe(true);
    expect(post).toHaveBeenCalledOnce();
    list.unmount();
    act(() => { chat.result.current.mark(['sessions:a:session-failed:2']); });
    expect(chat.result.current.seen.size).toBe(2);
  });

  it('lose nothing they were told when this browser keeps nothing', () => {
    vi.stubGlobal('fetch', vi.fn(async () => makeResponse('{"ok":true}')));
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    const chat = renderHook(() => useSeen({ active: false }));
    const list = renderHook(() => useSeen({ active: false }));
    act(() => { chat.result.current.mark(['sessions:a:session-failed:1']); });
    act(() => { list.result.current.mark(['sessions:b:session-failed:2']); });
    for (const reader of [chat, list]) expect([...reader.result.current.seen]).toEqual(['sessions:a:session-failed:1', 'sessions:b:session-failed:2']);
    vi.restoreAllMocks();
  });

  it('hear from the one that asks the server, and ask nothing themselves', async () => {
    const get = vi.fn(async () => makeResponse('{"seen":["sessions:a:session-failed:1"]}'));
    vi.stubGlobal('fetch', get);
    const chat = renderHook(() => useSeen({ active: false }));
    expect(get).not.toHaveBeenCalled();
    renderHook(() => useSeen({ active: true }));
    await waitFor(() => expect(chat.result.current.seen.has('sessions:a:session-failed:1')).toBe(true));
  });
});
