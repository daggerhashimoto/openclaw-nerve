import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useKanban } from './useKanban';

describe('useKanban polling', () => {
  const POLL_MS = 5_000;

  let fetchMock: ReturnType<typeof vi.fn>;
  let visibility: 'visible' | 'hidden';

  const taskCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/api/kanban/tasks')).length;

  async function advance(ms: number) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  function setVisibility(next: 'visible' | 'hidden') {
    visibility = next;
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    visibility = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    fetchMock = vi.fn(async (url: string) => {
      const body = String(url).startsWith('/api/kanban/tasks')
        ? { items: [], total: 0, limit: 200, offset: 0, hasMore: false }
        : null;
      return { ok: true, status: 200, json: async () => body };
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('loads the tasks, then asks again every 5 seconds', async () => {
    renderHook(() => useKanban());
    await advance(0);
    expect(taskCalls()).toBe(1);

    await advance(POLL_MS);
    expect(taskCalls()).toBe(2);

    await advance(POLL_MS);
    expect(taskCalls()).toBe(3);
  });

  it('loads once and asks for nothing while its view is hidden', async () => {
    renderHook(() => useKanban({ active: false }));
    await advance(0);
    expect(taskCalls()).toBe(1);

    await advance(POLL_MS * 6);
    expect(taskCalls()).toBe(1);
  });

  it('refreshes at once when its view is shown again, then polls, and stops when it is left', async () => {
    const { rerender } = renderHook(({ active }) => useKanban({ active }), { initialProps: { active: false } });
    await advance(0);
    expect(taskCalls()).toBe(1);

    rerender({ active: true });
    await advance(0);
    expect(taskCalls()).toBe(2);

    await advance(POLL_MS);
    expect(taskCalls()).toBe(3);

    rerender({ active: false });
    await advance(POLL_MS * 6);
    expect(taskCalls()).toBe(3);
  });

  it('asks for nothing while the page is hidden and refreshes when it is shown again', async () => {
    renderHook(() => useKanban());
    await advance(0);
    expect(taskCalls()).toBe(1);

    setVisibility('hidden');
    await advance(POLL_MS * 6);
    expect(taskCalls()).toBe(1);

    setVisibility('visible');
    await advance(0);
    expect(taskCalls()).toBe(2);
  });
});
