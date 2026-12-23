import { act, render, renderHook, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useOpenFiles } from './useOpenFiles';
import { getWorkspaceStorageKey } from '@/features/workspace/workspaceScope';

function createJsonResponse(data: unknown, init?: { ok?: boolean; status?: number }): Response {
  return {
    ok: init?.ok ?? true,
    status: init?.status ?? 200,
    json: async () => data,
  } as Response;
}

function createLocalStorageMock(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));

  return {
    store,
    mock: {
      getItem: vi.fn((key: string) => store.get(key) ?? null),
      setItem: vi.fn((key: string, value: string) => {
        store.set(key, value);
      }),
      removeItem: vi.fn((key: string) => {
        store.delete(key);
      }),
      clear: vi.fn(() => {
        store.clear();
      }),
    },
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error?: unknown) => void;

  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });

  return { promise, resolve, reject };
}

function getRequestUrl(input: RequestInfo | URL): URL {
  if (typeof input === 'string') return new URL(input, 'http://localhost');
  if (input instanceof URL) return new URL(input.toString(), 'http://localhost');
  return new URL(input.url, 'http://localhost');
}

interface OpenFilesRenderSnapshot {
  agentId: string;
  openFilePaths: string[];
  activeTab: string;
  loadingFilePaths: string[];
}

function OpenFilesRenderObserver({
  agentId,
  onRender,
}: {
  agentId: string;
  onRender: (
    snapshot: OpenFilesRenderSnapshot,
    api: ReturnType<typeof useOpenFiles>,
  ) => void;
}) {
  const api = useOpenFiles(agentId);

  onRender({
    agentId,
    openFilePaths: api.openFiles.map((file) => file.path),
    activeTab: api.activeTab,
    loadingFilePaths: api.openFiles.filter((file) => file.loading).map((file) => file.path),
  }, api);

  return null;
}

describe('useOpenFiles', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    global.fetch = vi.fn();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keeps the gateway source through an agent switch, failed save and overwrite', async () => {
    vi.stubGlobal('localStorage', createLocalStorageMock().mock);
    const writes: unknown[] = [];
    vi.mocked(fetch).mockImplementation(async (_url, init) => {
      if (init?.method !== 'PUT') return createJsonResponse({ ok: true, content: 'old', mtime: 23, remoteWorkspace: true });
      writes.push(JSON.parse(String(init.body)));
      return writes.length === 1
        ? createJsonResponse({ ok: false }, { ok: false, status: 409 })
        : createJsonResponse({ ok: true, mtime: 25, remoteWorkspace: true });
    });
    const { result, rerender } = renderHook(id => useOpenFiles(id), { initialProps: 'ops' });
    await act(async () => { await result.current.openFile('SOUL.md'); });
    act(() => result.current.updateContent('SOUL.md', 'mine'));
    rerender('main');
    await waitFor(() => expect(result.current.openFiles).toEqual([]));
    expect(result.current.hasAnyDirtyFiles).toBe(true);
    expect(result.current.hasDirtyFiles).toBe(false);
    rerender('ops');
    await waitFor(() => expect(result.current.openFiles[0]?.dirty).toBe(true));
    await act(async () => { await result.current.saveAllDirtyFiles(); });
    act(() => result.current.goOnFromDisk('SOUL.md', { content: 'theirs', mtime: 24, source: 'gateway' }));
    await act(async () => { await result.current.saveFile('SOUL.md'); });
    const target = { agentId: 'ops', source: 'gateway', path: 'SOUL.md', content: 'mine' };
    expect(writes).toEqual([{ ...target, expectedMtime: 23 }, { ...target, expectedMtime: 24 }]);
    expect(result.current.hasAnyDirtyFiles).toBe(false);
  });

  it('adopts canonical saved text without replacing an edit made during the write', async () => {
    vi.stubGlobal('localStorage', createLocalStorageMock().mock);
    const second = createDeferred<Response>();
    vi.mocked(fetch).mockResolvedValueOnce(createJsonResponse({ ok: true, content: 'old', mtime: 1, remoteWorkspace: true }))
      .mockResolvedValueOnce(createJsonResponse({ ok: true, content: 'Saved', mtime: 2 }))
      .mockReturnValueOnce(second.promise);
    const { result } = renderHook(() => useOpenFiles('main'));
    await act(async () => { await result.current.openFile('MEMORY.md'); });
    act(() => result.current.updateContent('MEMORY.md', 'Saved  '));
    await act(async () => { await result.current.saveFile('MEMORY.md'); });
    expect(result.current.openFiles[0]).toMatchObject({ content: 'Saved', savedContent: 'Saved', dirty: false });
    act(() => result.current.updateContent('MEMORY.md', 'Next  '));
    const saving = result.current.saveFile('MEMORY.md');
    act(() => result.current.updateContent('MEMORY.md', 'Newer'));
    await act(async () => {
      second.resolve(createJsonResponse({ ok: true, content: 'Next', mtime: 3 }));
      await saving;
    });
    expect(result.current.openFiles[0]).toMatchObject({ content: 'Newer', savedContent: 'Next', dirty: true });
  });

  it('keeps drafts and excludes the other agent’s tabs when opening during restore', async () => {
    vi.stubGlobal('localStorage', createLocalStorageMock().mock);
    const restored = createDeferred<Response>();
    const original = () => createJsonResponse({ ok: true, content: 'original', mtime: 1 });
    vi.mocked(fetch).mockImplementation(async () => original());
    const { result, rerender } = renderHook(id => useOpenFiles(id), { initialProps: 'ops' });
    await act(async () => { await result.current.openFile('draft.md'); });
    act(() => result.current.updateContent('draft.md', 'keep me'));
    rerender('main');
    await act(async () => { await result.current.openFile('main.md'); });
    vi.mocked(fetch).mockImplementationOnce(() => restored.promise);
    rerender('ops');
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
    await act(async () => { await result.current.openFile('other.md'); });
    expect(result.current.openFiles.map(file => file.path)).toEqual(['draft.md', 'other.md']);
    await act(async () => { restored.resolve(original()); });
    expect(result.current.getDirtyFilePaths()).toEqual(['draft.md']);
    expect(result.current.openFiles[0].content).toBe('keep me');
  });

  it('never evicts a dirty tab and resumes opening after saving the chosen tab', async () => {
    vi.stubGlobal('localStorage', createLocalStorageMock().mock);
    vi.mocked(fetch).mockImplementation(async () => createJsonResponse({ ok: true, content: 'old', mtime: 1 }));
    const { result } = renderHook(() => useOpenFiles('main'));
    for (let i = 0; i < 20; i++) {
      await act(async () => { await result.current.openFile(i + '.md'); });
      act(() => result.current.updateContent(i + '.md', 'draft ' + i));
    }
    await act(async () => { await result.current.openFile('new.md'); });
    expect(result.current.getDirtyFilePaths()).toHaveLength(20);
    act(() => result.current.tabLimitDialog!.onCancel());
    expect(result.current.openFiles[0].content).toBe('draft 0');
    await act(async () => { await result.current.openFile('new.md'); });
    act(() => result.current.tabLimitDialog!.onAlternate());
    expect(result.current.tabLimitDialog?.message).toContain('1.md');
    vi.mocked(fetch).mockResolvedValueOnce(createJsonResponse({ ok: false }, { ok: false, status: 500 }));
    await act(async () => { await result.current.tabLimitDialog!.onConfirm(); });
    expect(result.current.getDirtyFilePaths()).toHaveLength(20);
    // The first tab finishes a separate save while the operator chose the second.
    await act(async () => { await result.current.saveFile('0.md'); });
    await act(async () => { await result.current.tabLimitDialog!.onConfirm(); });
    await waitFor(() => expect(result.current.activeTab).toBe('new.md'));
    expect(result.current.openFiles).toHaveLength(20);
    expect(result.current.getDirtyFilePaths()).toHaveLength(18);
    expect(result.current.getDirtyFilePaths()).not.toContain('1.md');
    expect(result.current.openFiles[0].path).toBe('0.md');
    expect(result.current.openFiles.map(file => file.path)).not.toContain('1.md');
  });

  it('persists open tabs under agent-scoped keys', async () => {
    const { store, mock } = createLocalStorageMock();
    vi.stubGlobal('localStorage', mock);

    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/files/read' && url.searchParams.get('path') === 'main.md') {
        return createJsonResponse({ ok: true, content: '# main', mtime: 1 });
      }

      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result } = renderHook(() => useOpenFiles('main'));

    await act(async () => {
      await result.current.openFile('main.md');
    });

    await waitFor(() => {
      expect(result.current.openFiles.map((file) => file.path)).toEqual(['main.md']);
    });

    expect(store.get(getWorkspaceStorageKey('open-files', 'main'))).toBe(JSON.stringify(['main.md']));
    expect(store.get(getWorkspaceStorageKey('active-tab', 'main'))).toBe('main.md');
    expect(store.has('nerve-open-files')).toBe(false);
    expect(store.has('nerve-active-tab')).toBe(false);
  });

  it('keeps the status of a read the server refused on the tab, and clears it once the file reads', async () => {
    const { mock } = createLocalStorageMock();
    vi.stubGlobal('localStorage', mock);

    let tooLarge = true;
    vi.mocked(fetch).mockImplementation(async () => (
      tooLarge
        ? createJsonResponse({ ok: false, error: 'File too large (1536KB, max 1MB)' }, { ok: false, status: 413 })
        : createJsonResponse({ ok: true, content: 'now small', mtime: 2 })
    ));

    const { result } = renderHook(() => useOpenFiles('main'));

    await act(async () => {
      await result.current.openFile('out/run.jsonl');
    });

    expect(result.current.openFiles[0]).toMatchObject({
      path: 'out/run.jsonl',
      loading: false,
      error: 'File too large (1536KB, max 1MB)',
      errorStatus: 413,
    });

    tooLarge = false;
    await act(async () => {
      await result.current.reloadFile('out/run.jsonl');
    });

    expect(result.current.openFiles[0]).toMatchObject({ content: 'now small', error: undefined, errorStatus: undefined });
  });

  it('opens and restores video and audio tabs without reading them as text', async () => {
    const { mock } = createLocalStorageMock({
      [getWorkspaceStorageKey('open-files', 'main')]: JSON.stringify(['memo.m4a']),
    });
    vi.stubGlobal('localStorage', mock);

    const { result } = renderHook(() => useOpenFiles('main'));

    await waitFor(() => {
      expect(result.current.openFiles.map((file) => file.path)).toEqual(['memo.m4a']);
    });

    await act(async () => {
      await result.current.openFile('renders/demo.mp4');
    });

    expect(result.current.openFiles.map((file) => [file.path, file.loading, file.error])).toEqual([
      ['memo.m4a', false, undefined],
      ['renders/demo.mp4', false, undefined],
    ]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('restores each agent\'s tab set when the agent id changes', async () => {
    const { mock } = createLocalStorageMock({
      [getWorkspaceStorageKey('open-files', 'main')]: JSON.stringify(['main.md']),
      [getWorkspaceStorageKey('active-tab', 'main')]: 'main.md',
      [getWorkspaceStorageKey('open-files', 'research')]: JSON.stringify(['notes.md']),
      [getWorkspaceStorageKey('active-tab', 'research')]: 'notes.md',
    });
    vi.stubGlobal('localStorage', mock);

    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = getRequestUrl(input);
      if (url.pathname !== '/api/files/read') {
        return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
      }

      const path = url.searchParams.get('path');
      const agentId = url.searchParams.get('agentId') || 'main';

      if (path === 'main.md' && agentId === 'main') {
        return createJsonResponse({ ok: true, content: '# main', mtime: 11 });
      }

      if (path === 'notes.md' && agentId === 'research') {
        return createJsonResponse({ ok: true, content: '# research', mtime: 22 });
      }

      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result, rerender } = renderHook(
      ({ agentId }) => useOpenFiles(agentId),
      { initialProps: { agentId: 'main' } },
    );

    await waitFor(() => {
      expect(result.current.openFiles.map((file) => file.path)).toEqual(['main.md']);
      expect(result.current.activeTab).toBe('main.md');
    });

    rerender({ agentId: 'research' });

    await waitFor(() => {
      expect(result.current.openFiles.map((file) => file.path)).toEqual(['notes.md']);
      expect(result.current.activeTab).toBe('notes.md');
    });

    expect(result.current.openFiles.some((file) => file.path === 'main.md')).toBe(false);
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining('agentId=main'));
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining('agentId=research'));
  });

  it('does not restore, overwrite or open main files while the workspace is unknown', async () => {
    const { mock } = createLocalStorageMock({
      [getWorkspaceStorageKey('open-files', 'main')]: JSON.stringify(['secret.md']),
      [getWorkspaceStorageKey('active-tab', 'main')]: 'secret.md',
      [getWorkspaceStorageKey('open-files', 'ops')]: JSON.stringify(['ops.md']),
    });
    vi.stubGlobal('localStorage', mock);
    vi.mocked(fetch).mockResolvedValue(createJsonResponse({ ok: true, content: 'ops', mtime: 1 }));
    const { result, rerender } = renderHook((id: string) => useOpenFiles(id), { initialProps: '' });
    await act(async () => {
      result.current.setActiveTab('chat');
      await result.current.openFile('note.md');
      await result.current.reloadFile('note.md');
    });
    expect(result.current.activeTab).toBe('chat');
    expect(fetch).not.toHaveBeenCalled();
    expect(mock.getItem).not.toHaveBeenCalled();
    expect(mock.setItem).not.toHaveBeenCalled();

    rerender('ops');
    await waitFor(() => expect(result.current.openFiles.map(file => file.path)).toEqual(['ops.md']));
    expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/files/read?path=ops.md&agentId=ops');
  });

  it('hides the previous agent tabs on the first render after switching workspaces', async () => {
    const { mock } = createLocalStorageMock({
      [getWorkspaceStorageKey('open-files', 'main')]: JSON.stringify(['main.md']),
      [getWorkspaceStorageKey('active-tab', 'main')]: 'main.md',
      [getWorkspaceStorageKey('open-files', 'research')]: JSON.stringify(['notes.md']),
      [getWorkspaceStorageKey('active-tab', 'research')]: 'notes.md',
    });
    vi.stubGlobal('localStorage', mock);

    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = getRequestUrl(input);
      if (url.pathname !== '/api/files/read') {
        return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
      }

      const path = url.searchParams.get('path');
      const requestAgentId = url.searchParams.get('agentId') || 'main';

      if (path === 'main.md' && requestAgentId === 'main') {
        return createJsonResponse({ ok: true, content: '# main', mtime: 11 });
      }

      if (path === 'notes.md' && requestAgentId === 'research') {
        return createJsonResponse({ ok: true, content: '# research', mtime: 22 });
      }

      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const researchSnapshots: OpenFilesRenderSnapshot[] = [];
    let currentApi!: ReturnType<typeof useOpenFiles>;

    const { rerender } = render(createElement(OpenFilesRenderObserver, {
      agentId: 'main',
      onRender: (_, api) => {
        currentApi = api;
      },
    }));

    await waitFor(() => {
      expect(currentApi.openFiles.map((file) => file.path)).toEqual(['main.md']);
      expect(currentApi.activeTab).toBe('main.md');
    });

    rerender(createElement(OpenFilesRenderObserver, {
      agentId: 'research',
      onRender: (snapshot) => {
        researchSnapshots.push(snapshot);
      },
    }));

    expect(researchSnapshots[0]).toMatchObject({
      agentId: 'research',
      openFilePaths: [],
      activeTab: 'notes.md',
      loadingFilePaths: [],
    });

    await waitFor(() => {
      expect(researchSnapshots.at(-1)).toMatchObject({
        agentId: 'research',
        openFilePaths: ['notes.md'],
        activeTab: 'notes.md',
      });
    });
  });

  it('drops late file reads that resolve during the pre-effect switch window', async () => {
    const { mock } = createLocalStorageMock();
    vi.stubGlobal('localStorage', mock);

    const lateRead = createDeferred<Response>();
    const researchSnapshots: OpenFilesRenderSnapshot[] = [];
    let currentApi!: ReturnType<typeof useOpenFiles>;
    let resolveLateReadOnResearchRender = false;
    let resolvedLateRead = false;

    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = getRequestUrl(input);
      if (
        url.pathname === '/api/files/read'
        && url.searchParams.get('path') === 'late.md'
        && (url.searchParams.get('agentId') || 'main') === 'main'
      ) {
        return lateRead.promise;
      }

      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { rerender } = render(createElement(OpenFilesRenderObserver, {
      agentId: 'main',
      onRender: (snapshot, api) => {
        currentApi = api;
        if (snapshot.agentId === 'research') {
          researchSnapshots.push(snapshot);
          if (resolveLateReadOnResearchRender && !resolvedLateRead) {
            resolvedLateRead = true;
            lateRead.resolve(createJsonResponse({ ok: true, content: 'late main', mtime: 7 }));
          }
        }
      },
    }));

    act(() => {
      void currentApi.openFile('late.md');
    });

    await waitFor(() => {
      expect(currentApi.openFiles.map((file) => file.path)).toEqual(['late.md']);
      expect(currentApi.openFiles[0]?.loading).toBe(true);
    });

    resolveLateReadOnResearchRender = true;

    await act(async () => {
      rerender(createElement(OpenFilesRenderObserver, {
        agentId: 'research',
        onRender: (snapshot, api) => {
          currentApi = api;
          researchSnapshots.push(snapshot);
          if (resolveLateReadOnResearchRender && !resolvedLateRead) {
            resolvedLateRead = true;
            lateRead.resolve(createJsonResponse({ ok: true, content: 'late main', mtime: 7 }));
          }
        },
      }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(researchSnapshots[0]).toMatchObject({
      agentId: 'research',
      openFilePaths: [],
      activeTab: 'chat',
      loadingFilePaths: [],
    });
    expect(researchSnapshots.some((snapshot) => snapshot.openFilePaths.includes('late.md'))).toBe(false);
    expect(currentApi.openFiles).toEqual([]);
    expect(currentApi.activeTab).toBe('chat');
  });

  it('keeps a tab opened and edited during restore when the delayed restore commit lands', async () => {
    const { store, mock } = createLocalStorageMock({
      [getWorkspaceStorageKey('open-files', 'main')]: JSON.stringify(['restored.md']),
      [getWorkspaceStorageKey('active-tab', 'main')]: 'restored.md',
    });
    vi.stubGlobal('localStorage', mock);

    const restoredRead = createDeferred<Response>();

    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = getRequestUrl(input);
      if (url.pathname !== '/api/files/read') {
        return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
      }

      const path = url.searchParams.get('path');
      if (path === 'restored.md') {
        return restoredRead.promise;
      }

      if (path === 'manual.md') {
        return createJsonResponse({ ok: true, content: 'manual original', mtime: 2 });
      }

      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result } = renderHook(() => useOpenFiles('main'));

    expect(result.current.openFiles).toEqual([]);
    expect(result.current.activeTab).toBe('restored.md');

    await act(async () => {
      await result.current.openFile('manual.md');
    });

    await waitFor(() => {
      expect(result.current.openFiles).toHaveLength(1);
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'manual.md',
        content: 'manual original',
        savedContent: 'manual original',
        dirty: false,
        loading: false,
      });
      expect(result.current.activeTab).toBe('manual.md');
    });

    act(() => {
      result.current.updateContent('manual.md', 'manual dirty');
    });

    expect(result.current.hasDirtyFiles).toBe(true);
    expect(result.current.getDirtyFilePaths()).toEqual(['manual.md']);

    await act(async () => {
      restoredRead.resolve(createJsonResponse({ ok: true, content: 'restored original', mtime: 1 }));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(result.current.openFiles.map((file) => file.path)).toEqual(['restored.md', 'manual.md']);
      expect(result.current.openFiles.find((file) => file.path === 'restored.md')).toMatchObject({
        content: 'restored original',
        savedContent: 'restored original',
        dirty: false,
      });
      expect(result.current.openFiles.find((file) => file.path === 'manual.md')).toMatchObject({
        content: 'manual dirty',
        savedContent: 'manual original',
        dirty: true,
      });
      expect(result.current.activeTab).toBe('manual.md');
      expect(result.current.hasDirtyFiles).toBe(true);
      expect(result.current.getDirtyFilePaths()).toEqual(['manual.md']);
    });

    expect(store.get(getWorkspaceStorageKey('open-files', 'main'))).toBe(JSON.stringify(['restored.md', 'manual.md']));
    expect(store.get(getWorkspaceStorageKey('active-tab', 'main'))).toBe('manual.md');
  });

  it('reports dirty restored files through helper accessors while restore is still loading', async () => {
    const { mock } = createLocalStorageMock({
      [getWorkspaceStorageKey('open-files', 'main')]: JSON.stringify(['draft.md']),
      [getWorkspaceStorageKey('active-tab', 'main')]: 'draft.md',
      [getWorkspaceStorageKey('open-files', 'research')]: JSON.stringify(['notes.md']),
      [getWorkspaceStorageKey('active-tab', 'research')]: 'notes.md',
    });
    vi.stubGlobal('localStorage', mock);

    const mainRestoreRead = createDeferred<Response>();
    const readQueues = new Map<string, Array<Response | Promise<Response>>>([
      ['main', [
        createJsonResponse({ ok: true, content: 'main original', mtime: 11 }),
        mainRestoreRead.promise,
      ]],
      ['research', [
        createJsonResponse({ ok: true, content: 'research original', mtime: 22 }),
      ]],
    ]);

    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = getRequestUrl(input);

      if (url.pathname === '/api/files/read') {
        const agentId = url.searchParams.get('agentId') || 'main';
        const nextResponse = readQueues.get(agentId)?.shift();
        if (nextResponse) {
          return await nextResponse;
        }
      }

      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result, rerender } = renderHook(
      ({ agentId }) => useOpenFiles(agentId),
      { initialProps: { agentId: 'main' } },
    );

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'draft.md',
        content: 'main original',
        savedContent: 'main original',
        dirty: false,
      });
    });

    act(() => {
      result.current.updateContent('draft.md', 'main unsaved draft');
    });

    expect(result.current.hasDirtyFiles).toBe(true);
    expect(result.current.getDirtyFilePaths()).toEqual(['draft.md']);

    rerender({ agentId: 'research' });

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'notes.md',
        content: 'research original',
        dirty: false,
      });
    });

    rerender({ agentId: 'main' });

    await waitFor(() => {
      expect(result.current.openFiles).toEqual([]);
      expect(result.current.activeTab).toBe('draft.md');
    });

    expect(result.current.hasDirtyFiles).toBe(true);
    expect(result.current.getDirtyFilePaths()).toEqual(['draft.md']);

    await act(async () => {
      mainRestoreRead.resolve(createJsonResponse({ ok: true, content: 'main original', mtime: 11 }));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'draft.md',
        content: 'main unsaved draft',
        savedContent: 'main original',
        dirty: true,
      });
      expect(result.current.hasDirtyFiles).toBe(true);
      expect(result.current.getDirtyFilePaths()).toEqual(['draft.md']);
    });
  });

  it('saves dirty restored files through helper actions while restore is still loading', async () => {
    const { mock } = createLocalStorageMock({
      [getWorkspaceStorageKey('open-files', 'main')]: JSON.stringify(['draft.md']),
      [getWorkspaceStorageKey('active-tab', 'main')]: 'draft.md',
      [getWorkspaceStorageKey('open-files', 'research')]: JSON.stringify(['notes.md']),
      [getWorkspaceStorageKey('active-tab', 'research')]: 'notes.md',
    });
    vi.stubGlobal('localStorage', mock);

    const mainRestoreRead = createDeferred<Response>();
    const writeBodies: Array<{
      path: string;
      content: string;
      expectedMtime: number;
      agentId?: string;
    }> = [];
    const readQueues = new Map<string, Array<Response | Promise<Response>>>([
      ['main', [
        createJsonResponse({ ok: true, content: 'main original', mtime: 11 }),
        mainRestoreRead.promise,
        // The save lands while that restore read is out, so the restore reads again: the file as the save left it.
        createJsonResponse({ ok: true, content: 'main unsaved draft', mtime: 99 }),
      ]],
      ['research', [
        createJsonResponse({ ok: true, content: 'research original', mtime: 22 }),
      ]],
    ]);

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = getRequestUrl(input);

      if (url.pathname === '/api/files/read') {
        const agentId = url.searchParams.get('agentId') || 'main';
        const nextResponse = readQueues.get(agentId)?.shift();
        if (nextResponse) {
          return await nextResponse;
        }
      }

      if (url.pathname === '/api/files/write') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          path: string;
          content: string;
          expectedMtime: number;
          agentId?: string;
        };
        writeBodies.push(body);
        return createJsonResponse({ ok: true, mtime: 99 });
      }

      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result, rerender } = renderHook(
      ({ agentId }) => useOpenFiles(agentId),
      { initialProps: { agentId: 'main' } },
    );

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'draft.md',
        content: 'main original',
        savedContent: 'main original',
        dirty: false,
      });
    });

    act(() => {
      result.current.updateContent('draft.md', 'main unsaved draft');
    });

    rerender({ agentId: 'research' });

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'notes.md',
        content: 'research original',
        dirty: false,
      });
    });

    rerender({ agentId: 'main' });

    await waitFor(() => {
      expect(result.current.openFiles).toEqual([]);
      expect(result.current.activeTab).toBe('draft.md');
      expect(result.current.hasDirtyFiles).toBe(true);
      expect(result.current.getDirtyFilePaths()).toEqual(['draft.md']);
    });

    let saveAllResult!: { ok: boolean; failedPath?: string; conflict?: boolean };
    await act(async () => {
      saveAllResult = await result.current.saveAllDirtyFiles();
    });

    expect(saveAllResult).toEqual({ ok: true });
    expect(writeBodies).toEqual([{
      path: 'draft.md',
      content: 'main unsaved draft',
      expectedMtime: 11,
      source: 'local',
      agentId: 'main',
    }]);

    await waitFor(() => {
      expect(result.current.hasDirtyFiles).toBe(false);
      expect(result.current.getDirtyFilePaths()).toEqual([]);
    });

    await act(async () => {
      mainRestoreRead.resolve(createJsonResponse({ ok: true, content: 'main unsaved draft', mtime: 99 }));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'draft.md',
        content: 'main unsaved draft',
        savedContent: 'main unsaved draft',
        dirty: false,
        mtime: 99,
      });
      expect(result.current.hasDirtyFiles).toBe(false);
      expect(result.current.getDirtyFilePaths()).toEqual([]);
    });
  });

  it('discards dirty restored files without mutating the previous agent while restore is still loading', async () => {
    const { mock } = createLocalStorageMock({
      [getWorkspaceStorageKey('open-files', 'main')]: JSON.stringify(['draft.md']),
      [getWorkspaceStorageKey('active-tab', 'main')]: 'draft.md',
      [getWorkspaceStorageKey('open-files', 'research')]: JSON.stringify(['notes.md']),
      [getWorkspaceStorageKey('active-tab', 'research')]: 'notes.md',
    });
    vi.stubGlobal('localStorage', mock);

    const mainRestoreRead = createDeferred<Response>();
    const readQueues = new Map<string, Array<Response | Promise<Response>>>([
      ['main', [
        createJsonResponse({ ok: true, content: 'main original', mtime: 11 }),
        mainRestoreRead.promise,
        createJsonResponse({ ok: true, content: 'main original', mtime: 11 }),
      ]],
      ['research', [
        createJsonResponse({ ok: true, content: 'research original', mtime: 22 }),
      ]],
    ]);

    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = getRequestUrl(input);

      if (url.pathname === '/api/files/read') {
        const agentId = url.searchParams.get('agentId') || 'main';
        const nextResponse = readQueues.get(agentId)?.shift();
        if (nextResponse) {
          return await nextResponse;
        }
      }

      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result, rerender } = renderHook(
      ({ agentId }) => useOpenFiles(agentId),
      { initialProps: { agentId: 'main' } },
    );

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'draft.md',
        content: 'main original',
        savedContent: 'main original',
        dirty: false,
      });
    });

    act(() => {
      result.current.updateContent('draft.md', 'main unsaved draft');
    });

    rerender({ agentId: 'research' });

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'notes.md',
        content: 'research original',
        savedContent: 'research original',
        dirty: false,
      });
    });

    act(() => {
      result.current.updateContent('notes.md', 'research unsaved note');
    });

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'notes.md',
        content: 'research unsaved note',
        savedContent: 'research original',
        dirty: true,
      });
    });

    rerender({ agentId: 'main' });

    await waitFor(() => {
      expect(result.current.openFiles).toEqual([]);
      expect(result.current.activeTab).toBe('draft.md');
      expect(result.current.hasDirtyFiles).toBe(true);
      expect(result.current.getDirtyFilePaths()).toEqual(['draft.md']);
    });

    act(() => {
      result.current.discardAllDirtyFiles();
    });

    await waitFor(() => {
      expect(result.current.hasDirtyFiles).toBe(false);
      expect(result.current.getDirtyFilePaths()).toEqual([]);
    });

    rerender({ agentId: 'research' });

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'notes.md',
        content: 'research unsaved note',
        savedContent: 'research original',
        dirty: true,
      });
      expect(result.current.hasDirtyFiles).toBe(true);
      expect(result.current.getDirtyFilePaths()).toEqual(['notes.md']);
    });

    await act(async () => {
      mainRestoreRead.resolve(createJsonResponse({ ok: true, content: 'main original', mtime: 11 }));
      await Promise.resolve();
    });

    rerender({ agentId: 'main' });

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'draft.md',
        content: 'main original',
        savedContent: 'main original',
        dirty: false,
      });
      expect(result.current.hasDirtyFiles).toBe(false);
      expect(result.current.getDirtyFilePaths()).toEqual([]);
    });
  });

  it('keeps dirty restored files when the reread fails during switch-back restore', async () => {
    const { store, mock } = createLocalStorageMock({
      [getWorkspaceStorageKey('open-files', 'main')]: JSON.stringify(['draft.md']),
      [getWorkspaceStorageKey('active-tab', 'main')]: 'draft.md',
      [getWorkspaceStorageKey('open-files', 'research')]: JSON.stringify(['notes.md']),
      [getWorkspaceStorageKey('active-tab', 'research')]: 'notes.md',
    });
    vi.stubGlobal('localStorage', mock);

    const mainRestoreRead = createDeferred<Response>();
    const readQueues = new Map<string, Array<Response | Promise<Response>>>([
      ['main', [
        createJsonResponse({ ok: true, content: 'main original', mtime: 11 }),
        mainRestoreRead.promise,
      ]],
      ['research', [
        createJsonResponse({ ok: true, content: 'research original', mtime: 22 }),
      ]],
    ]);

    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/files/read') {
        const agentId = url.searchParams.get('agentId') || 'main';
        const nextResponse = readQueues.get(agentId)?.shift();
        if (nextResponse) {
          return await nextResponse;
        }
      }

      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result, rerender } = renderHook(
      ({ agentId }) => useOpenFiles(agentId),
      { initialProps: { agentId: 'main' } },
    );

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'draft.md',
        content: 'main original',
        savedContent: 'main original',
        dirty: false,
      });
    });

    act(() => {
      result.current.updateContent('draft.md', 'main unsaved draft');
    });

    rerender({ agentId: 'research' });

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'notes.md',
        content: 'research original',
        dirty: false,
      });
    });

    rerender({ agentId: 'main' });

    await waitFor(() => {
      expect(result.current.openFiles).toEqual([]);
      expect(result.current.activeTab).toBe('draft.md');
      expect(result.current.hasDirtyFiles).toBe(true);
      expect(result.current.getDirtyFilePaths()).toEqual(['draft.md']);
    });

    await act(async () => {
      mainRestoreRead.resolve(createJsonResponse(
        { ok: false, error: 'transient reread failure' },
        { ok: false, status: 500 },
      ));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'draft.md',
        content: 'main unsaved draft',
        savedContent: 'main original',
        dirty: true,
        loading: false,
      });
      expect(result.current.activeTab).toBe('draft.md');
      expect(result.current.hasDirtyFiles).toBe(true);
      expect(result.current.getDirtyFilePaths()).toEqual(['draft.md']);
    });

    expect(store.get(getWorkspaceStorageKey('open-files', 'main'))).toBe(JSON.stringify(['draft.md']));
    expect(store.get(getWorkspaceStorageKey('active-tab', 'main'))).toBe('draft.md');
  });

  it('preserves dirty file state for each agent when switching away and back', async () => {
    const { store, mock } = createLocalStorageMock({
      [getWorkspaceStorageKey('open-files', 'main')]: JSON.stringify(['draft.md']),
      [getWorkspaceStorageKey('active-tab', 'main')]: 'draft.md',
      [getWorkspaceStorageKey('open-files', 'research')]: JSON.stringify(['notes.md']),
      [getWorkspaceStorageKey('active-tab', 'research')]: 'notes.md',
    });
    vi.stubGlobal('localStorage', mock);

    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = getRequestUrl(input);
      if (url.pathname !== '/api/files/read') {
        return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
      }

      const path = url.searchParams.get('path');
      const agentId = url.searchParams.get('agentId') || 'main';

      if (path === 'draft.md' && agentId === 'main') {
        return createJsonResponse({ ok: true, content: 'main original', mtime: 11 });
      }

      if (path === 'notes.md' && agentId === 'research') {
        return createJsonResponse({ ok: true, content: 'research original', mtime: 22 });
      }

      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result, rerender } = renderHook(
      ({ agentId }) => useOpenFiles(agentId),
      { initialProps: { agentId: 'main' } },
    );

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'draft.md',
        content: 'main original',
        savedContent: 'main original',
        dirty: false,
      });
      expect(result.current.activeTab).toBe('draft.md');
    });

    act(() => {
      result.current.updateContent('draft.md', 'main unsaved draft');
    });

    expect(result.current.openFiles[0]).toMatchObject({
      path: 'draft.md',
      content: 'main unsaved draft',
      savedContent: 'main original',
      dirty: true,
    });
    expect(result.current.hasDirtyFiles).toBe(true);

    rerender({ agentId: 'research' });

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'notes.md',
        content: 'research original',
        savedContent: 'research original',
        dirty: false,
      });
      expect(result.current.activeTab).toBe('notes.md');
    });

    rerender({ agentId: 'main' });

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'draft.md',
        content: 'main unsaved draft',
        savedContent: 'main original',
        dirty: true,
      });
      expect(result.current.activeTab).toBe('draft.md');
      expect(result.current.hasDirtyFiles).toBe(true);
    });

    expect(store.get(getWorkspaceStorageKey('open-files', 'main'))).toBe(JSON.stringify(['draft.md']));
    expect(store.get(getWorkspaceStorageKey('active-tab', 'main'))).toBe('draft.md');
  });

  it('remaps late path changes against the originating agent after a switch', async () => {
    const { store, mock } = createLocalStorageMock({
      [getWorkspaceStorageKey('open-files', 'main')]: JSON.stringify(['docs/guide.md']),
      [getWorkspaceStorageKey('active-tab', 'main')]: 'docs/guide.md',
      [getWorkspaceStorageKey('open-files', 'research')]: JSON.stringify(['docs/guide.md']),
      [getWorkspaceStorageKey('active-tab', 'research')]: 'docs/guide.md',
    });
    vi.stubGlobal('localStorage', mock);

    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = getRequestUrl(input);
      if (url.pathname !== '/api/files/read') {
        return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
      }

      const path = url.searchParams.get('path');
      const agentId = url.searchParams.get('agentId') || 'main';

      if (path === 'docs/guide.md' && agentId === 'main') {
        return createJsonResponse({ ok: true, content: 'main original', mtime: 11 });
      }

      if (path === 'archive/guide.md' && agentId === 'main') {
        return createJsonResponse({ ok: true, content: 'main original', mtime: 11 });
      }

      if (path === 'docs/guide.md' && agentId === 'research') {
        return createJsonResponse({ ok: true, content: 'research original', mtime: 22 });
      }

      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result, rerender } = renderHook(
      ({ agentId }) => useOpenFiles(agentId),
      { initialProps: { agentId: 'main' } },
    );

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'docs/guide.md',
        content: 'main original',
        dirty: false,
      });
      expect(result.current.activeTab).toBe('docs/guide.md');
    });

    act(() => {
      result.current.updateContent('docs/guide.md', 'main draft');
    });

    const staleRemapOpenPaths = result.current.remapOpenPaths;

    rerender({ agentId: 'research' });

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'docs/guide.md',
        content: 'research original',
        dirty: false,
      });
      expect(result.current.activeTab).toBe('docs/guide.md');
    });

    act(() => {
      staleRemapOpenPaths('docs', 'archive', 'main');
    });

    expect(result.current.openFiles[0]?.path).toBe('docs/guide.md');
    expect(result.current.activeTab).toBe('docs/guide.md');
    expect(store.get(getWorkspaceStorageKey('open-files', 'research'))).toBe(JSON.stringify(['docs/guide.md']));
    expect(store.get(getWorkspaceStorageKey('active-tab', 'research'))).toBe('docs/guide.md');

    rerender({ agentId: 'main' });

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'archive/guide.md',
        content: 'main draft',
        savedContent: 'main original',
        dirty: true,
      });
      expect(result.current.activeTab).toBe('archive/guide.md');
    });

    expect(store.get(getWorkspaceStorageKey('open-files', 'main'))).toBe(JSON.stringify(['archive/guide.md']));
    expect(store.get(getWorkspaceStorageKey('active-tab', 'main'))).toBe('archive/guide.md');
  });

  it('closes late path changes against the originating agent after a switch', async () => {
    const { store, mock } = createLocalStorageMock({
      [getWorkspaceStorageKey('open-files', 'main')]: JSON.stringify(['docs/guide.md']),
      [getWorkspaceStorageKey('active-tab', 'main')]: 'docs/guide.md',
      [getWorkspaceStorageKey('open-files', 'research')]: JSON.stringify(['docs/guide.md']),
      [getWorkspaceStorageKey('active-tab', 'research')]: 'docs/guide.md',
    });
    vi.stubGlobal('localStorage', mock);

    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = getRequestUrl(input);
      if (url.pathname !== '/api/files/read') {
        return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
      }

      const path = url.searchParams.get('path');
      const agentId = url.searchParams.get('agentId') || 'main';

      if (path === 'docs/guide.md' && agentId === 'main') {
        return createJsonResponse({ ok: true, content: 'main original', mtime: 11 });
      }

      if (path === 'docs/guide.md' && agentId === 'research') {
        return createJsonResponse({ ok: true, content: 'research original', mtime: 22 });
      }

      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result, rerender } = renderHook(
      ({ agentId }) => useOpenFiles(agentId),
      { initialProps: { agentId: 'main' } },
    );

    await waitFor(() => {
      expect(result.current.openFiles.map((file) => file.path)).toEqual(['docs/guide.md']);
      expect(result.current.activeTab).toBe('docs/guide.md');
    });

    const staleCloseOpenPathsByPrefix = result.current.closeOpenPathsByPrefix;

    rerender({ agentId: 'research' });

    await waitFor(() => {
      expect(result.current.openFiles.map((file) => file.path)).toEqual(['docs/guide.md']);
      expect(result.current.activeTab).toBe('docs/guide.md');
    });

    act(() => {
      staleCloseOpenPathsByPrefix('docs', 'main');
    });

    expect(result.current.openFiles.map((file) => file.path)).toEqual(['docs/guide.md']);
    expect(result.current.activeTab).toBe('docs/guide.md');
    expect(store.get(getWorkspaceStorageKey('open-files', 'research'))).toBe(JSON.stringify(['docs/guide.md']));
    expect(store.get(getWorkspaceStorageKey('active-tab', 'research'))).toBe('docs/guide.md');

    rerender({ agentId: 'main' });

    await waitFor(() => {
      expect(result.current.openFiles).toEqual([]);
      expect(result.current.activeTab).toBe('chat');
    });

    expect(store.get(getWorkspaceStorageKey('open-files', 'main'))).toBe(JSON.stringify([]));
    expect(store.get(getWorkspaceStorageKey('active-tab', 'main'))).toBe('chat');
  });

  it('reports dirty files through helper accessors', async () => {
    const { mock } = createLocalStorageMock();
    vi.stubGlobal('localStorage', mock);

    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/files/read' && url.searchParams.get('path') === 'draft.md') {
        return createJsonResponse({ ok: true, content: 'original', mtime: 1 });
      }

      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result } = renderHook(() => useOpenFiles('main'));

    await act(async () => {
      await result.current.openFile('draft.md');
    });

    await waitFor(() => {
      expect(result.current.openFiles).toHaveLength(1);
    });

    act(() => {
      result.current.updateContent('draft.md', 'changed');
    });

    expect(result.current.hasDirtyFiles).toBe(true);
    expect(result.current.getDirtyFilePaths()).toEqual(['draft.md']);
  });

  it('saves all dirty files sequentially', async () => {
    const { mock } = createLocalStorageMock();
    vi.stubGlobal('localStorage', mock);

    const firstWrite = createDeferred<Response>();
    const writePaths: string[] = [];

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = getRequestUrl(input);

      if (url.pathname === '/api/files/read') {
        const path = url.searchParams.get('path');
        if (path === 'first.md') {
          return createJsonResponse({ ok: true, content: 'first original', mtime: 1 });
        }
        if (path === 'second.md') {
          return createJsonResponse({ ok: true, content: 'second original', mtime: 2 });
        }
      }

      if (url.pathname === '/api/files/write') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { path: string };
        writePaths.push(body.path);

        if (body.path === 'first.md') {
          return firstWrite.promise;
        }
        if (body.path === 'second.md') {
          return createJsonResponse({ ok: true, mtime: 22 });
        }
      }

      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result } = renderHook(() => useOpenFiles('main'));

    await act(async () => {
      await result.current.openFile('first.md');
      await result.current.openFile('second.md');
    });

    await waitFor(() => {
      expect(result.current.openFiles.map((file) => file.path)).toEqual(['first.md', 'second.md']);
    });

    act(() => {
      result.current.updateContent('first.md', 'first draft');
      result.current.updateContent('second.md', 'second draft');
    });

    let saveAllResult!: { ok: boolean; failedPath?: string; conflict?: boolean };
    act(() => {
      void result.current.saveAllDirtyFiles().then((value) => {
        saveAllResult = value;
      });
    });

    await waitFor(() => {
      expect(writePaths).toEqual(['first.md']);
    });

    await act(async () => {
      firstWrite.resolve(createJsonResponse({ ok: true, mtime: 11 }));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(writePaths).toEqual(['first.md', 'second.md']);
      expect(saveAllResult).toEqual({ ok: true });
    });
  });

  it('stops save-all on the first failure and returns the failed path', async () => {
    const { mock } = createLocalStorageMock();
    vi.stubGlobal('localStorage', mock);

    const writePaths: string[] = [];

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = getRequestUrl(input);

      if (url.pathname === '/api/files/read') {
        const path = url.searchParams.get('path');
        if (path === 'first.md') {
          return createJsonResponse({ ok: true, content: 'first original', mtime: 1 });
        }
        if (path === 'second.md') {
          return createJsonResponse({ ok: true, content: 'second original', mtime: 2 });
        }
      }

      if (url.pathname === '/api/files/write') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { path: string };
        writePaths.push(body.path);

        if (body.path === 'first.md') {
          return createJsonResponse({ ok: false, error: 'write failed' }, { ok: false, status: 500 });
        }
        if (body.path === 'second.md') {
          return createJsonResponse({ ok: true, mtime: 22 });
        }
      }

      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result } = renderHook(() => useOpenFiles('main'));

    await act(async () => {
      await result.current.openFile('first.md');
      await result.current.openFile('second.md');
    });

    act(() => {
      result.current.updateContent('first.md', 'first draft');
      result.current.updateContent('second.md', 'second draft');
    });

    let saveAllResult!: { ok: boolean; failedPath?: string; conflict?: boolean };
    await act(async () => {
      saveAllResult = await result.current.saveAllDirtyFiles();
    });

    expect(writePaths).toEqual(['first.md']);
    expect(saveAllResult).toEqual({ ok: false, failedPath: 'first.md', conflict: undefined });
  });

  it('keeps the edits and says why on the tab when a save the operator asked for fails for another reason', async () => {
    const { mock } = createLocalStorageMock();
    vi.stubGlobal('localStorage', mock);

    let writeAnswer: () => Promise<Response> = async () => createJsonResponse(
      { ok: false, error: 'Content too large (max 1MB)' },
      { ok: false, status: 413 },
    );
    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/files/read') {
        return createJsonResponse({ ok: true, content: 'original', mtime: 1 });
      }
      if (url.pathname === '/api/files/write') return writeAnswer();
      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result } = renderHook(() => useOpenFiles('main'));
    await act(async () => {
      await result.current.openFile('notes.md');
    });
    act(() => {
      result.current.updateContent('notes.md', 'draft');
    });

    let saveResult!: { ok: boolean; conflict?: boolean };
    await act(async () => {
      saveResult = await result.current.saveFile('notes.md', { reportFailure: true });
    });

    expect(saveResult.ok).toBe(false);
    expect(result.current.openFiles[0]).toMatchObject({
      content: 'draft',
      dirty: true,
      saveError: 'Content too large (max 1MB)',
    });

    // The next edit clears it; a save that cannot reach Nerve says so.
    act(() => {
      result.current.updateContent('notes.md', 'draft, shorter');
    });
    expect(result.current.openFiles[0].saveError).toBeUndefined();

    writeAnswer = async () => { throw new TypeError('Failed to fetch'); };
    await act(async () => {
      await result.current.saveFile('notes.md', { reportFailure: true });
    });
    expect(result.current.openFiles[0]).toMatchObject({ content: 'draft, shorter', saveError: 'Network error' });

    // Dismiss hides it, and a save that works clears it too.
    act(() => {
      result.current.dismissDiskChange('notes.md');
    });
    expect(result.current.openFiles[0].saveError).toBeUndefined();

    await act(async () => {
      await result.current.saveFile('notes.md', { reportFailure: true });
    });
    writeAnswer = async () => createJsonResponse({ ok: true, mtime: 5 });
    await act(async () => {
      await result.current.saveFile('notes.md', { reportFailure: true });
    });
    expect(result.current.openFiles[0]).toMatchObject({ dirty: false });
    expect(result.current.openFiles[0].saveError).toBeUndefined();
  });

  it('leaves the tab alone when a save from a dialog fails, since the dialog says so', async () => {
    const { mock } = createLocalStorageMock();
    vi.stubGlobal('localStorage', mock);

    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/files/read') {
        return createJsonResponse({ ok: true, content: 'original', mtime: 1 });
      }
      return createJsonResponse({ ok: false, error: 'Failed to write file' }, { ok: false, status: 500 });
    });

    const { result } = renderHook(() => useOpenFiles('main'));
    await act(async () => {
      await result.current.openFile('notes.md');
    });
    act(() => {
      result.current.updateContent('notes.md', 'draft');
    });
    await act(async () => {
      await result.current.saveFile('notes.md');
    });

    expect(result.current.openFiles[0]).toMatchObject({ content: 'draft', dirty: true });
    expect(result.current.openFiles[0].saveError).toBeUndefined();
  });

  it('returns conflict details from save-all when the first save hits a 409', async () => {
    const { mock } = createLocalStorageMock();
    vi.stubGlobal('localStorage', mock);

    const writePaths: string[] = [];

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = getRequestUrl(input);

      if (url.pathname === '/api/files/read') {
        const path = url.searchParams.get('path');
        if (path === 'first.md') {
          return createJsonResponse({ ok: true, content: 'first original', mtime: 1 });
        }
        if (path === 'second.md') {
          return createJsonResponse({ ok: true, content: 'second original', mtime: 2 });
        }
      }

      if (url.pathname === '/api/files/write') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { path: string };
        writePaths.push(body.path);

        if (body.path === 'first.md') {
          return createJsonResponse({ ok: false, error: 'File was modified since you loaded it' }, { ok: false, status: 409 });
        }
        if (body.path === 'second.md') {
          return createJsonResponse({ ok: true, mtime: 22 });
        }
      }

      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result } = renderHook(() => useOpenFiles('main'));

    await act(async () => {
      await result.current.openFile('first.md');
      await result.current.openFile('second.md');
    });

    act(() => {
      result.current.updateContent('first.md', 'first draft');
      result.current.updateContent('second.md', 'second draft');
    });

    let saveAllResult!: { ok: boolean; failedPath?: string; conflict?: boolean };
    await act(async () => {
      saveAllResult = await result.current.saveAllDirtyFiles();
    });

    expect(writePaths).toEqual(['first.md']);
    expect(saveAllResult).toEqual({ ok: false, failedPath: 'first.md', conflict: true });
  });

  it('keeps later edits dirty when a save resolves after more typing in the same workspace', async () => {
    const { mock } = createLocalStorageMock({
      [getWorkspaceStorageKey('open-files', 'main')]: JSON.stringify(['draft.md']),
      [getWorkspaceStorageKey('active-tab', 'main')]: 'draft.md',
    });
    vi.stubGlobal('localStorage', mock);

    const writeRequest = createDeferred<Response>();

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = getRequestUrl(input);

      if (url.pathname === '/api/files/read') {
        const path = url.searchParams.get('path');
        if (path === 'draft.md') {
          return createJsonResponse({ ok: true, content: 'main original', mtime: 11 });
        }
      }

      if (url.pathname === '/api/files/write') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          path: string;
          content: string;
          expectedMtime: number;
        };

        expect(body).toMatchObject({
          path: 'draft.md',
          content: 'main saved draft',
          expectedMtime: 11,
        });

        return writeRequest.promise;
      }

      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result } = renderHook(() => useOpenFiles('main'));

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'draft.md',
        content: 'main original',
        savedContent: 'main original',
        dirty: false,
        mtime: 11,
      });
    });

    act(() => {
      result.current.updateContent('draft.md', 'main saved draft');
    });

    let savePromise!: Promise<{ ok: boolean; conflict?: boolean }>;
    act(() => {
      savePromise = result.current.saveFile('draft.md');
    });

    act(() => {
      result.current.updateContent('draft.md', 'main later edit');
    });

    // A second save with the first save's old timestamp could arrive out of order.
    await expect(result.current.saveFile('draft.md')).resolves.toEqual({ ok: false });
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => getRequestUrl(url).pathname === '/api/files/write')).toHaveLength(1);

    await act(async () => {
      writeRequest.resolve(createJsonResponse({ ok: true, mtime: 99 }));
      await Promise.resolve();
    });

    await expect(savePromise).resolves.toEqual({ ok: true });

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'draft.md',
        content: 'main later edit',
        savedContent: 'main saved draft',
        dirty: true,
        mtime: 99,
      });
      expect(result.current.hasDirtyFiles).toBe(true);
      expect(result.current.getDirtyFilePaths()).toEqual(['draft.md']);
    });
  });

  it('preserves later unsaved edits after switching away before the save resolves', async () => {
    const { mock } = createLocalStorageMock({
      [getWorkspaceStorageKey('open-files', 'main')]: JSON.stringify(['draft.md']),
      [getWorkspaceStorageKey('active-tab', 'main')]: 'draft.md',
      [getWorkspaceStorageKey('open-files', 'research')]: JSON.stringify(['notes.md']),
      [getWorkspaceStorageKey('active-tab', 'research')]: 'notes.md',
    });
    vi.stubGlobal('localStorage', mock);

    const fileContentsByAgent = new Map<string, Map<string, { content: string; mtime: number }>>([
      ['main', new Map([['draft.md', { content: 'main original', mtime: 11 }]])],
      ['research', new Map([['notes.md', { content: 'research original', mtime: 22 }]])],
    ]);
    const writeRequest = createDeferred<Response>();

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = getRequestUrl(input);

      if (url.pathname === '/api/files/read') {
        const agentId = url.searchParams.get('agentId') || 'main';
        const path = url.searchParams.get('path') || '';
        const fileEntry = fileContentsByAgent.get(agentId)?.get(path);
        if (fileEntry) {
          return createJsonResponse({ ok: true, ...fileEntry });
        }
      }

      if (url.pathname === '/api/files/write') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          path: string;
          content: string;
          agentId?: string;
        };

        expect(body).toMatchObject({
          path: 'draft.md',
          content: 'main saved draft',
          agentId: 'main',
        });

        writeRequest.promise.then(() => {
          const agentId = body.agentId || 'main';
          fileContentsByAgent.get(agentId)?.set(body.path, { content: body.content, mtime: 99 });
        });
        return writeRequest.promise;
      }

      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result, rerender } = renderHook(
      ({ agentId }) => useOpenFiles(agentId),
      { initialProps: { agentId: 'main' } },
    );

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'draft.md',
        content: 'main original',
        savedContent: 'main original',
        dirty: false,
        mtime: 11,
      });
    });

    act(() => {
      result.current.updateContent('draft.md', 'main saved draft');
    });

    let savePromise!: Promise<{ ok: boolean; conflict?: boolean }>;
    act(() => {
      savePromise = result.current.saveFile('draft.md');
    });

    act(() => {
      result.current.updateContent('draft.md', 'main later edit');
    });

    rerender({ agentId: 'research' });

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'notes.md',
        content: 'research original',
        dirty: false,
      });
    });

    await act(async () => {
      writeRequest.resolve(createJsonResponse({ ok: true, mtime: 99 }));
      await Promise.resolve();
    });

    await expect(savePromise).resolves.toEqual({ ok: true });

    rerender({ agentId: 'main' });

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'draft.md',
        content: 'main later edit',
        savedContent: 'main saved draft',
        dirty: true,
        mtime: 99,
      });
      expect(result.current.hasDirtyFiles).toBe(true);
      expect(result.current.getDirtyFilePaths()).toEqual(['draft.md']);
    });
  });

  it('clears a saved file from the originating agent after switching away before save resolves', async () => {
    const { mock } = createLocalStorageMock({
      [getWorkspaceStorageKey('open-files', 'main')]: JSON.stringify(['draft.md']),
      [getWorkspaceStorageKey('active-tab', 'main')]: 'draft.md',
      [getWorkspaceStorageKey('open-files', 'research')]: JSON.stringify(['notes.md']),
      [getWorkspaceStorageKey('active-tab', 'research')]: 'notes.md',
    });
    vi.stubGlobal('localStorage', mock);

    const fileContentsByAgent = new Map<string, Map<string, { content: string; mtime: number }>>([
      ['main', new Map([['draft.md', { content: 'main original', mtime: 11 }]])],
      ['research', new Map([['notes.md', { content: 'research original', mtime: 22 }]])],
    ]);
    const writeRequest = createDeferred<Response>();

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = getRequestUrl(input);

      if (url.pathname === '/api/files/read') {
        const agentId = url.searchParams.get('agentId') || 'main';
        const path = url.searchParams.get('path') || '';
        const fileEntry = fileContentsByAgent.get(agentId)?.get(path);
        if (fileEntry) {
          return createJsonResponse({ ok: true, ...fileEntry });
        }
      }

      if (url.pathname === '/api/files/write') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          path: string;
          content: string;
          agentId?: string;
        };
        writeRequest.promise.then(() => {
          const agentId = body.agentId || 'main';
          fileContentsByAgent.get(agentId)?.set(body.path, { content: body.content, mtime: 99 });
        });
        return writeRequest.promise;
      }

      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result, rerender } = renderHook(
      ({ agentId }) => useOpenFiles(agentId),
      { initialProps: { agentId: 'main' } },
    );

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'draft.md',
        content: 'main original',
        savedContent: 'main original',
        dirty: false,
        mtime: 11,
      });
    });

    act(() => {
      result.current.updateContent('draft.md', 'main saved draft');
    });

    let savePromise!: Promise<{ ok: boolean; conflict?: boolean }>;
    act(() => {
      savePromise = result.current.saveFile('draft.md');
    });

    rerender({ agentId: 'research' });

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'notes.md',
        content: 'research original',
        dirty: false,
      });
    });

    writeRequest.resolve(createJsonResponse({ ok: true, mtime: 99 }));
    await expect(savePromise).resolves.toEqual({ ok: true });

    rerender({ agentId: 'main' });

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'draft.md',
        content: 'main saved draft',
        savedContent: 'main saved draft',
        dirty: false,
        mtime: 99,
      });
      expect(result.current.hasDirtyFiles).toBe(false);
    });
  });


  it('keeps own-save bounce-back suppressed after switching away and back before save resolves', async () => {
    const { mock } = createLocalStorageMock({
      [getWorkspaceStorageKey('open-files', 'main')]: JSON.stringify(['draft.md']),
      [getWorkspaceStorageKey('active-tab', 'main')]: 'draft.md',
      [getWorkspaceStorageKey('open-files', 'research')]: JSON.stringify(['notes.md']),
      [getWorkspaceStorageKey('active-tab', 'research')]: 'notes.md',
    });
    vi.stubGlobal('localStorage', mock);

    const fileContentsByAgent = new Map<string, Map<string, { content: string; mtime: number }>>([
      ['main', new Map([['draft.md', { content: 'main original', mtime: 11 }]])],
      ['research', new Map([['notes.md', { content: 'research original', mtime: 22 }]])],
    ]);
    const writeRequest = createDeferred<Response>();
    let pendingWriteBody: { path: string; content: string; agentId?: string } | null = null;

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = getRequestUrl(input);

      if (url.pathname === '/api/files/read') {
        const agentId = url.searchParams.get('agentId') || 'main';
        const path = url.searchParams.get('path') || '';
        const fileEntry = fileContentsByAgent.get(agentId)?.get(path);
        if (fileEntry) {
          return createJsonResponse({ ok: true, ...fileEntry });
        }
      }

      if (url.pathname === '/api/files/write') {
        pendingWriteBody = JSON.parse(String(init?.body ?? '{}')) as {
          path: string;
          content: string;
          agentId?: string;
        };
        return writeRequest.promise;
      }

      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result, rerender } = renderHook(
      ({ agentId }) => useOpenFiles(agentId),
      { initialProps: { agentId: 'main' } },
    );

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'draft.md',
        content: 'main original',
        savedContent: 'main original',
        dirty: false,
        mtime: 11,
      });
    });

    act(() => {
      result.current.updateContent('draft.md', 'main saved draft');
    });

    let savePromise!: Promise<{ ok: boolean; conflict?: boolean }>;
    act(() => {
      savePromise = result.current.saveFile('draft.md');
    });

    rerender({ agentId: 'research' });

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'notes.md',
        content: 'research original',
        dirty: false,
      });
    });

    rerender({ agentId: 'main' });

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'draft.md',
        content: 'main saved draft',
        savedContent: 'main original',
        dirty: true,
        mtime: 11,
      });
    });

    expect(pendingWriteBody).toMatchObject({
      path: 'draft.md',
      content: 'main saved draft',
      agentId: 'main',
    });

    fileContentsByAgent.get('main')?.set('draft.md', { content: 'main saved draft', mtime: 99 });

    await act(async () => {
      result.current.handleFileChanged('draft.md');
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.openFiles[0]).toMatchObject({
      path: 'draft.md',
      content: 'main saved draft',
      savedContent: 'main original',
      dirty: true,
      locked: false,
      mtime: 11,
    });

    await act(async () => {
      writeRequest.resolve(createJsonResponse({ ok: true, mtime: 99 }));
      await Promise.resolve();
    });

    await expect(savePromise).resolves.toEqual({ ok: true });

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'draft.md',
        content: 'main saved draft',
        savedContent: 'main saved draft',
        dirty: false,
        locked: false,
        mtime: 99,
      });
    });
  });

  it('does not resurrect dirty state when a restore overlaps a save that resolves after switching away and back', async () => {
    const { mock } = createLocalStorageMock({
      [getWorkspaceStorageKey('open-files', 'main')]: JSON.stringify(['draft.md']),
      [getWorkspaceStorageKey('active-tab', 'main')]: 'draft.md',
      [getWorkspaceStorageKey('open-files', 'research')]: JSON.stringify(['notes.md']),
      [getWorkspaceStorageKey('active-tab', 'research')]: 'notes.md',
    });
    vi.stubGlobal('localStorage', mock);

    const mainRestoreRead = createDeferred<Response>();
    const readQueues = new Map<string, Array<Response | Promise<Response>>>([
      ['main', [
        createJsonResponse({ ok: true, content: 'main original', mtime: 11 }),
        mainRestoreRead.promise,
        // The save lands while that restore read is out, so the restore reads again: the file as the save left it.
        createJsonResponse({ ok: true, content: 'main saved draft', mtime: 99 }),
      ]],
      ['research', [
        createJsonResponse({ ok: true, content: 'research original', mtime: 22 }),
      ]],
    ]);
    const writeRequest = createDeferred<Response>();

    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = getRequestUrl(input);

      if (url.pathname === '/api/files/read') {
        const agentId = url.searchParams.get('agentId') || 'main';
        const nextResponse = readQueues.get(agentId)?.shift();
        if (nextResponse) {
          return await nextResponse;
        }
      }

      if (url.pathname === '/api/files/write') {
        return writeRequest.promise;
      }

      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result, rerender } = renderHook(
      ({ agentId }) => useOpenFiles(agentId),
      { initialProps: { agentId: 'main' } },
    );

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'draft.md',
        content: 'main original',
        savedContent: 'main original',
        dirty: false,
        mtime: 11,
      });
    });

    act(() => {
      result.current.updateContent('draft.md', 'main saved draft');
    });

    let savePromise!: Promise<{ ok: boolean; conflict?: boolean }>;
    act(() => {
      savePromise = result.current.saveFile('draft.md');
    });

    rerender({ agentId: 'research' });

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'notes.md',
        content: 'research original',
        dirty: false,
      });
    });

    rerender({ agentId: 'main' });

    await waitFor(() => {
      expect(result.current.openFiles).toEqual([]);
      expect(result.current.activeTab).toBe('draft.md');
    });

    await act(async () => {
      writeRequest.resolve(createJsonResponse({ ok: true, mtime: 99 }));
      await Promise.resolve();
    });

    await expect(savePromise).resolves.toEqual({ ok: true });

    await act(async () => {
      mainRestoreRead.resolve(createJsonResponse({ ok: true, content: 'main saved draft', mtime: 99 }));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'draft.md',
        content: 'main saved draft',
        savedContent: 'main saved draft',
        dirty: false,
        mtime: 99,
      });
      expect(result.current.hasDirtyFiles).toBe(false);
    });
  });

  it('keeps discard-all coherent when switching away immediately afterwards', async () => {
    const { mock } = createLocalStorageMock({
      [getWorkspaceStorageKey('open-files', 'main')]: JSON.stringify(['draft.md']),
      [getWorkspaceStorageKey('active-tab', 'main')]: 'draft.md',
      [getWorkspaceStorageKey('open-files', 'research')]: JSON.stringify(['notes.md']),
      [getWorkspaceStorageKey('active-tab', 'research')]: 'notes.md',
    });
    vi.stubGlobal('localStorage', mock);

    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = getRequestUrl(input);
      if (url.pathname !== '/api/files/read') {
        return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
      }

      const path = url.searchParams.get('path');
      const agentId = url.searchParams.get('agentId') || 'main';

      if (path === 'draft.md' && agentId === 'main') {
        return createJsonResponse({ ok: true, content: 'main original', mtime: 11 });
      }

      if (path === 'notes.md' && agentId === 'research') {
        return createJsonResponse({ ok: true, content: 'research original', mtime: 22 });
      }

      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result, rerender } = renderHook(
      ({ agentId }) => useOpenFiles(agentId),
      { initialProps: { agentId: 'main' } },
    );

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'draft.md',
        content: 'main original',
        dirty: false,
      });
    });

    act(() => {
      result.current.updateContent('draft.md', 'main unsaved draft');
    });

    expect(result.current.hasDirtyFiles).toBe(true);

    act(() => {
      result.current.discardAllDirtyFiles();
      rerender({ agentId: 'research' });
    });

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'notes.md',
        content: 'research original',
        dirty: false,
      });
    });

    rerender({ agentId: 'main' });

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'draft.md',
        content: 'main original',
        savedContent: 'main original',
        dirty: false,
      });
      expect(result.current.hasDirtyFiles).toBe(false);
      expect(result.current.getDirtyFilePaths()).toEqual([]);
    });
  });

  it('discards the dirty files of a named agent after switching away from it, leaving the current agent alone', async () => {
    const { mock } = createLocalStorageMock({
      [getWorkspaceStorageKey('open-files', 'main')]: JSON.stringify(['draft.md']),
      [getWorkspaceStorageKey('active-tab', 'main')]: 'draft.md',
      [getWorkspaceStorageKey('open-files', 'research')]: JSON.stringify(['notes.md']),
      [getWorkspaceStorageKey('active-tab', 'research')]: 'notes.md',
    });
    vi.stubGlobal('localStorage', mock);

    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = getRequestUrl(input);
      const path = url.searchParams.get('path');
      const agentId = url.searchParams.get('agentId') || 'main';
      if (url.pathname === '/api/files/read' && path === 'draft.md' && agentId === 'main') {
        return createJsonResponse({ ok: true, content: 'main original', mtime: 11 });
      }
      if (url.pathname === '/api/files/read' && path === 'notes.md' && agentId === 'research') {
        return createJsonResponse({ ok: true, content: 'research original', mtime: 22 });
      }
      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result, rerender } = renderHook(
      ({ agentId }) => useOpenFiles(agentId),
      { initialProps: { agentId: 'main' } },
    );
    await waitFor(() => expect(result.current.openFiles[0]).toMatchObject({ path: 'draft.md', dirty: false }));
    act(() => {
      result.current.updateContent('draft.md', 'main unsaved draft');
    });

    rerender({ agentId: 'research' });
    await waitFor(() => expect(result.current.openFiles[0]).toMatchObject({ path: 'notes.md', content: 'research original' }));
    act(() => {
      result.current.updateContent('notes.md', 'research unsaved draft');
    });

    act(() => {
      result.current.discardDirtyFilesFor('main');
    });
    expect(result.current.openFiles[0]).toMatchObject({ path: 'notes.md', content: 'research unsaved draft', dirty: true });

    rerender({ agentId: 'main' });
    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({ path: 'draft.md', content: 'main original', dirty: false });
      expect(result.current.hasDirtyFiles).toBe(false);
    });
  });

  it('clears changedOnDisk and saveError banners when discarding dirty files', async () => {
    const { mock } = createLocalStorageMock({
      [getWorkspaceStorageKey('open-files', 'main')]: JSON.stringify(['draft.md']),
      [getWorkspaceStorageKey('active-tab', 'main')]: 'draft.md',
    });
    vi.stubGlobal('localStorage', mock);

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/files/read') {
        return createJsonResponse({ ok: true, content: 'original', mtime: 10 });
      }
      if (url.pathname === '/api/files/write' && init?.method === 'PUT') {
        return createJsonResponse({ ok: false, error: 'Disk full' }, { ok: false, status: 500 });
      }
      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result } = renderHook(() => useOpenFiles('main'));
    await waitFor(() => expect(result.current.openFiles[0]?.path).toBe('draft.md'));

    act(() => {
      result.current.updateContent('draft.md', 'edited');
    });
    act(() => {
      result.current.handleFileChanged('draft.md');
    });
    await act(async () => {
      await result.current.saveFile('draft.md', { reportFailure: true });
    });

    expect(result.current.openFiles[0]).toMatchObject({
      dirty: true,
      changedOnDisk: true,
      saveError: 'Disk full',
    });

    act(() => {
      result.current.discardDirtyFilesFor('main');
    });

    expect(result.current.openFiles[0]).toMatchObject({
      content: 'original',
      dirty: false,
      changedOnDisk: false,
      saveError: undefined,
    });
  });

  it('extends recent-save suppression on rapid back-to-back saves without locking the tab', async () => {
    const { mock } = createLocalStorageMock({
      [getWorkspaceStorageKey('open-files', 'main')]: JSON.stringify(['notes.md']),
      [getWorkspaceStorageKey('active-tab', 'main')]: 'notes.md',
    });
    vi.stubGlobal('localStorage', mock);

    let now = 10_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    let mtime = 10;
    let readCalls = 0;

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/files/read') {
        readCalls += 1;
        return createJsonResponse({ ok: true, content: 'v0', mtime });
      }
      if (url.pathname === '/api/files/write' && init?.method === 'PUT') {
        mtime += 1;
        return createJsonResponse({ ok: true, mtime });
      }
      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    try {
      const { result } = renderHook(() => useOpenFiles('main'));
      await waitFor(() => expect(result.current.openFiles[0]?.path).toBe('notes.md'));
      expect(readCalls).toBe(1);

      act(() => {
        result.current.updateContent('notes.md', 'v1');
      });
      await act(async () => {
        await result.current.saveFile('notes.md');
      });

      now += 1_800;
      act(() => {
        result.current.updateContent('notes.md', 'v2');
      });
      await act(async () => {
        await result.current.saveFile('notes.md');
      });

      now += 500;
      act(() => {
        result.current.handleFileChanged('notes.md');
      });

      expect(result.current.openFiles[0]?.locked).toBeFalsy();
      expect(readCalls).toBe(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('keeps recent save suppression scoped when two agents share the same relative path', async () => {
    const { mock } = createLocalStorageMock({
      [getWorkspaceStorageKey('open-files', 'main')]: JSON.stringify(['shared.md']),
      [getWorkspaceStorageKey('active-tab', 'main')]: 'shared.md',
      [getWorkspaceStorageKey('open-files', 'research')]: JSON.stringify(['shared.md']),
      [getWorkspaceStorageKey('active-tab', 'research')]: 'shared.md',
    });
    vi.stubGlobal('localStorage', mock);

    const fileContentsByAgent = new Map<string, Map<string, { content: string; mtime: number }>>([
      ['main', new Map([['shared.md', { content: 'main original', mtime: 11 }]])],
      ['research', new Map([['shared.md', { content: 'research original', mtime: 22 }]])],
    ]);
    const mainWrite = createDeferred<Response>();

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = getRequestUrl(input);

      if (url.pathname === '/api/files/read') {
        const agentId = url.searchParams.get('agentId') || 'main';
        const path = url.searchParams.get('path') || '';
        const fileEntry = fileContentsByAgent.get(agentId)?.get(path);
        if (fileEntry) {
          return createJsonResponse({ ok: true, ...fileEntry });
        }
      }

      if (url.pathname === '/api/files/write') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          path: string;
          content: string;
          agentId?: string;
        };

        if (body.agentId === 'main') {
          mainWrite.promise.then(() => {
            fileContentsByAgent.get('main')?.set(body.path, { content: body.content, mtime: 99 });
          });
          return mainWrite.promise;
        }
      }

      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result, rerender } = renderHook(
      ({ agentId }) => useOpenFiles(agentId),
      { initialProps: { agentId: 'main' } },
    );

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'shared.md',
        content: 'main original',
        dirty: false,
      });
    });

    act(() => {
      result.current.updateContent('shared.md', 'main saved draft');
    });

    let mainSavePromise!: Promise<{ ok: boolean; conflict?: boolean }>;
    act(() => {
      mainSavePromise = result.current.saveFile('shared.md');
    });

    rerender({ agentId: 'research' });

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'shared.md',
        content: 'research original',
        dirty: false,
      });
    });

    fileContentsByAgent.get('research')?.set('shared.md', {
      content: 'research changed on disk',
      mtime: 33,
    });

    await act(async () => {
      mainWrite.resolve(createJsonResponse({ ok: true, mtime: 99 }));
      await Promise.resolve();
    });

    await expect(mainSavePromise).resolves.toEqual({ ok: true });

    act(() => {
      result.current.handleFileChanged('shared.md');
    });

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'shared.md',
        content: 'research changed on disk',
        savedContent: 'research changed on disk',
        dirty: false,
        mtime: 33,
      });
    });
  });

  it('ignores file.changed events explicitly targeted at a different agent after a workspace switch', async () => {
    const { mock } = createLocalStorageMock({
      [getWorkspaceStorageKey('open-files', 'main')]: JSON.stringify(['shared.md']),
      [getWorkspaceStorageKey('active-tab', 'main')]: 'shared.md',
      [getWorkspaceStorageKey('open-files', 'research')]: JSON.stringify(['shared.md']),
      [getWorkspaceStorageKey('active-tab', 'research')]: 'shared.md',
    });
    vi.stubGlobal('localStorage', mock);

    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = getRequestUrl(input);

      if (url.pathname === '/api/files/read') {
        const agentId = url.searchParams.get('agentId') || 'main';
        const path = url.searchParams.get('path') || '';

        if (path === 'shared.md' && agentId === 'main') {
          return createJsonResponse({ ok: true, content: 'main original', mtime: 11 });
        }

        if (path === 'shared.md' && agentId === 'research') {
          return createJsonResponse({ ok: true, content: 'research original', mtime: 22 });
        }
      }

      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result, rerender } = renderHook(
      ({ agentId }) => useOpenFiles(agentId),
      { initialProps: { agentId: 'main' } },
    );

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'shared.md',
        content: 'main original',
        dirty: false,
      });
    });

    rerender({ agentId: 'research' });

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'shared.md',
        content: 'research original',
        dirty: false,
        locked: false,
      });
    });

    const fetchMock = vi.mocked(fetch);
    fetchMock.mockClear();

    await act(async () => {
      (result.current.handleFileChanged as unknown as (path: string, targetAgentId?: string) => void)('shared.md', 'main');
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.current.openFiles[0]).toMatchObject({
      path: 'shared.md',
      content: 'research original',
      savedContent: 'research original',
      dirty: false,
      locked: false,
      mtime: 22,
    });
  });

  it('keeps in-flight save suppression scoped when two agents save the same relative path', async () => {
    const { mock } = createLocalStorageMock({
      [getWorkspaceStorageKey('open-files', 'main')]: JSON.stringify(['shared.md']),
      [getWorkspaceStorageKey('active-tab', 'main')]: 'shared.md',
      [getWorkspaceStorageKey('open-files', 'research')]: JSON.stringify(['shared.md']),
      [getWorkspaceStorageKey('active-tab', 'research')]: 'shared.md',
    });
    vi.stubGlobal('localStorage', mock);

    const fileContentsByAgent = new Map<string, Map<string, { content: string; mtime: number }>>([
      ['main', new Map([['shared.md', { content: 'main original', mtime: 11 }]])],
      ['research', new Map([['shared.md', { content: 'research original', mtime: 22 }]])],
    ]);
    const mainWrite = createDeferred<Response>();
    const researchWrite = createDeferred<Response>();

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = getRequestUrl(input);

      if (url.pathname === '/api/files/read') {
        const agentId = url.searchParams.get('agentId') || 'main';
        const path = url.searchParams.get('path') || '';
        const fileEntry = fileContentsByAgent.get(agentId)?.get(path);
        if (fileEntry) {
          return createJsonResponse({ ok: true, ...fileEntry });
        }
      }

      if (url.pathname === '/api/files/write') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          path: string;
          content: string;
          agentId?: string;
        };

        if (body.agentId === 'main') {
          return mainWrite.promise;
        }

        if (body.agentId === 'research') {
          researchWrite.promise.then(() => {
            fileContentsByAgent.get('research')?.set(body.path, { content: body.content, mtime: 44 });
          });
          return researchWrite.promise;
        }
      }

      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result, rerender } = renderHook(
      ({ agentId }) => useOpenFiles(agentId),
      { initialProps: { agentId: 'main' } },
    );

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'shared.md',
        content: 'main original',
      });
    });

    act(() => {
      result.current.updateContent('shared.md', 'main draft');
    });

    let mainSavePromise!: Promise<{ ok: boolean; conflict?: boolean }>;
    act(() => {
      mainSavePromise = result.current.saveFile('shared.md');
    });

    rerender({ agentId: 'research' });

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'shared.md',
        content: 'research original',
        dirty: false,
      });
    });

    act(() => {
      result.current.updateContent('shared.md', 'research draft');
    });

    let researchSavePromise!: Promise<{ ok: boolean; conflict?: boolean }>;
    act(() => {
      researchSavePromise = result.current.saveFile('shared.md');
    });

    await act(async () => {
      mainWrite.resolve(createJsonResponse(
        { ok: false, error: 'write failed' },
        { ok: false, status: 500 },
      ));
      await Promise.resolve();
    });

    await expect(mainSavePromise).resolves.toEqual({ ok: false });

    act(() => {
      result.current.handleFileChanged('shared.md');
    });

    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current.openFiles[0]).toMatchObject({
      path: 'shared.md',
      content: 'research draft',
      savedContent: 'research original',
      dirty: true,
      locked: false,
    });

    await act(async () => {
      researchWrite.resolve(createJsonResponse({ ok: true, mtime: 44 }));
      await Promise.resolve();
    });

    await expect(researchSavePromise).resolves.toEqual({ ok: true });
  });

  it('keeps unlock timers scoped when late reloads resolve after switching agents with the same relative path', async () => {
    const { mock } = createLocalStorageMock({
      [getWorkspaceStorageKey('open-files', 'main')]: JSON.stringify(['shared.md']),
      [getWorkspaceStorageKey('active-tab', 'main')]: 'shared.md',
      [getWorkspaceStorageKey('open-files', 'research')]: JSON.stringify(['shared.md']),
      [getWorkspaceStorageKey('active-tab', 'research')]: 'shared.md',
    });
    vi.stubGlobal('localStorage', mock);

    const mainReload = createDeferred<Response>();
    const readQueues = new Map<string, Array<Response | Promise<Response>>>([
      ['main', [
        createJsonResponse({ ok: true, content: 'main original', mtime: 11 }),
        mainReload.promise,
      ]],
      ['research', [
        createJsonResponse({ ok: true, content: 'research original', mtime: 22 }),
        createJsonResponse({ ok: true, content: 'research changed on disk', mtime: 23 }),
      ]],
    ]);

    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = getRequestUrl(input);

      if (url.pathname === '/api/files/read') {
        const agentId = url.searchParams.get('agentId') || 'main';
        const nextResponse = readQueues.get(agentId)?.shift();
        if (nextResponse) {
          return await nextResponse;
        }
      }

      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result, rerender } = renderHook(
      ({ agentId }) => useOpenFiles(agentId),
      { initialProps: { agentId: 'main' } },
    );

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'shared.md',
        content: 'main original',
      });
    });

    act(() => {
      result.current.handleFileChanged('shared.md');
    });

    rerender({ agentId: 'research' });

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'shared.md',
        content: 'research original',
        dirty: false,
      });
    });

    vi.useFakeTimers();
    try {
      await act(async () => {
        result.current.handleFileChanged('shared.md');
        await Promise.resolve();
      });

      expect(result.current.openFiles[0]).toMatchObject({
        path: 'shared.md',
        content: 'research changed on disk',
        savedContent: 'research changed on disk',
        locked: true,
        dirty: false,
        mtime: 23,
      });

      act(() => {
        vi.advanceTimersByTime(1000);
      });

      await act(async () => {
        mainReload.resolve(createJsonResponse({ ok: true, content: 'main reloaded', mtime: 12 }));
        await Promise.resolve();
      });

      act(() => {
        vi.advanceTimersByTime(4000);
      });

      expect(result.current.openFiles[0]?.locked).toBe(false);
    } finally {
      vi.runOnlyPendingTimers();
      vi.useRealTimers();
    }
  });

  it('ignores stale reloads when a newer read for the same agent and path already completed', async () => {
    const { mock } = createLocalStorageMock({
      [getWorkspaceStorageKey('open-files', 'main')]: JSON.stringify(['draft.md']),
      [getWorkspaceStorageKey('active-tab', 'main')]: 'draft.md',
    });
    vi.stubGlobal('localStorage', mock);

    const olderReload = createDeferred<Response>();
    const readQueue: Array<Response | Promise<Response>> = [
      createJsonResponse({ ok: true, content: 'initial', mtime: 1 }),
      olderReload.promise,
      createJsonResponse({ ok: true, content: 'fresh', mtime: 3 }),
    ];

    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/files/read' && url.searchParams.get('path') === 'draft.md') {
        const next = readQueue.shift();
        if (next) return await next;
      }

      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result } = renderHook(() => useOpenFiles('main'));

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'draft.md',
        content: 'initial',
        savedContent: 'initial',
        dirty: false,
        mtime: 1,
      });
    });

    act(() => {
      void result.current.reloadFile('draft.md');
      void result.current.reloadFile('draft.md');
    });

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'draft.md',
        content: 'fresh',
        savedContent: 'fresh',
        dirty: false,
        mtime: 3,
      });
    });

    await act(async () => {
      olderReload.resolve(createJsonResponse({ ok: true, content: 'stale', mtime: 2 }));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'draft.md',
        content: 'fresh',
        savedContent: 'fresh',
        dirty: false,
        mtime: 3,
      });
    });
  });

  it('applies close-path updates to the state owner while a switch-back restore is still loading', async () => {
    const { store, mock } = createLocalStorageMock({
      [getWorkspaceStorageKey('open-files', 'main')]: JSON.stringify(['docs/main.md']),
      [getWorkspaceStorageKey('active-tab', 'main')]: 'docs/main.md',
      [getWorkspaceStorageKey('open-files', 'research')]: JSON.stringify(['notes.md']),
      [getWorkspaceStorageKey('active-tab', 'research')]: 'notes.md',
    });
    vi.stubGlobal('localStorage', mock);

    const mainSwitchBackRestore = createDeferred<Response>();
    const readQueues = new Map<string, Array<Response | Promise<Response>>>([
      ['main', [
        createJsonResponse({ ok: true, content: 'main original', mtime: 11 }),
        mainSwitchBackRestore.promise,
      ]],
      ['research', [
        createJsonResponse({ ok: true, content: 'research original', mtime: 22 }),
      ]],
    ]);

    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/files/read') {
        const agentId = url.searchParams.get('agentId') || 'main';
        const next = readQueues.get(agentId)?.shift();
        if (next) {
          return await next;
        }
      }

      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result, rerender } = renderHook(
      ({ agentId }) => useOpenFiles(agentId),
      { initialProps: { agentId: 'main' } },
    );

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'docs/main.md',
        content: 'main original',
        savedContent: 'main original',
        dirty: false,
      });
      expect(result.current.activeTab).toBe('docs/main.md');
    });

    rerender({ agentId: 'research' });

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'notes.md',
        content: 'research original',
        savedContent: 'research original',
        dirty: false,
      });
      expect(result.current.activeTab).toBe('notes.md');
    });

    rerender({ agentId: 'main' });

    await waitFor(() => {
      expect(result.current.openFiles).toEqual([]);
      expect(result.current.activeTab).toBe('docs/main.md');
    });

    act(() => {
      result.current.closeOpenPathsByPrefix('docs', 'main');
    });

    await act(async () => {
      mainSwitchBackRestore.resolve(createJsonResponse({ ok: true, content: 'main original', mtime: 11 }));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(result.current.openFiles).toEqual([]);
      expect(result.current.activeTab).toBe('chat');
      expect(result.current.hasDirtyFiles).toBe(false);
      expect(result.current.getDirtyFilePaths()).toEqual([]);
    });

    expect(store.get(getWorkspaceStorageKey('open-files', 'main'))).toBe(JSON.stringify([]));
    expect(store.get(getWorkspaceStorageKey('active-tab', 'main'))).toBe('chat');
  });

  it('discards dirty files back to their saved content', async () => {
    const { mock } = createLocalStorageMock();
    vi.stubGlobal('localStorage', mock);

    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/files/read' && url.searchParams.get('path') === 'draft.md') {
        return createJsonResponse({ ok: true, content: 'original', mtime: 1 });
      }

      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result } = renderHook(() => useOpenFiles('main'));

    await act(async () => {
      await result.current.openFile('draft.md');
    });

    await waitFor(() => {
      expect(result.current.openFiles[0]?.content).toBe('original');
    });

    act(() => {
      result.current.updateContent('draft.md', 'changed');
    });

    act(() => {
      result.current.discardAllDirtyFiles();
    });

    expect(result.current.hasDirtyFiles).toBe(false);
    expect(result.current.getDirtyFilePaths()).toEqual([]);
    expect(result.current.openFiles[0]).toMatchObject({
      path: 'draft.md',
      content: 'original',
      savedContent: 'original',
      dirty: false,
    });
  });

  it('keeps unsaved edits when the open file changes on disk, and flags the tab instead', async () => {
    const { mock } = createLocalStorageMock();
    vi.stubGlobal('localStorage', mock);

    const readPaths: string[] = [];
    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/files/read' && url.searchParams.get('path') === 'MEMORY.md') {
        readPaths.push('MEMORY.md');
        return createJsonResponse({ ok: true, content: 'agent version', mtime: readPaths.length });
      }

      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result } = renderHook(() => useOpenFiles('main'));

    await act(async () => {
      await result.current.openFile('MEMORY.md');
    });

    act(() => {
      result.current.updateContent('MEMORY.md', 'my unsaved notes');
    });

    await act(async () => {
      result.current.handleFileChanged('MEMORY.md');
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(readPaths).toEqual(['MEMORY.md']);
    expect(result.current.openFiles[0]).toMatchObject({
      path: 'MEMORY.md',
      content: 'my unsaved notes',
      savedContent: 'agent version',
      dirty: true,
      locked: false,
      mtime: 1,
      changedOnDisk: true,
    });
    expect(result.current.getDirtyFilePaths()).toEqual(['MEMORY.md']);
  });

  it('keeps an edit made while a disk reload is in flight', async () => {
    const { mock } = createLocalStorageMock();
    vi.stubGlobal('localStorage', mock);

    const reload = createDeferred<Response>();
    const readQueue: Array<Response | Promise<Response>> = [
      createJsonResponse({ ok: true, content: 'original', mtime: 1 }),
      reload.promise,
    ];
    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/files/read' && url.searchParams.get('path') === 'notes.md') {
        const next = readQueue.shift();
        if (next) return await next;
      }

      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result } = renderHook(() => useOpenFiles('main'));

    await act(async () => {
      await result.current.openFile('notes.md');
    });

    act(() => {
      result.current.handleFileChanged('notes.md');
    });

    act(() => {
      result.current.updateContent('notes.md', 'typed during the reload');
    });

    await act(async () => {
      reload.resolve(createJsonResponse({ ok: true, content: 'agent version', mtime: 2 }));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        content: 'typed during the reload',
        savedContent: 'original',
        dirty: true,
        locked: false,
        mtime: 1,
        changedOnDisk: true,
      });
    });
  });

  it('saves over the disk version when the operator keeps their edits after a conflict', async () => {
    const { mock } = createLocalStorageMock();
    vi.stubGlobal('localStorage', mock);

    const writes: Array<{ content: string; expectedMtime?: number | null }> = [];
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/files/read' && url.searchParams.get('path') === 'notes.md') {
        return createJsonResponse({ ok: true, content: 'original', mtime: 1 });
      }

      if (url.pathname === '/api/files/write') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { content: string; expectedMtime?: number };
        writes.push({ content: body.content, expectedMtime: body.expectedMtime });
        if (body.expectedMtime === 1) {
          return createJsonResponse(
            { ok: false, error: 'File was modified since you loaded it', currentMtime: 7 },
            { ok: false, status: 409 },
          );
        }
        return createJsonResponse({ ok: true, mtime: 8 });
      }

      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result } = renderHook(() => useOpenFiles('main'));

    await act(async () => {
      await result.current.openFile('notes.md');
    });

    act(() => {
      result.current.updateContent('notes.md', 'mine');
    });

    let plainSave!: { ok: boolean; conflict?: boolean };
    await act(async () => {
      plainSave = await result.current.saveFile('notes.md');
    });

    expect(plainSave).toEqual({ ok: false, conflict: true });
    expect(result.current.openFiles[0]).toMatchObject({ dirty: true, mtime: 1, changedOnDisk: true });

    // Keep mine closes the notice and writes nothing yet; the next save goes over the version it was about
    act(() => { result.current.goOnFromDisk('notes.md', { content: 'agent version', mtime: 7 }); });
    expect(result.current.openFiles[0]).toMatchObject({ content: 'mine', savedContent: 'agent version', dirty: true, mtime: 7, changedOnDisk: false });
    expect(writes).toHaveLength(1);

    let overwrite!: { ok: boolean; conflict?: boolean };
    await act(async () => {
      overwrite = await result.current.saveFile('notes.md');
    });

    expect(overwrite).toEqual({ ok: true });
    expect(writes).toEqual([
      { content: 'mine', expectedMtime: 1 },
      { content: 'mine', expectedMtime: 7 },
    ]);
    expect(result.current.openFiles[0]).toMatchObject({
      content: 'mine',
      savedContent: 'mine',
      dirty: false,
      mtime: 8,
      changedOnDisk: false,
    });
    expect(result.current.hasDirtyFiles).toBe(false);
  });

  it('keeps the line ends of a Windows file, and does not call it changed when it opens', async () => {
    const { mock } = createLocalStorageMock();
    vi.stubGlobal('localStorage', mock);
    vi.mocked(fetch).mockResolvedValue(createJsonResponse({ ok: true, content: 'one\r\ntwo\r\n', mtime: 1 }));
    const { result } = renderHook(() => useOpenFiles('main'));
    await act(async () => { await result.current.openFile('notes.md'); });
    // An editor hands its text back with plain line ends
    act(() => { result.current.updateContent('notes.md', 'one\ntwo\n'); });
    expect(result.current.openFiles[0].dirty).toBe(false);
    act(() => { result.current.updateContent('notes.md', 'one\n2\n'); });
    expect(result.current.openFiles[0]).toMatchObject({ content: 'one\r\n2\r\n', dirty: true });
  });

  it('counts every change it notices under unsaved edits, and goes on with both changes in the tab', async () => {
    const { mock } = createLocalStorageMock();
    vi.stubGlobal('localStorage', mock);
    vi.mocked(fetch).mockResolvedValue(createJsonResponse({ ok: true, content: 'one\ntwo\n', mtime: 1 }));
    const { result } = renderHook(() => useOpenFiles('main'));
    await act(async () => { await result.current.openFile('notes.md'); });
    act(() => { result.current.updateContent('notes.md', 'one\n2\n'); });
    act(() => { result.current.handleFileChanged('notes.md', 'main'); });
    act(() => { result.current.handleFileChanged('notes.md', 'main'); });
    expect(result.current.openFiles[0]).toMatchObject({ changedOnDisk: true, diskChanges: 2, changedAtSave: false });
    act(() => { result.current.goOnFromDisk('notes.md', { content: '1\ntwo\n', mtime: 3 }, '1\n2\n'); });
    expect(result.current.openFiles[0]).toMatchObject({ content: '1\n2\n', savedContent: '1\ntwo\n', mtime: 3, dirty: true, changedOnDisk: false });
  });

  it('takes the disk version on an explicit reload of a flagged tab', async () => {
    const { mock } = createLocalStorageMock();
    vi.stubGlobal('localStorage', mock);

    let reads = 0;
    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/files/read' && url.searchParams.get('path') === 'notes.md') {
        reads += 1;
        return reads === 1
          ? createJsonResponse({ ok: true, content: 'original', mtime: 1 })
          : createJsonResponse({ ok: true, content: 'agent version', mtime: 2 });
      }

      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result } = renderHook(() => useOpenFiles('main'));

    await act(async () => {
      await result.current.openFile('notes.md');
    });

    act(() => {
      result.current.updateContent('notes.md', 'mine');
    });

    act(() => {
      result.current.handleFileChanged('notes.md');
    });

    expect(reads).toBe(1);
    expect(result.current.openFiles[0]).toMatchObject({ content: 'mine', dirty: true, changedOnDisk: true });

    await act(async () => {
      await result.current.reloadFile('notes.md');
    });

    expect(result.current.openFiles[0]).toMatchObject({
      content: 'agent version',
      savedContent: 'agent version',
      dirty: false,
      mtime: 2,
      changedOnDisk: false,
    });
  });

  it('asks before a save recreates a deleted file, and drops the prompt once the tab shows it was deleted', async () => {
    const { mock } = createLocalStorageMock();
    vi.stubGlobal('localStorage', mock);

    let deleted = false;
    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/files/read' && url.searchParams.get('path') === 'notes.md') {
        return deleted
          ? createJsonResponse({ ok: false, error: 'File not found' }, { ok: false, status: 404 })
          : createJsonResponse({ ok: true, content: 'original', mtime: 1 });
      }
      if (url.pathname === '/api/files/write') {
        return createJsonResponse({ ok: false, error: 'File was deleted since you loaded it' }, { ok: false, status: 409 });
      }

      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result } = renderHook(() => useOpenFiles('main'));

    await act(async () => {
      await result.current.openFile('notes.md');
    });

    act(() => {
      result.current.updateContent('notes.md', 'mine');
    });

    deleted = true;
    let saved: { ok: boolean; conflict?: boolean } | undefined;
    await act(async () => {
      saved = await result.current.saveFile('notes.md');
    });

    expect(saved).toEqual({ ok: false, conflict: true });
    expect(result.current.openFiles[0]).toMatchObject({ content: 'mine', dirty: true, changedOnDisk: true });

    await act(async () => {
      await result.current.reloadFile('notes.md');
    });

    expect(result.current.openFiles[0]).toMatchObject({
      error: 'File was deleted',
      changedOnDisk: false,
      locked: false,
    });
  });

  it('marks an open file as deleted when the agent removes it from disk', async () => {
    const { mock } = createLocalStorageMock();
    vi.stubGlobal('localStorage', mock);

    let deleted = false;
    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/files/read' && url.searchParams.get('path') === 'notes.md') {
        return deleted
          ? createJsonResponse({ ok: false, error: 'File not found' }, { ok: false, status: 404 })
          : createJsonResponse({ ok: true, content: 'original', mtime: 1 });
      }

      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result } = renderHook(() => useOpenFiles('main'));

    await act(async () => {
      await result.current.openFile('notes.md');
    });

    deleted = true;
    await act(async () => {
      result.current.handleFileChanged('notes.md');
    });

    await waitFor(() => {
      expect(result.current.openFiles[0]).toMatchObject({
        error: 'File was deleted',
        locked: false,
        loading: false,
      });
    });
  });

  describe('resyncing after the event stream reconnects', () => {
    type Disk = Record<string, { content: string; mtime: number } | null>;

    /** Serves reads from `disk` (null is a deleted file) and counts them per path. */
    function mockDisk(disk: Disk) {
      const reads: string[] = [];
      vi.mocked(fetch).mockImplementation(async (input) => {
        const url = getRequestUrl(input);
        const path = url.searchParams.get('path') ?? '';
        if (url.pathname === '/api/files/read') {
          reads.push(path);
          const file = disk[path];
          return file
            ? createJsonResponse({ ok: true, ...file })
            : createJsonResponse({ ok: false, error: 'File not found' }, { ok: false, status: 404 });
        }

        return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
      });
      return reads;
    }

    async function openNotes() {
      const { mock } = createLocalStorageMock();
      vi.stubGlobal('localStorage', mock);
      const hook = renderHook(() => useOpenFiles('main'));
      await act(async () => {
        await hook.result.current.openFile('notes.md');
      });
      return hook;
    }

    async function resync(hook: Awaited<ReturnType<typeof openNotes>>) {
      await act(async () => {
        hook.result.current.resyncOpenFiles();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }

    it('takes the new version of an open tab whose file changed while the stream was down', async () => {
      const disk: Disk = { 'notes.md': { content: 'original', mtime: 1 } };
      mockDisk(disk);
      const hook = await openNotes();

      disk['notes.md'] = { content: 'changed while the stream was down', mtime: 2 };
      await resync(hook);

      expect(hook.result.current.openFiles[0]).toMatchObject({
        content: 'changed while the stream was down',
        savedContent: 'changed while the stream was down',
        mtime: 2,
        dirty: false,
        locked: false,
        changedOnDisk: false,
      });
    });

    it('leaves a tab alone when its file did not change', async () => {
      mockDisk({ 'notes.md': { content: 'original', mtime: 1 } });
      const hook = await openNotes();
      const before = hook.result.current.openFiles[0];

      await resync(hook);

      expect(hook.result.current.openFiles[0]).toBe(before);
    });

    it('keeps unsaved edits and flags the tab when its file changed while the stream was down', async () => {
      const disk: Disk = { 'notes.md': { content: 'original', mtime: 1 } };
      mockDisk(disk);
      const hook = await openNotes();
      act(() => {
        hook.result.current.updateContent('notes.md', 'my unsaved notes');
      });

      disk['notes.md'] = { content: 'changed while the stream was down', mtime: 2 };
      await resync(hook);

      expect(hook.result.current.openFiles[0]).toMatchObject({
        content: 'my unsaved notes',
        savedContent: 'original',
        mtime: 1,
        dirty: true,
        changedOnDisk: true,
      });
      expect(hook.result.current.getDirtyFilePaths()).toEqual(['notes.md']);
    });

    it('does not flag a tab with unsaved edits when its file did not change', async () => {
      mockDisk({ 'notes.md': { content: 'original', mtime: 1 } });
      const hook = await openNotes();
      act(() => {
        hook.result.current.updateContent('notes.md', 'my unsaved notes');
      });

      await resync(hook);

      expect(hook.result.current.openFiles[0]).toMatchObject({ content: 'my unsaved notes', dirty: true });
      expect(hook.result.current.openFiles[0].changedOnDisk).toBeFalsy();
    });

    it('shows a deleted file as deleted, and flags unsaved edits instead', async () => {
      const disk: Disk = {
        'notes.md': { content: 'original', mtime: 1 },
        'draft.md': { content: 'draft', mtime: 1 },
      };
      mockDisk(disk);
      const hook = await openNotes();
      await act(async () => {
        await hook.result.current.openFile('draft.md');
      });
      act(() => {
        hook.result.current.updateContent('draft.md', 'my draft');
      });

      disk['notes.md'] = null;
      disk['draft.md'] = null;
      await resync(hook);

      const [notes, draft] = hook.result.current.openFiles;
      expect(notes).toMatchObject({ path: 'notes.md', error: 'File was deleted' });
      expect(draft).toMatchObject({ path: 'draft.md', content: 'my draft', dirty: true, changedOnDisk: true });
      expect(draft.error).toBeUndefined();
    });

    it('loads a tab whose read failed while the server was away', async () => {
      const { mock } = createLocalStorageMock();
      vi.stubGlobal('localStorage', mock);
      vi.mocked(fetch).mockRejectedValue(new TypeError('Failed to fetch'));
      const hook = renderHook(() => useOpenFiles('main'));
      await act(async () => {
        await hook.result.current.openFile('notes.md');
      });
      expect(hook.result.current.openFiles[0]).toMatchObject({ error: 'Network error', loading: false });

      mockDisk({ 'notes.md': { content: 'original', mtime: 1 } });
      await resync(hook);

      expect(hook.result.current.openFiles[0]).toMatchObject({ content: 'original', mtime: 1, error: undefined });
    });

    it('leaves an image tab alone: it is not read as text and its viewer is not reloaded', async () => {
      const reads = mockDisk({});
      const { mock } = createLocalStorageMock();
      vi.stubGlobal('localStorage', mock);
      const hook = renderHook(() => useOpenFiles('main'));
      await act(async () => {
        await hook.result.current.openFile('diagram.png');
      });
      const before = hook.result.current.openFiles[0];

      await resync(hook);

      expect(hook.result.current.openFiles[0]).toBe(before);
      expect(reads).toEqual([]);
    });

    it('does not lock a tab, so no agent-editing overlay appears', async () => {
      mockDisk({ 'notes.md': { content: 'original', mtime: 1 } });
      const hook = await openNotes();

      // Hold the read, so the tab as committed while the reconnect read is out can be looked at.
      const held = createDeferred<Response>();
      vi.mocked(fetch).mockImplementation(async () => await held.promise);
      act(() => {
        hook.result.current.resyncOpenFiles();
      });
      expect(hook.result.current.openFiles[0].locked).toBe(false);

      await act(async () => {
        held.resolve(createJsonResponse({ ok: true, content: 'newer', mtime: 2 }));
        await Promise.resolve();
      });
      await waitFor(() => expect(hook.result.current.openFiles[0].content).toBe('newer'));
      expect(hook.result.current.openFiles[0].locked).toBe(false);
    });

    it('keeps a save that finished while the reconnect read of that tab was still out', async () => {
      mockDisk({ 'notes.md': { content: 'original', mtime: 1 } });
      const hook = await openNotes();
      act(() => {
        hook.result.current.updateContent('notes.md', 'my edit');
      });

      // The reconnect read left before the save and answers after it, with the file as it was.
      const held = createDeferred<Response>();
      vi.mocked(fetch).mockImplementation(async (input) => {
        if (getRequestUrl(input).pathname === '/api/files/write') return createJsonResponse({ ok: true, mtime: 2 });
        return await held.promise;
      });
      act(() => {
        hook.result.current.resyncOpenFiles();
      });
      await act(async () => {
        await hook.result.current.saveFile('notes.md');
      });
      expect(hook.result.current.openFiles[0]).toMatchObject({
        content: 'my edit',
        savedContent: 'my edit',
        dirty: false,
        mtime: 2,
      });

      await act(async () => {
        held.resolve(createJsonResponse({ ok: true, content: 'original', mtime: 1 }));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(hook.result.current.openFiles[0]).toMatchObject({
        content: 'my edit',
        savedContent: 'my edit',
        dirty: false,
        mtime: 2,
        changedOnDisk: false,
      });
    });

    it('leaves a tab that is still opening to its own read', async () => {
      const first = createDeferred<Response>();
      const reads: string[] = [];
      vi.mocked(fetch).mockImplementation(async (input) => {
        const url = getRequestUrl(input);
        reads.push(url.searchParams.get('path') ?? '');
        return await first.promise;
      });
      const { mock } = createLocalStorageMock();
      vi.stubGlobal('localStorage', mock);
      const hook = renderHook(() => useOpenFiles('main'));
      act(() => {
        void hook.result.current.openFile('notes.md');
      });
      expect(hook.result.current.openFiles[0]).toMatchObject({ loading: true });

      act(() => {
        hook.result.current.resyncOpenFiles();
      });
      expect(reads).toEqual(['notes.md']);

      await act(async () => {
        first.resolve(createJsonResponse({ ok: true, content: 'original', mtime: 1 }));
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(hook.result.current.openFiles[0]).toMatchObject({ content: 'original', loading: false });
      });
    });

    it('lets a save after the resync use the version it caught up to', async () => {
      const disk: Disk = { 'notes.md': { content: 'original', mtime: 1 } };
      mockDisk(disk);
      const hook = await openNotes();
      disk['notes.md'] = { content: 'newer', mtime: 2 };
      await resync(hook);

      const writes: Array<number | undefined> = [];
      vi.mocked(fetch).mockImplementation(async (input, init) => {
        const url = getRequestUrl(input);
        if (url.pathname === '/api/files/write') {
          writes.push((JSON.parse(String(init?.body ?? '{}')) as { expectedMtime?: number }).expectedMtime);
          return createJsonResponse({ ok: true, mtime: 3 });
        }
        return createJsonResponse({ ok: false }, { ok: false, status: 404 });
      });
      act(() => {
        hook.result.current.updateContent('notes.md', 'newer plus mine');
      });
      let saved: { ok: boolean } | undefined;
      await act(async () => {
        saved = await hook.result.current.saveFile('notes.md');
      });

      expect(saved).toEqual({ ok: true });
      expect(writes).toEqual([2]);
    });
  });

  describe('renaming or moving an open file', () => {
    function mockRenamableFile() {
      const reads: string[] = [];
      let renamed = false;
      vi.mocked(fetch).mockImplementation(async (input) => {
        const url = getRequestUrl(input);
        if (url.pathname === '/api/files/read') {
          const path = url.searchParams.get('path');
          reads.push(String(path));
          const exists = renamed ? path === 'docs/notes.md' : path === 'notes.md';
          return exists
            ? createJsonResponse({ ok: true, content: 'original', mtime: 1 })
            : createJsonResponse({ ok: false, error: 'File not found' }, { ok: false, status: 404 });
        }

        return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
      });

      return { reads, rename: () => { renamed = true; } };
    }

    async function openNotes() {
      const { mock } = createLocalStorageMock();
      vi.stubGlobal('localStorage', mock);
      const file = mockRenamableFile();
      const hook = renderHook(() => useOpenFiles('main'));
      await act(async () => {
        await hook.result.current.openFile('notes.md');
      });
      expect(file.reads).toEqual(['notes.md']);
      return { ...file, result: hook.result };
    }

    it('leaves the tab alone when the old name event lands before the response', async () => {
      const { result, reads, rename } = await openNotes();

      // The tree notes the rename before it sends the request, then the watcher is quicker than the response.
      act(() => {
        result.current.ignorePathChange('notes.md');
      });
      rename();
      await act(async () => {
        result.current.handleFileChanged('notes.md');
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      act(() => {
        result.current.remapOpenPaths('notes.md', 'docs/notes.md');
      });
      await act(async () => {
        result.current.handleFileChanged('docs/notes.md');
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(reads).toEqual(['notes.md']);
      expect(result.current.openFiles).toHaveLength(1);
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'docs/notes.md',
        content: 'original',
        locked: false,
        loading: false,
      });
      expect(result.current.openFiles[0]?.error).toBeUndefined();
      expect(result.current.activeTab).toBe('docs/notes.md');
    });

    it('leaves the tab alone when the response lands before both name events', async () => {
      const { result, reads, rename } = await openNotes();

      act(() => {
        result.current.ignorePathChange('notes.md');
      });
      rename();
      act(() => {
        result.current.remapOpenPaths('notes.md', 'docs/notes.md');
      });
      await act(async () => {
        result.current.handleFileChanged('docs/notes.md');
        result.current.handleFileChanged('notes.md');
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(reads).toEqual(['notes.md']);
      expect(result.current.openFiles[0]).toMatchObject({
        path: 'docs/notes.md',
        content: 'original',
        locked: false,
      });
      expect(result.current.openFiles[0]?.error).toBeUndefined();
    });

    it('ignores the names of a rename even when the tree did not note it first', async () => {
      const { result, reads, rename } = await openNotes();

      rename();
      act(() => {
        result.current.remapOpenPaths('notes.md', 'docs/notes.md');
      });
      await act(async () => {
        result.current.handleFileChanged('docs/notes.md');
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(reads).toEqual(['notes.md']);
      expect(result.current.openFiles[0]).toMatchObject({ path: 'docs/notes.md', locked: false });
    });

    it('does not flag unsaved edits as changed on disk because of their own rename', async () => {
      const { result, rename } = await openNotes();

      act(() => {
        result.current.updateContent('notes.md', 'my edits');
        result.current.ignorePathChange('notes.md');
      });
      rename();
      act(() => {
        result.current.handleFileChanged('notes.md');
        result.current.remapOpenPaths('notes.md', 'docs/notes.md');
        result.current.handleFileChanged('docs/notes.md');
      });

      expect(result.current.openFiles[0]).toMatchObject({
        path: 'docs/notes.md',
        content: 'my edits',
        dirty: true,
        locked: false,
      });
      expect(result.current.openFiles[0]?.changedOnDisk).toBeFalsy();
    });

    it('covers what is inside a folder that is renamed or moved', async () => {
      const { mock } = createLocalStorageMock();
      vi.stubGlobal('localStorage', mock);
      const reads: string[] = [];
      vi.mocked(fetch).mockImplementation(async (input) => {
        const url = getRequestUrl(input);
        if (url.pathname === '/api/files/read') reads.push(String(url.searchParams.get('path')));
        return createJsonResponse({ ok: true, content: 'original', mtime: 1 });
      });
      const { result } = renderHook(() => useOpenFiles('main'));
      await act(async () => {
        await result.current.openFile('docs/notes.md');
      });

      act(() => {
        result.current.ignorePathChange('docs');
      });
      await act(async () => {
        result.current.handleFileChanged('docs/notes.md');
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(reads).toEqual(['docs/notes.md']);
      expect(result.current.openFiles[0]).toMatchObject({ locked: false });
    });

    it('handles a change to the same file again once the window has passed', async () => {
      const { result, reads } = await openNotes();

      const realNow = Date.now();
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(realNow);
      act(() => {
        result.current.ignorePathChange('notes.md');
      });

      nowSpy.mockReturnValue(realNow + 1500);
      await act(async () => {
        result.current.handleFileChanged('notes.md');
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(reads).toEqual(['notes.md']);

      nowSpy.mockReturnValue(realNow + 2500);
      await act(async () => {
        result.current.handleFileChanged('notes.md');
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(reads).toEqual(['notes.md', 'notes.md']);
    });

    it('unlocks a tab that an agent edit had locked when it is renamed, and drops the old unlock timer', async () => {
      const { result, reads } = await openNotes();

      vi.useFakeTimers();
      try {
        await act(async () => {
          result.current.handleFileChanged('notes.md');
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(reads).toEqual(['notes.md', 'notes.md']);
        expect(result.current.openFiles[0]).toMatchObject({ path: 'notes.md', locked: true });
        const timersWhileLocked = vi.getTimerCount();

        act(() => {
          result.current.remapOpenPaths('notes.md', 'docs/notes.md');
        });

        expect(result.current.openFiles[0]).toMatchObject({ path: 'docs/notes.md', locked: false });
        expect(vi.getTimerCount()).toBe(timersWhileLocked - 1);
      } finally {
        vi.runOnlyPendingTimers();
        vi.useRealTimers();
      }
    });
  });

  it('clears the changed-on-disk flag when the operator dismisses it, keeping the edits', async () => {
    const { mock } = createLocalStorageMock();
    vi.stubGlobal('localStorage', mock);

    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = getRequestUrl(input);
      if (url.pathname === '/api/files/read' && url.searchParams.get('path') === 'notes.md') {
        return createJsonResponse({ ok: true, content: 'original', mtime: 1 });
      }

      return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
    });

    const { result } = renderHook(() => useOpenFiles('main'));

    await act(async () => {
      await result.current.openFile('notes.md');
    });

    act(() => {
      result.current.updateContent('notes.md', 'mine');
    });

    act(() => {
      result.current.handleFileChanged('notes.md');
    });

    expect(result.current.openFiles[0]?.changedOnDisk).toBe(true);

    act(() => {
      result.current.dismissDiskChange('notes.md');
    });

    expect(result.current.openFiles[0]).toMatchObject({
      content: 'mine',
      dirty: true,
      mtime: 1,
      changedOnDisk: false,
    });
  });

  describe('the changed-on-disk flag across agents', () => {
    type TwoAgentHook = ReturnType<typeof renderTwoAgentHook>;

    function renderTwoAgentHook() {
      return renderHook(
        ({ agentId }) => useOpenFiles(agentId),
        { initialProps: { agentId: 'main' } },
      );
    }

    /** Two agents with one open file each: draft.md for main, notes.md for research. */
    function seedTwoAgents() {
      const { mock } = createLocalStorageMock({
        [getWorkspaceStorageKey('open-files', 'main')]: JSON.stringify(['draft.md']),
        [getWorkspaceStorageKey('active-tab', 'main')]: 'draft.md',
        [getWorkspaceStorageKey('open-files', 'research')]: JSON.stringify(['notes.md']),
        [getWorkspaceStorageKey('active-tab', 'research')]: 'notes.md',
      });
      vi.stubGlobal('localStorage', mock);
    }

    /** Serves both agents' files from the read route, draft.md as `disk` says, and hands every write to `answerWrite`. */
    function mockTwoAgentFiles(
      answerWrite: (body: { content: string; expectedMtime?: number }) => Response | Promise<Response>,
      disk = { content: 'main original', mtime: 11 },
    ) {
      vi.mocked(fetch).mockImplementation(async (input, init) => {
        const url = getRequestUrl(input);
        const agentId = url.searchParams.get('agentId') || 'main';
        const path = url.searchParams.get('path');

        if (url.pathname === '/api/files/read' && agentId === 'main' && path === 'draft.md') {
          return createJsonResponse({ ok: true, ...disk });
        }
        if (url.pathname === '/api/files/read' && agentId === 'research' && path === 'notes.md') {
          return createJsonResponse({ ok: true, content: 'research original', mtime: 22 });
        }
        if (url.pathname === '/api/files/write') {
          return answerWrite(JSON.parse(String(init?.body ?? '{}')));
        }

        return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
      });
    }

    const modifiedOnDisk = () => createJsonResponse(
      { ok: false, error: 'File was modified since you loaded it', currentMtime: 77 },
      { ok: false, status: 409 },
    );

    /** The main agent with draft.md open and edited, nothing saved. */
    async function renderEditedDraft() {
      const hook = renderTwoAgentHook();
      await waitFor(() => {
        expect(hook.result.current.openFiles[0]).toMatchObject({
          path: 'draft.md',
          content: 'main original',
          mtime: 11,
          loading: false,
        });
      });
      act(() => {
        hook.result.current.updateContent('draft.md', 'mine');
      });
      return hook;
    }

    async function showResearch(hook: TwoAgentHook) {
      hook.rerender({ agentId: 'research' });
      await waitFor(() => {
        expect(hook.result.current.openFiles[0]).toMatchObject({ path: 'notes.md', content: 'research original' });
      });
    }

    async function showMainAgain(hook: TwoAgentHook) {
      hook.rerender({ agentId: 'main' });
      await waitFor(() => {
        expect(hook.result.current.openFiles[0]).toMatchObject({ path: 'draft.md' });
      });
    }

    it('keeps the flag of a file that changed under unsaved edits when switching to another agent and back', async () => {
      seedTwoAgents();
      mockTwoAgentFiles(() => createJsonResponse({ ok: true, mtime: 99 }));
      const hook = await renderEditedDraft();

      act(() => {
        hook.result.current.handleFileChanged('draft.md');
      });
      expect(hook.result.current.openFiles[0]).toMatchObject({ dirty: true, changedOnDisk: true });

      await showResearch(hook);
      expect(hook.result.current.openFiles[0]?.changedOnDisk).toBeFalsy();
      await showMainAgain(hook);

      expect(hook.result.current.openFiles[0]).toMatchObject({
        path: 'draft.md',
        content: 'mine',
        savedContent: 'main original',
        dirty: true,
        mtime: 11,
        changedOnDisk: true,
      });
    });

    it('keeps the flag of a save conflict when switching to another agent and back', async () => {
      seedTwoAgents();
      mockTwoAgentFiles(modifiedOnDisk);
      const hook = await renderEditedDraft();

      let saved: { ok: boolean; conflict?: boolean } | undefined;
      await act(async () => {
        saved = await hook.result.current.saveFile('draft.md');
      });
      expect(saved).toEqual({ ok: false, conflict: true });
      expect(hook.result.current.openFiles[0]).toMatchObject({ dirty: true, changedOnDisk: true });

      await showResearch(hook);
      await showMainAgain(hook);

      expect(hook.result.current.openFiles[0]).toMatchObject({
        path: 'draft.md',
        content: 'mine',
        dirty: true,
        mtime: 11,
        changedOnDisk: true,
      });
    });

    it('does not bring the flag back after the operator dismissed it', async () => {
      seedTwoAgents();
      mockTwoAgentFiles(() => createJsonResponse({ ok: true, mtime: 99 }));
      const hook = await renderEditedDraft();

      act(() => {
        hook.result.current.handleFileChanged('draft.md');
      });
      act(() => {
        hook.result.current.dismissDiskChange('draft.md');
      });

      await showResearch(hook);
      await showMainAgain(hook);

      expect(hook.result.current.openFiles[0]).toMatchObject({ content: 'mine', dirty: true, mtime: 11 });
      expect(hook.result.current.openFiles[0]?.changedOnDisk).toBeFalsy();
    });

    it('does not bring the flag back after the operator reloaded the file', async () => {
      seedTwoAgents();
      const disk = { content: 'main original', mtime: 11 };
      mockTwoAgentFiles(() => createJsonResponse({ ok: true, mtime: 99 }), disk);
      const hook = await renderEditedDraft();

      act(() => {
        hook.result.current.handleFileChanged('draft.md');
      });
      disk.content = 'agent version';
      disk.mtime = 12;
      await act(async () => {
        await hook.result.current.reloadFile('draft.md');
      });

      await showResearch(hook);
      await showMainAgain(hook);

      expect(hook.result.current.openFiles[0]).toMatchObject({
        content: 'agent version',
        savedContent: 'agent version',
        dirty: false,
        mtime: 12,
      });
      expect(hook.result.current.openFiles[0]?.changedOnDisk).toBeFalsy();
    });

    it('gives the edits back to the agent whose tab it was, when Undo comes beside another agent', async () => {
      seedTwoAgents();
      const disk = { content: 'main original', mtime: 11 };
      mockTwoAgentFiles(() => createJsonResponse({ ok: true, mtime: 99 }), disk);
      const hook = await renderEditedDraft();
      const edited = hook.result.current.openFiles[0].content;
      Object.assign(disk, { content: 'newer', mtime: 12 });
      await act(async () => { await hook.result.current.reloadFile('draft.md'); });
      expect(hook.result.current.openFiles[0]).toMatchObject({ content: 'newer', dirty: false });

      await showResearch(hook);
      const notes = hook.result.current.openFiles;
      act(() => { hook.result.current.goOnFromDisk('draft.md', { content: 'main original', mtime: 11, source: 'local' }, edited, 'main'); });
      // Nothing of it reaches the agent that is shown
      expect(hook.result.current.openFiles).toBe(notes);
      expect(hook.result.current.activeTab).not.toContain('draft.md');
      expect(hook.result.current.hasAnyDirtyFiles).toBe(true);

      await showMainAgain(hook);
      // The edits are back over the version they were made from, and the newer one is told about again
      expect(hook.result.current.openFiles[0]).toMatchObject({ path: 'draft.md', content: edited, savedContent: 'main original', mtime: 11, dirty: true, changedOnDisk: true });
    });

    it('tells about a change on disk also when a chat was opened before the files were read again', async () => {
      seedTwoAgents();
      const disk = { content: 'main original', mtime: 11 };
      mockTwoAgentFiles(() => createJsonResponse({ ok: true, mtime: 99 }), disk);
      const hook = await renderEditedDraft();
      await showResearch(hook);
      Object.assign(disk, { content: 'newer', mtime: 12 });
      hook.rerender({ agentId: 'main' });
      // As the app does for a press on a chat
      act(() => { hook.result.current.setActiveTab('chat'); });
      expect(hook.result.current.openFiles[0]).toMatchObject({ path: 'draft.md', content: 'mine', dirty: true });
      await waitFor(() => expect(hook.result.current.openFiles[0]).toMatchObject({ content: 'mine', dirty: true, mtime: 11, changedOnDisk: true }));
    });

    it('opens the tab again for an Undo that comes after it was closed', async () => {
      seedTwoAgents();
      mockTwoAgentFiles(() => createJsonResponse({ ok: true, mtime: 99 }));
      const hook = await renderEditedDraft();
      const edited = hook.result.current.openFiles[0].content;
      await act(async () => { await hook.result.current.reloadFile('draft.md'); });
      act(() => { hook.result.current.closeFile('draft.md'); });
      expect(hook.result.current.openFiles).toEqual([]);
      act(() => { hook.result.current.goOnFromDisk('draft.md', { content: 'main original', mtime: 11 }, edited, 'main'); });
      expect(hook.result.current.openFiles).toHaveLength(1);
      expect(hook.result.current.openFiles[0]).toMatchObject({ path: 'draft.md', name: 'draft.md', content: edited, dirty: true, loading: false });
    });

    it('keeps the edits that an Undo gave back when the reload it undoes answers after it', async () => {
      seedTwoAgents();
      mockTwoAgentFiles(() => createJsonResponse({ ok: true, mtime: 99 }));
      const hook = await renderEditedDraft();
      const edited = hook.result.current.openFiles[0].content;
      const read = createDeferred<Response>();
      vi.mocked(fetch).mockImplementationOnce(() => read.promise);
      let reload!: Promise<void>;
      act(() => { reload = hook.result.current.reloadFile('draft.md'); });
      act(() => { hook.result.current.goOnFromDisk('draft.md', { content: 'main original', mtime: 11 }, edited, 'main'); });
      await act(async () => {
        read.resolve(createJsonResponse({ ok: true, content: 'newer', mtime: 12 }));
        await reload;
      });
      expect(hook.result.current.openFiles[0]).toMatchObject({ content: edited, dirty: true });
    });

    it('does not bring the flag back after a Keep mine that resolved while another agent was shown', async () => {
      seedTwoAgents();
      const write = createDeferred<Response>();
      const disk = { content: 'main original', mtime: 11 };
      mockTwoAgentFiles(() => write.promise, disk);
      const hook = await renderEditedDraft();

      act(() => {
        hook.result.current.handleFileChanged('draft.md');
      });
      expect(hook.result.current.openFiles[0]?.changedOnDisk).toBe(true);

      let overwrite!: Promise<{ ok: boolean; conflict?: boolean }>;
      act(() => {
        hook.result.current.goOnFromDisk('draft.md', { content: 'main original', mtime: 11 });
      });
      act(() => {
        overwrite = hook.result.current.saveFile('draft.md');
      });
      act(() => {
        hook.result.current.updateContent('draft.md', 'mine, then more');
      });

      await showResearch(hook);

      await act(async () => {
        // The save reached the disk, so the file is read back as the save left it.
        disk.content = 'mine';
        disk.mtime = 99;
        write.resolve(createJsonResponse({ ok: true, mtime: 99 }));
        await Promise.resolve();
      });
      await expect(overwrite).resolves.toEqual({ ok: true });

      await showMainAgain(hook);

      expect(hook.result.current.openFiles[0]).toMatchObject({
        content: 'mine, then more',
        savedContent: 'mine',
        dirty: true,
        mtime: 99,
      });
      expect(hook.result.current.openFiles[0]?.changedOnDisk).toBeFalsy();
    });

    it('flags the file of the agent that saved when its conflict comes back after switching away', async () => {
      seedTwoAgents();
      const write = createDeferred<Response>();
      mockTwoAgentFiles(() => write.promise);
      const hook = await renderEditedDraft();

      let save!: Promise<{ ok: boolean; conflict?: boolean }>;
      act(() => {
        save = hook.result.current.saveFile('draft.md');
      });

      await showResearch(hook);

      await act(async () => {
        write.resolve(modifiedOnDisk());
        await Promise.resolve();
      });
      await expect(save).resolves.toEqual({ ok: false, conflict: true });

      expect(hook.result.current.openFiles[0]).toMatchObject({ path: 'notes.md', dirty: false });
      expect(hook.result.current.openFiles[0]?.changedOnDisk).toBeFalsy();

      await showMainAgain(hook);

      expect(hook.result.current.openFiles[0]).toMatchObject({
        path: 'draft.md',
        content: 'mine',
        dirty: true,
        mtime: 11,
        changedOnDisk: true,
      });
    });

    it('raises the notice when a draft is restored and its file moved on while the agent was away', async () => {
      seedTwoAgents();
      const disk = { content: 'main original', mtime: 11 };
      mockTwoAgentFiles(() => createJsonResponse({ ok: true, mtime: 99 }), disk);
      const hook = await renderEditedDraft();

      await showResearch(hook);
      disk.content = 'changed by an agent';
      disk.mtime = 12;
      await showMainAgain(hook);

      // The draft keeps the mtime it was made from, so a save still meets the conflict.
      expect(hook.result.current.openFiles[0]).toMatchObject({
        path: 'draft.md',
        content: 'mine',
        savedContent: 'main original',
        dirty: true,
        mtime: 11,
        changedOnDisk: true,
      });

      // The notice is part of the draft now: it survives another switch away and back.
      await showResearch(hook);
      await showMainAgain(hook);
      expect(hook.result.current.openFiles[0]).toMatchObject({ content: 'mine', mtime: 11, changedOnDisk: true });
    });

    it('does not raise the notice for a restored draft whose file did not change while the agent was away', async () => {
      seedTwoAgents();
      mockTwoAgentFiles(() => createJsonResponse({ ok: true, mtime: 99 }));
      const hook = await renderEditedDraft();

      await showResearch(hook);
      await showMainAgain(hook);

      expect(hook.result.current.openFiles[0]).toMatchObject({ content: 'mine', dirty: true, mtime: 11 });
      expect(hook.result.current.openFiles[0]?.changedOnDisk).toBeFalsy();
    });

    it('recreates a file that was deleted under unsaved edits when the operator keeps their version', async () => {
      const { mock } = createLocalStorageMock();
      vi.stubGlobal('localStorage', mock);

      let deleted = false;
      const writes: Array<{ content: string; expectedMtime?: number | null }> = [];
      vi.mocked(fetch).mockImplementation(async (input, init) => {
        const url = getRequestUrl(input);
        if (url.pathname === '/api/files/read' && url.searchParams.get('path') === 'notes.md') {
          return createJsonResponse({ ok: true, content: 'original', mtime: 1 });
        }
        if (url.pathname === '/api/files/write') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { content: string; expectedMtime?: number };
          writes.push({ content: body.content, expectedMtime: body.expectedMtime });
          return deleted && typeof body.expectedMtime === 'number'
            ? createJsonResponse({ ok: false, error: 'File was deleted since you loaded it' }, { ok: false, status: 409 })
            : createJsonResponse({ ok: true, mtime: 9 });
        }

        return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
      });

      const { result } = renderHook(() => useOpenFiles('main'));

      await act(async () => {
        await result.current.openFile('notes.md');
      });
      act(() => {
        result.current.updateContent('notes.md', 'mine');
      });

      deleted = true;
      let plainSave!: { ok: boolean; conflict?: boolean };
      await act(async () => {
        plainSave = await result.current.saveFile('notes.md');
      });
      expect(plainSave).toEqual({ ok: false, conflict: true });
      expect(result.current.openFiles[0]).toMatchObject({ content: 'mine', dirty: true, changedOnDisk: true });

      act(() => { result.current.goOnFromDisk('notes.md', { content: '', mtime: null }); });
      expect(result.current.openFiles[0]).toMatchObject({ content: 'mine', dirty: true, changedOnDisk: false });
      let recreated!: { ok: boolean; conflict?: boolean };
      await act(async () => {
        recreated = await result.current.saveFile('notes.md');
      });

      expect(recreated).toEqual({ ok: true });
      // Only while there is still no such file
      expect(writes).toEqual([
        { content: 'mine', expectedMtime: 1 },
        { content: 'mine', expectedMtime: null },
      ]);
      expect(result.current.openFiles[0]).toMatchObject({
        content: 'mine',
        savedContent: 'mine',
        dirty: false,
        mtime: 9,
        changedOnDisk: false,
      });
    });

    it('clears dirty state when reloading a dirty tab after 404 deletion and surfaces non-404 reload errors', async () => {
      let readMode: 'ok' | '404' | '500' = 'ok';
      vi.mocked(fetch).mockImplementation(async (input) => {
        const url = getRequestUrl(input);
        if (url.pathname === '/api/files/read') {
          if (readMode === '404') return createJsonResponse({ ok: false, error: 'File not found' }, { ok: false, status: 404 });
          if (readMode === '500') return createJsonResponse({ ok: false, error: 'Internal read error' }, { ok: false, status: 500 });
          return createJsonResponse({ ok: true, content: 'initial', mtime: 1 });
        }
        return createJsonResponse({ ok: false, error: 'Not found' }, { ok: false, status: 404 });
      });

      const { result } = renderHook(() => useOpenFiles('main'));
      await act(async () => {
        await result.current.openFile('notes.md');
      });
      act(() => {
        result.current.updateContent('notes.md', 'unsaved edit');
      });
      expect(result.current.openFiles[0].dirty).toBe(true);

      readMode = '404';
      await act(async () => {
        await result.current.reloadFile('notes.md');
      });
      expect(result.current.openFiles[0]).toMatchObject({
        dirty: false,
        content: 'initial',
        error: 'File was deleted',
        errorStatus: 404,
      });

      readMode = '500';
      await act(async () => {
        await result.current.reloadFile('notes.md');
      });
      expect(result.current.openFiles[0]).toMatchObject({
        error: 'Internal read error',
        errorStatus: 500,
      });
    });
  });
});
