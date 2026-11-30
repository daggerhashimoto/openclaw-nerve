import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SUMMARIES_URL, useAttentionSummaries } from './useAttentionSummaries';

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();

function respond(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function bodies(): Array<{ sessionKeys: string[] }> {
  return fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
}

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('useAttentionSummaries', () => {
  it('asks once for every key, polls while any is pending and stops when none are', async () => {
    fetchMock
      .mockResolvedValueOnce(respond(200, { summaries: { a: { status: 'pending' }, b: { status: 'ready', text: 'B done.' } } }))
      .mockResolvedValueOnce(respond(200, { summaries: { a: { status: 'pending' }, b: { status: 'ready', text: 'B done.' } } }))
      .mockResolvedValueOnce(respond(200, { summaries: { a: { status: 'ready', text: 'A done.' }, b: { status: 'ready', text: 'B done.' } } }));

    const { result } = renderHook(() => useAttentionSummaries({ active: true, sessionKeys: ['a', 'b', 'a'], signal: '1' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(SUMMARIES_URL);
    expect(fetchMock.mock.calls[0][1]?.method).toBe('POST');
    expect(bodies()[0]).toEqual({ sessionKeys: ['a', 'b'] });
    expect(result.current.a).toEqual({ status: 'pending' });
    expect(result.current.b).toEqual({ status: 'ready', text: 'B done.' });

    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(result.current.a).toEqual({ status: 'ready', text: 'A done.' });

    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('asks again when the signal changes', async () => {
    fetchMock.mockImplementation(async () => respond(200, { summaries: { a: { status: 'ready', text: 'A.' } } }));
    const { rerender } = renderHook(
      ({ signal }) => useAttentionSummaries({ active: true, sessionKeys: ['a'], signal }),
      { initialProps: { signal: '1' } },
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    rerender({ signal: '1' });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    rerender({ signal: '2' });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('requests nothing while inactive or with no keys', async () => {
    renderHook(() => useAttentionSummaries({ active: false, sessionKeys: ['a'], signal: '1' }));
    renderHook(() => useAttentionSummaries({ active: true, sessionKeys: [], signal: '1' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('marks every key not read when the endpoint fails, with no retry loop', async () => {
    fetchMock.mockResolvedValue(respond(404, { error: 'Not found' }));
    const { result } = renderHook(() => useAttentionSummaries({ active: true, sessionKeys: ['a'], signal: '1' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // The board holds its all-clear and says the chats could not be read.
    expect(result.current).toEqual({ a: { status: 'error' } });
  });

  it('marks a key still pending when its polls run out as not read, keeping its text', async () => {
    fetchMock.mockImplementation(async () => respond(200, { summaries: { a: { status: 'pending', text: 'Old.' } } }));
    const { result } = renderHook(() => useAttentionSummaries({ active: true, sessionKeys: ['a'], signal: '1' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(30 * 60_000); });
    expect(result.current.a).toEqual({ status: 'error', text: 'Old.' });
    const calls = fetchMock.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(10 * 60_000); });
    expect(fetchMock.mock.calls.length).toBe(calls);
  });

  it('ignores malformed entries, and a key the final answer leaves out ends as not read', async () => {
    fetchMock.mockResolvedValue(respond(200, { summaries: { a: { status: 'weird' }, b: 'nope', c: { status: 'ready', text: 'C.' } } }));
    const { result } = renderHook(() => useAttentionSummaries({ active: true, sessionKeys: ['a', 'b', 'c'], signal: '1' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current).toEqual({ a: { status: 'error' }, b: { status: 'error' }, c: { status: 'ready', text: 'C.' } });
  });

  it('a failed refresh keeps the text but drops the judgment, so an earlier all-clear cannot stand', async () => {
    fetchMock.mockResolvedValueOnce(respond(200, { summaries: {
      a: { status: 'ready', text: 'A.', lastSpeaker: 'agent', lastAt: 5, judged: true, updatedAt: 9 },
    } }));
    const { result, rerender } = renderHook(({ signal }) => useAttentionSummaries({ active: true, sessionKeys: ['a'], signal }), { initialProps: { signal: '1' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.a).toMatchObject({ status: 'ready', judged: true });
    fetchMock.mockResolvedValueOnce(respond(503, {}));
    rerender({ signal: '2' });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current).toEqual({ a: { status: 'error', text: 'A.', updatedAt: 9 } });
  });

  it('a refresh that leaves a key out, or sends it malformed, drops its earlier judgment too', async () => {
    fetchMock.mockResolvedValueOnce(respond(200, { summaries: {
      a: { status: 'ready', text: 'A.', lastSpeaker: 'agent', lastAt: 5, judged: true, ask: 'Ship it?', updatedAt: 9 },
      b: { status: 'ready', text: 'B.', lastSpeaker: 'operator', judged: true, updatedAt: 7 },
      c: { status: 'ready', text: 'C.', judged: true },
    } }));
    const { result, rerender } = renderHook(({ signal }) => useAttentionSummaries({ active: true, sessionKeys: ['a', 'b', 'c'], signal }), { initialProps: { signal: '1' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.a).toMatchObject({ status: 'ready', judged: true });
    // a is left out, b comes malformed, c is answered afresh
    fetchMock.mockResolvedValueOnce(respond(200, { summaries: { b: { status: 'weird' }, c: { status: 'ready', text: 'C again.', judged: true } } }));
    rerender({ signal: '2' });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current).toEqual({
      a: { status: 'error', text: 'A.', updatedAt: 9 },
      b: { status: 'error', text: 'B.', updatedAt: 7 },
      c: { status: 'ready', text: 'C again.', judged: true },
    });
  });

  it('passes who spoke last and the judged ask through, and drops malformed fields', async () => {
    fetchMock.mockResolvedValue(respond(200, { summaries: {
      a: { status: 'ready', text: 'A.', lastSpeaker: 'agent', lastAt: 5, judged: true, ask: 'Should I merge it?' },
      b: { status: 'ready', text: 'B.', lastSpeaker: 'robot', lastAt: 'soon', judged: 'yes', ask: 3 },
    } }));
    const { result } = renderHook(() => useAttentionSummaries({ active: true, sessionKeys: ['a', 'b'], signal: '1' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current).toEqual({
      a: { status: 'ready', text: 'A.', lastSpeaker: 'agent', lastAt: 5, judged: true, ask: 'Should I merge it?' },
      b: { status: 'ready', text: 'B.' },
    });
  });
});
