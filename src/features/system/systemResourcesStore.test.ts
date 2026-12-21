import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetSystemResourcesStore, useSystemResources } from './systemResourcesStore';
import type { HistoryPoint, ResourcesSnapshot, ResourcesSummary } from './types';

function snapshot(sampledAt: number): ResourcesSnapshot {
  return {
    platform: 'linux', sampledAt, intervalMs: 2000, historyWindowMs: 10_000,
    cpu: { percent: 20, perCore: null, cores: 2, model: null, load: null, iowait: null, steal: null },
    memory: null,
    disks: { mounts: [{ mount: '/', fsType: 'ext4', totalBytes: 100, usedBytes: 48, availableBytes: 52, usedPercent: 48, inodesTotal: null, inodesUsed: null, inodesPercent: null }], readBytesPerSec: null, writeBytesPerSec: null },
    network: null, processes: null,
    host: { hostname: null, os: null, kernel: null, uptimeSeconds: null, nodeVersion: 'v22', temperatures: null },
  };
}

function point(t: number): HistoryPoint {
  return { t, cpu: 20, mem: 40, rx: 1, tx: 1 };
}

const SUMMARY: ResourcesSummary = { sampledAt: 1, cpuPercent: 11, memoryPercent: 22, disk: { mount: '/', percent: 33 } };

function json(body: unknown, ok = true): Response {
  return { ok, status: ok ? 200 : 500, json: async () => body } as Response;
}

describe('system resources store', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let visibility: DocumentVisibilityState;

  beforeEach(() => {
    vi.useFakeTimers();
    visibility = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    fetchMock = vi.fn(async (url: string) => {
      if (url.includes('view=summary')) return json(SUMMARY);
      const since = Number(/since=(\d+)/.exec(url)?.[1] ?? 0);
      const t = since === 0 ? 1000 : since + 2000;
      return json({ ...snapshot(t), history: since === 0 ? [point(1000)] : [point(t)] });
    });
    vi.stubGlobal('fetch', fetchMock);
    resetSystemResourcesStore();
  });

  afterEach(() => {
    resetSystemResourcesStore();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function flush(ms = 0) {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  }

  it('requests nothing until something reads', async () => {
    await flush(60_000);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reads the full snapshot at the reader pace, asking only for new history', async () => {
    const { result } = renderHook(() => useSystemResources(true, 2000));
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/system/resources');
    expect(result.current.snapshot?.cpu?.percent).toBe(20);
    expect(result.current.summary).toEqual({ sampledAt: 1000, cpuPercent: 20, memoryPercent: null, disk: { mount: '/', percent: 48 } });
    expect(result.current.history.map((p) => p.t)).toEqual([1000]);

    await flush(2000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]![0]).toBe('/api/system/resources?since=1000');
    expect(result.current.history.map((p) => p.t)).toEqual([1000, 3000]);
  });

  it('asks only for the three numbers when nobody needs the detail', async () => {
    const { result } = renderHook(() => useSystemResources(false, 5000));
    await flush();
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/system/resources?view=summary');
    expect(result.current.summary).toEqual(SUMMARY);
    expect(result.current.snapshot).toBeNull();
    await flush(5000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('makes one request per round for readers of both kinds, at the faster pace, with the detail', async () => {
    const detail = renderHook(() => useSystemResources(true, 2000));
    const readout = renderHook(() => useSystemResources(false, 5000));
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).not.toContain('view=summary');
    await flush(6000);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls.every(([url]) => !String(url).includes('view=summary'))).toBe(true);
    expect(readout.result.current.summary?.cpuPercent).toBe(20);

    // Closing the detail reader leaves the readout polling the light way and slower.
    detail.unmount();
    fetchMock.mockClear();
    await flush(5000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/system/resources?view=summary');
  });

  it('stops asking when the last reader leaves', async () => {
    const { unmount } = renderHook(() => useSystemResources(true, 2000));
    await flush();
    unmount();
    fetchMock.mockClear();
    await flush(60_000);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('pauses while the page is hidden and reads again when it is shown', async () => {
    renderHook(() => useSystemResources(true, 2000));
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    visibility = 'hidden';
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await flush(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    visibility = 'visible';
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await flush(2000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does not start reading on a page that is hidden', async () => {
    visibility = 'hidden';
    renderHook(() => useSystemResources(true, 2000));
    await flush(10_000);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('flags a failed read and keeps the last values', async () => {
    const { result } = renderHook(() => useSystemResources(true, 2000));
    await flush();
    fetchMock.mockImplementationOnce(async () => json({}, false));
    await flush(2000);
    expect(result.current.error).toBe(true);
    expect(result.current.snapshot?.cpu?.percent).toBe(20);
    await flush(2000);
    expect(result.current.error).toBe(false);
  });

  it('keeps only the history that fits the window the server names', async () => {
    const { result } = renderHook(() => useSystemResources(true, 2000));
    await flush(2000 * 8);
    const times = result.current.history.map((p) => p.t);
    // The server's window here is 10 s.
    expect(times[times.length - 1]! - times[0]!).toBeLessThanOrEqual(10_000);
    expect(times.length).toBeGreaterThan(2);
  });

  it('starts a detail reader that joins a mounted readout without the snapshot of its last visit', async () => {
    const first = renderHook(() => useSystemResources(true, 2000));
    await flush();
    expect(first.result.current.snapshot).not.toBeNull();
    const readout = renderHook(() => useSystemResources(false, 5000));
    first.unmount();
    // The readout stays mounted and keeps its numbers; the snapshot is out of date once nobody reads it.
    expect(readout.result.current.summary).not.toBeNull();

    fetchMock.mockImplementation(async () => json({}, false));
    const second = renderHook(() => useSystemResources(true, 2000));
    expect(second.result.current.snapshot).toBeNull();
    expect(readout.result.current.summary).not.toBeNull();
    await flush();
    // The new request failed: the old snapshot does not come back.
    expect(second.result.current.snapshot).toBeNull();
    expect(second.result.current.error).toBe(true);
  });

  it('starts a returning readout without its last summary, and keeps the history', async () => {
    const first = renderHook(() => useSystemResources(true, 2000));
    await flush();
    first.unmount();
    const readout = renderHook(() => useSystemResources(false, 5000));
    await flush();
    expect(readout.result.current.summary).toEqual(SUMMARY);
    readout.unmount();

    fetchMock.mockImplementation(async () => json({}, false));
    const returned = renderHook(() => useSystemResources(false, 5000));
    expect(returned.result.current.summary).toBeNull();
    await flush();
    expect(returned.result.current.summary).toBeNull();
    expect(returned.result.current.error).toBe(true);
    expect(returned.result.current.history.map((p) => p.t)).toEqual([1000]);
  });

  it('starts a returning reader without the numbers of its last visit', async () => {
    const first = renderHook(() => useSystemResources(true, 2000));
    await flush();
    expect(first.result.current.snapshot).not.toBeNull();
    first.unmount();
    fetchMock.mockImplementation(() => new Promise(() => {}));
    const second = renderHook(() => useSystemResources(true, 2000));
    expect(second.result.current.snapshot).toBeNull();
  });

  it('aborts an in-flight summary poll immediately when a detail reader mounts', async () => {
    const signals: Array<{ url: string; signal?: AbortSignal }> = [];
    let resolveSummary!: (res: Response) => void;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      signals.push({ url, signal: init?.signal ?? undefined });
      if (url.includes('view=summary')) {
        return new Promise<Response>((resolve) => {
          resolveSummary = resolve;
        });
      }
      return Promise.resolve(json({ ...snapshot(1000), history: [point(1000)] }));
    });

    const readout = renderHook(() => useSystemResources(false, 5000));
    expect(signals).toHaveLength(1);
    expect(signals[0]!.url).toBe('/api/system/resources?view=summary');
    expect(signals[0]!.signal?.aborted).toBe(false);

    const detail = renderHook(() => useSystemResources(true, 2000));
    expect(signals[0]!.signal?.aborted).toBe(true);
    expect(signals).toHaveLength(2);
    expect(signals[1]!.url).toBe('/api/system/resources');

    await act(async () => {
      resolveSummary(json(SUMMARY));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(detail.result.current.snapshot?.cpu?.percent).toBe(20);
    expect(readout.result.current.summary?.cpuPercent).toBe(20);
  });
});
