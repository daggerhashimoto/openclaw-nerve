import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import { useWorkspaceFile } from './useWorkspaceFile';

type FetchResponse = {
  ok: boolean;
  status?: number;
  json: () => Promise<unknown>;
};

function jsonResponse(data: unknown, init: { ok?: boolean; status?: number } = {}): FetchResponse {
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    json: async () => data,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('useWorkspaceFile', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('keeps a file during refresh but clears it while a different file loads', async () => {
    const next = deferred<FetchResponse>();
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ ok: true, content: 'first' }))
      .mockReturnValueOnce(next.promise)
      .mockResolvedValueOnce(jsonResponse({ ok: false }, { ok: false, status: 500 }));
    const { result } = renderHook(() => useWorkspaceFile('alpha'));
    await act(async () => { await result.current.load('tools'); });
    let obsolete!: Promise<unknown>;
    act(() => { obsolete = result.current.load('tools'); });
    expect(result.current.content).toBe('first');
    act(() => { void result.current.load('soul'); });
    expect(result.current.isLoading).toBe(true);
    expect(result.current.content).toBeNull();
    await waitFor(() => expect(result.current.readFailed).toBe(true));
    await act(async () => {
      next.resolve(jsonResponse({ ok: true, content: 'late' }));
      await obsolete;
    });
    expect(result.current.content).toBeNull();
  });

  it('loads the scoped workspace file and ignores stale responses from the previous agent', async () => {
    const alphaLoad = deferred<FetchResponse>();
    const bravoLoad = deferred<FetchResponse>();

    globalThis.fetch = vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url === '/api/workspace/tools?agentId=alpha') return alphaLoad.promise;
      if (url === '/api/workspace/tools?agentId=bravo') return bravoLoad.promise;
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof globalThis.fetch;

    const { result, rerender } = renderHook(
      ({ agentId }) => useWorkspaceFile(agentId),
      { initialProps: { agentId: 'alpha' } },
    );

    act(() => {
      void result.current.load('tools');
    });

    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith('/api/workspace/tools?agentId=alpha', expect.any(Object));
    });

    rerender({ agentId: 'bravo' });

    act(() => {
      void result.current.load('tools');
    });

    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith('/api/workspace/tools?agentId=bravo', expect.any(Object));
    });

    await act(async () => {
      bravoLoad.resolve(jsonResponse({ ok: true, content: 'bravo tools' }));
    });

    await waitFor(() => {
      expect(result.current.content).toBe('bravo tools');
      expect(result.current.exists).toBe(true);
      expect(result.current.error).toBeNull();
    });

    await act(async () => {
      alphaLoad.resolve(jsonResponse({ ok: true, content: 'alpha tools' }));
    });

    await waitFor(() => {
      expect(result.current.content).toBe('bravo tools');
    });
  });

  it('returns stale for superseded saves so older agent responses cannot overwrite the current file state', async () => {
    const alphaSave = deferred<FetchResponse>();
    const bravoSave = deferred<FetchResponse>();

    globalThis.fetch = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { agentId?: string } : {};

      if (url === '/api/workspace/tools' && init?.method === 'PUT' && body.agentId === 'alpha') {
        return alphaSave.promise;
      }
      if (url === '/api/workspace/tools' && init?.method === 'PUT' && body.agentId === 'bravo') {
        return bravoSave.promise;
      }

      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof globalThis.fetch;

    const { result, rerender } = renderHook(
      ({ agentId }) => useWorkspaceFile(agentId),
      { initialProps: { agentId: 'alpha' } },
    );

    let alphaSaveResult!: Promise<unknown>;
    act(() => {
      alphaSaveResult = result.current.save('tools', 'alpha draft');
    });

    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith('/api/workspace/tools', expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ content: 'alpha draft', agentId: 'alpha' }),
      }));
    });

    rerender({ agentId: 'bravo' });

    let bravoSaveResult!: Promise<unknown>;
    act(() => {
      bravoSaveResult = result.current.save('tools', 'bravo draft');
    });

    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith('/api/workspace/tools', expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ content: 'bravo draft', agentId: 'bravo' }),
      }));
    });

    let latestSaveStatus: unknown;
    await act(async () => {
      bravoSave.resolve(jsonResponse({ ok: true }));
      latestSaveStatus = await bravoSaveResult;
    });

    expect(latestSaveStatus).toBe('saved');

    await waitFor(() => {
      expect(result.current.content).toBe('bravo draft');
      expect(result.current.exists).toBe(true);
    });

    let staleSaveStatus: unknown;
    await act(async () => {
      alphaSave.resolve(jsonResponse({ ok: true }));
      staleSaveStatus = await alphaSaveResult;
    });

    expect(staleSaveStatus).toBe('stale');

    await waitFor(() => {
      expect(result.current.content).toBe('bravo draft');
    });
  });

  it('returns stale instead of surfacing an error when a superseded save fails after another file loads', async () => {
    const saveRequest = deferred<FetchResponse>();
    const loadRequest = deferred<FetchResponse>();

    globalThis.fetch = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);

      if (url === '/api/workspace/tools' && init?.method === 'PUT') {
        return saveRequest.promise;
      }
      if (url === '/api/workspace/soul?agentId=alpha' && !init?.method) {
        return loadRequest.promise;
      }

      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof globalThis.fetch;

    const { result } = renderHook(() => useWorkspaceFile('alpha'));

    let saveResult!: Promise<unknown>;
    act(() => {
      saveResult = result.current.save('tools', 'draft tools');
    });

    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith('/api/workspace/tools', expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ content: 'draft tools', agentId: 'alpha' }),
      }));
    });

    act(() => {
      void result.current.load('soul');
    });

    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith('/api/workspace/soul?agentId=alpha', expect.any(Object));
    });

    await act(async () => {
      loadRequest.resolve(jsonResponse({ ok: true, content: 'fresh soul' }));
    });

    await waitFor(() => {
      expect(result.current.content).toBe('fresh soul');
      expect(result.current.error).toBeNull();
    });

    let staleSaveStatus: unknown;
    await act(async () => {
      saveRequest.resolve(jsonResponse({ ok: false, error: 'disk full' }));
      staleSaveStatus = await saveResult;
    });

    expect(staleSaveStatus).toBe('stale');
    expect(result.current.content).toBe('fresh soul');
    expect(result.current.error).toBeNull();
    expect(result.current.isLoading).toBe(false);
  });

  describe('versions', () => {
    /** Answers in turn; what was sent is in `sent`. */
    function answers(...list: [data: unknown, status?: number][]) {
      const sent: unknown[] = [];
      globalThis.fetch = vi.fn((_input: string | URL | Request, init?: RequestInit) => {
        if (init?.method === 'PUT') sent.push(JSON.parse(String(init.body)));
        const [data, status = 200] = list.shift() ?? [null, 500];
        return Promise.resolve(jsonResponse(data, { ok: status < 400, status }));
      }) as unknown as typeof globalThis.fetch;
      return sent;
    }
    const open = async (key = 'soul') => {
      const { result } = renderHook(() => useWorkspaceFile('alpha'));
      await act(async () => { await result.current.load(key); });
      const save = async (...args: Parameters<typeof result.current.save>) => {
        let answer: unknown;
        await act(async () => { answer = await result.current.save(...args); });
        return answer;
      };
      return { result, save };
    };

    it('sends back what the server named, also when that is null, and goes on from the answer', async () => {
      const sent = answers([{ ok: true, content: 'one', mtime: null }], [{ ok: true, mtime: null }], [{ ok: true, mtime: 7 }], [{ ok: true, mtime: 8 }]);
      const { save } = await open();
      for (const text of ['two', 'three', 'four']) expect(await save('soul', text)).toBe('saved');
      expect(sent).toEqual([
        { content: 'two', expectedMtime: null, agentId: 'alpha' },
        { content: 'three', expectedMtime: null, agentId: 'alpha' },
        { content: 'four', expectedMtime: 7, agentId: 'alpha' },
      ]);
    });

    it('shows the text the gateway made of it', async () => {
      answers([{ ok: true, content: 'one', mtime: 1 }], [{ ok: true, mtime: 2, content: 'two, tidied' }]);
      const { result, save } = await open('user');
      const onWritten = vi.fn();
      expect(await save('user', 'two', { onWritten })).toBe('saved');
      expect(onWritten).toHaveBeenCalledWith('two, tidied');
      expect(result.current.content).toBe('two, tidied');
    });

    it('reads the newer version after a 409 and leaves the choice to others', async () => {
      const sent = answers([{ ok: true, content: 'one', mtime: 1 }], [{ ok: false, error: 'changed', currentMtime: 5 }, 409], [{ ok: true, content: 'theirs', mtime: 5 }], [{ ok: true, mtime: 6 }]);
      const { result, save } = await open();
      expect(await save('soul', 'mine', { madeFrom: 'one' })).toBe('changed');
      expect(result.current).toMatchObject({ content: 'theirs', mtime: 5, changed: { at: 5, by: null } });
      expect(await save('soul', 'mine', { madeFrom: 'theirs' })).toBe('saved');
      expect(sent.at(-1)).toMatchObject({ expectedMtime: 5 });
    });

    it('says that nothing was written when the newer version cannot be read', async () => {
      const sent = answers([{ ok: true, content: 'one', mtime: 1 }], [{ ok: false, currentMtime: 5 }, 409], [null, 502]);
      const { save } = await open();
      expect(await save('soul', 'mine', { madeFrom: 'one' })).toEqual({ error: 'It changed in the meantime, and the new version could not be read.' });
      expect(sent).toHaveLength(1);
    });

    it('takes the time of a change from the file, and from the event when the file went back in time', async () => {
      answers([{ ok: true, content: 'one', mtime: 100 }], [{ ok: true, content: 'two', mtime: 200 }], [{ ok: true, content: 'an old copy', mtime: 50 }], [{ ok: true, content: 'an old copy', mtime: 50 }]);
      const { result } = await open();
      expect(result.current.changed).toEqual({ at: 100, by: null });
      await act(async () => { await result.current.load('soul', { at: 201, by: 'Atlas' }); });
      expect(result.current.changed).toEqual({ at: 200, by: 'Atlas' });
      await act(async () => { await result.current.load('soul', { at: 301, by: null }); });
      expect(result.current.changed).toEqual({ at: 301, by: null });
      // The same text again is no change
      await act(async () => { await result.current.load('soul', { at: 400, by: 'Atlas' }); });
      expect(result.current.changed).toEqual({ at: 301, by: null });
    });
  });
});
