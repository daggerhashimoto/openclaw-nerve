import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetWorkspaceFiles, useWorkspaceFiles } from './useWorkspaceFiles';

describe('useWorkspaceFiles', () => {
  let disk: Record<string, boolean>;
  let hold: Promise<void> | null;
  const fetchMock = vi.fn(async () => {
    // What is there at this moment, however long the answer takes
    const files = Object.entries(disk).map(([key, exists]) => ({ key, exists }));
    if (hold) await hold;
    return { ok: true, status: 200, json: async () => ({ ok: true, files }) } as Response;
  });

  beforeEach(() => {
    resetWorkspaceFiles();
    fetchMock.mockClear();
    disk = { soul: true, user: false };
    hold = null;
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('keeps a file that was made after the names were asked for, and asks once more', async () => {
    const { result } = renderHook(() => useWorkspaceFiles('alpha'));
    await waitFor(() => expect(result.current.files).toEqual({ soul: true, user: false }));

    let go!: () => void;
    hold = new Promise((resolve) => { go = resolve; });
    let read!: Promise<void>;
    act(() => { read = result.current.read(); });
    disk = { ...disk, user: true };
    act(() => { result.current.note('user', true); });
    expect(result.current.files).toEqual({ soul: true, user: true });
    await act(async () => {
      hold = null;
      go();
      await read;
    });
    expect(result.current.files).toEqual({ soul: true, user: true });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('goes by the newest answer when an older one is later', async () => {
    const { result } = renderHook(() => useWorkspaceFiles('alpha'));
    await waitFor(() => expect(result.current.known).toBe(true));
    let go!: () => void;
    hold = new Promise((resolve) => { go = resolve; });
    let first!: Promise<void>;
    act(() => { first = result.current.read(); });
    hold = null;
    disk = { soul: false, user: false };
    await act(async () => { await result.current.read(); });
    await act(async () => {
      go();
      await first;
    });
    expect(result.current.files).toEqual({ soul: false, user: false });
    act(() => { result.current.note('user', true); });
    expect(result.current.files).toEqual({ soul: false, user: true });
  });
});
