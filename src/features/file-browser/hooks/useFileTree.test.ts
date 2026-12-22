/** Tests for useFileTree hook - workspace info handling and tree operations. */
import { createElement } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, renderHook, waitFor } from '@testing-library/react';
import { useFileTree } from './useFileTree';
import type { TreeEntry } from '../types';
import { getWorkspaceStorageKey } from '@/features/workspace/workspaceScope';

// Mock fetch globally
global.fetch = vi.fn();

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

interface FileTreeRenderSnapshot {
  agentId: string;
  entryPaths: string[];
  expandedPaths: string[];
  selectedPath: string | null;
  loading: boolean;
  loadingPaths: string[];
  workspaceRoot: string | null;
}

function FileTreeRenderObserver({
  agentId,
  onRender,
}: {
  agentId: string;
  onRender: (
    snapshot: FileTreeRenderSnapshot,
    api: ReturnType<typeof useFileTree>,
  ) => void;
}) {
  const api = useFileTree(agentId);

  onRender({
    agentId,
    entryPaths: api.entries.map((entry) => entry.path),
    expandedPaths: [...api.expandedPaths].sort(),
    selectedPath: api.selectedPath,
    loading: api.loading,
    loadingPaths: [...api.loadingPaths].sort(),
    workspaceRoot: api.workspaceInfo?.rootPath ?? null,
  }, api);

  return null;
}

describe('useFileTree', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Mock localStorage
    const localStorageMock = {
      getItem: vi.fn(),
      setItem: vi.fn(),
      removeItem: vi.fn(),
      clear: vi.fn(),
    };
    vi.stubGlobal('localStorage', localStorageMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('workspace info handling', () => {
    it('restores only the matching agent and hidden-file filter while refreshing in place', async () => {
      const fresh = createDeferred<Response>();
      const listing = (name: string) => Response.json({
        ok: true, entries: [{ name, path: name, type: 'file', children: null }],
        workspaceInfo: { rootPath: name, isCustomWorkspace: false },
      });
      vi.mocked(fetch).mockResolvedValueOnce(listing('alpha'))
        .mockResolvedValueOnce(listing('bravo')).mockResolvedValueOnce(listing('.hidden'))
        .mockReturnValueOnce(fresh.promise);
      const { result, rerender } = renderHook(
        ({ id, hidden }) => useFileTree(id, hidden), { initialProps: { id: 'a', hidden: false } },
      );
      await waitFor(() => expect(result.current.entries[0]?.name).toBe('alpha'));
      rerender({ id: 'b', hidden: false });
      await waitFor(() => expect(result.current.entries[0]?.name).toBe('bravo'));
      rerender({ id: 'a', hidden: true });
      await waitFor(() => expect(result.current.entries[0]?.name).toBe('.hidden'));
      rerender({ id: 'a', hidden: false });
      expect(result.current.entries.map(e => e.name)).toEqual(['alpha']);
      expect(result.current.workspaceInfo?.rootPath).toBe('alpha');
      expect(result.current.loading).toBe(false);
      await act(async () => { fresh.resolve(listing('updated')); });
      expect(result.current.entries[0]?.name).toBe('updated');
      vi.mocked(fetch).mockRejectedValueOnce(new Error('offline'));
      act(() => result.current.refresh());
      await waitFor(() => expect(result.current.error).toBeTruthy());
      expect(result.current.entries[0]?.name).toBe('updated');
    });

    it('initializes with null workspaceInfo', () => {
      const mockFetch = vi.mocked(fetch);
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({ ok: true, entries: [] }),
      } as Response);

      const { result } = renderHook(() => useFileTree());

      expect(result.current.workspaceInfo).toBeNull();
    });

    it('sets workspaceInfo when API response includes it', async () => {
      const mockWorkspaceInfo = {
        isCustomWorkspace: true,
        rootPath: '/home/user/custom-workspace',
      };

      const mockFetch = vi.mocked(fetch);
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({
          ok: true,
          entries: [
            { name: 'file.txt', path: 'file.txt', type: 'file' as const, children: null },
          ],
          workspaceInfo: mockWorkspaceInfo,
        }),
      } as Response);

      const { result } = renderHook(() => useFileTree());

      await waitFor(() => {
        expect(result.current.workspaceInfo).toEqual(mockWorkspaceInfo);
      });
    });

    it('sets workspaceInfo with default workspace when not using custom workspace', async () => {
      const mockWorkspaceInfo = {
        isCustomWorkspace: false,
        rootPath: '/home/user/.openclaw/workspace',
      };

      const mockFetch = vi.mocked(fetch);
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({
          ok: true,
          entries: [
            { name: 'src', path: 'src', type: 'directory' as const, children: null },
          ],
          workspaceInfo: mockWorkspaceInfo,
        }),
      } as Response);

      const { result } = renderHook(() => useFileTree());

      await waitFor(() => {
        expect(result.current.workspaceInfo).toEqual(mockWorkspaceInfo);
      });
    });

    it('handles API response without workspaceInfo gracefully', async () => {
      const mockFetch = vi.mocked(fetch);
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({
          ok: true,
          entries: [
            { name: 'package.json', path: 'package.json', type: 'file' as const, children: null },
          ],
        }),
      } as Response);

      const { result } = renderHook(() => useFileTree());

      await waitFor(() => {
        expect(result.current.entries).toHaveLength(1);
        expect(result.current.workspaceInfo).toBeNull();
      });
    });

    it('updates workspaceInfo when subsequent calls return different info', async () => {
      const mockFetch = vi.mocked(fetch);
      
      // First call - custom workspace
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: true,
          entries: [],
          workspaceInfo: {
            isCustomWorkspace: true,
            rootPath: '/custom/path',
          },
        }),
      } as Response);

      const { result } = renderHook(() => useFileTree());

      await waitFor(() => {
        expect(result.current.workspaceInfo?.isCustomWorkspace).toBe(true);
      });

      // Second call - default workspace
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: true,
          entries: [],
          workspaceInfo: {
            isCustomWorkspace: false,
            rootPath: '/default/path',
          },
        }),
      } as Response);

      // Trigger a refresh
      result.current.refresh();

      await waitFor(() => {
        expect(result.current.workspaceInfo?.isCustomWorkspace).toBe(false);
        expect(result.current.workspaceInfo?.rootPath).toBe('/default/path');
      });
    });
  });

  describe('existing functionality still works', () => {
    it('loads entries on mount', async () => {
      const mockEntries: TreeEntry[] = [
        { name: 'src', path: 'src', type: 'directory', children: null },
        { name: 'package.json', path: 'package.json', type: 'file', children: null },
      ];

      const mockFetch = vi.mocked(fetch);
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({
          ok: true,
          entries: mockEntries,
          workspaceInfo: { isCustomWorkspace: false, rootPath: '/workspace' },
        }),
      } as Response);

      const { result } = renderHook(() => useFileTree());

      expect(result.current.loading).toBe(true);

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
        expect(result.current.entries).toEqual(mockEntries);
      });
    });

    it('loads every page of a directory larger than one server page', async () => {
      const firstPage: TreeEntry[] = [{ name: 'a.txt', path: 'a.txt', type: 'file', children: null }];
      const secondPage: TreeEntry[] = [{ name: 'b.txt', path: 'b.txt', type: 'file', children: null }];
      const workspaceInfo = { isCustomWorkspace: false, rootPath: '/workspace' };

      vi.mocked(fetch).mockImplementation(async (input) => {
        const cursor = getRequestUrl(input as RequestInfo).searchParams.get('cursor');
        return {
          ok: true,
          json: async () => (cursor === '1'
            ? { ok: true, entries: secondPage, workspaceInfo }
            : { ok: true, entries: firstPage, nextCursor: '1', workspaceInfo }),
        } as Response;
      });

      const { result } = renderHook(() => useFileTree());

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
        expect(result.current.entries.map((entry) => entry.path)).toEqual(['a.txt', 'b.txt']);
      });
    });

    it('handles fetch errors gracefully', async () => {
      const mockFetch = vi.mocked(fetch);
      mockFetch.mockRejectedValue(new Error('Network error'));

      const { result } = renderHook(() => useFileTree());

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
        expect(result.current.error).toBeTruthy();
      });
    });

    it('handles API error responses', async () => {
      const mockFetch = vi.mocked(fetch);
      mockFetch.mockResolvedValue({
        ok: false,
        status: 500,
        json: async () => ({ error: 'Server error' }),
      } as Response);

      const { result } = renderHook(() => useFileTree());

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
        expect(result.current.entries).toEqual([]);
      });
    });

    it('toggles directory expansion', async () => {
      const mockFetch = vi.mocked(fetch);
      
      // Initial load
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({
          ok: true,
          entries: [
            { name: 'src', path: 'src', type: 'directory', children: null },
          ],
          workspaceInfo: { isCustomWorkspace: false, rootPath: '/workspace' },
        }),
      } as Response);

      const { result } = renderHook(() => useFileTree());

      await waitFor(() => {
        expect(result.current.entries).toHaveLength(1);
      });

      // Toggle directory
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({
          ok: true,
          entries: [
            { name: 'index.ts', path: 'src/index.ts', type: 'file', children: null },
          ],
        }),
      } as Response);

      result.current.toggleDirectory('src');

      await waitFor(() => {
        expect(result.current.expandedPaths.has('src')).toBe(true);
        expect(mockFetch).toHaveBeenCalledWith(
          expect.stringContaining('path=src')
        );
        expect(mockFetch).toHaveBeenCalledWith(
          expect.stringContaining('agentId=main')
        );
      });
    });

    it('selects files', async () => {
      const mockFetch = vi.mocked(fetch);
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({
          ok: true,
          entries: [
            { name: 'test.txt', path: 'test.txt', type: 'file', children: null },
          ],
          workspaceInfo: { isCustomWorkspace: false, rootPath: '/workspace' },
        }),
      } as Response);

      const { result } = renderHook(() => useFileTree());

      await waitFor(() => {
        expect(result.current.entries).toHaveLength(1);
      });

      result.current.selectFile('test.txt');
      // Test that the function can be called without throwing
      expect(typeof result.current.selectFile).toBe('function');
    });

    it('reveals a nested workspace path by expanding its parent directories', async () => {
      const mockFetch = vi.mocked(fetch);
      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            ok: true,
            entries: [
              { name: 'src', path: 'src', type: 'directory' as const, children: null },
            ],
            workspaceInfo: { isCustomWorkspace: false, rootPath: '/workspace' },
          }),
        } as Response)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            ok: true,
            entries: [
              { name: 'features', path: 'src/features', type: 'directory' as const, children: null },
            ],
          }),
        } as Response)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            ok: true,
            entries: [
              { name: 'demo.tsx', path: 'src/features/demo.tsx', type: 'file' as const, children: null },
            ],
          }),
        } as Response);

      const { result } = renderHook(() => useFileTree());

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
      });

      await act(async () => {
        await result.current.revealPath('src/features/demo.tsx', 'file');
      });

      await waitFor(() => {
        expect(result.current.expandedPaths.has('src')).toBe(true);
        expect(result.current.expandedPaths.has('src/features')).toBe(true);
        expect(result.current.selectedPath).toBe('src/features/demo.tsx');
      });
    });

    it('persists expanded paths in localStorage', async () => {
      const mockLocalStorage = vi.mocked(localStorage);
      mockLocalStorage.getItem.mockReturnValue('["src","components"]');

      const mockFetch = vi.mocked(fetch);
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({
          ok: true,
          entries: [],
          workspaceInfo: { isCustomWorkspace: false, rootPath: '/workspace' },
        }),
      } as Response);

      renderHook(() => useFileTree('main'));

      expect(mockLocalStorage.getItem).toHaveBeenCalledWith(getWorkspaceStorageKey('file-tree-expanded', 'main'));
    });

    it('bounds persisted expansion hydration for large restored trees', async () => {
      const mockLocalStorage = vi.mocked(localStorage);
      const expandedDirs = Array.from({ length: 70 }, (_, index) => `dir-${String(index).padStart(3, '0')}`);
      mockLocalStorage.getItem.mockImplementation((key: string) => {
        if (key === getWorkspaceStorageKey('file-tree-expanded', 'main')) return JSON.stringify(expandedDirs);
        return null;
      });

      const mockFetch = vi.mocked(fetch);
      mockFetch.mockImplementation(async (input) => {
        const url = getRequestUrl(input);
        const requestedPath = url.searchParams.get('path');

        if (!requestedPath) {
          return {
            ok: true,
            json: async () => ({
              ok: true,
              entries: expandedDirs.map((dir) => ({
                name: dir,
                path: dir,
                type: 'directory' as const,
                children: null,
              })),
              workspaceInfo: { isCustomWorkspace: false, rootPath: '/workspace' },
            }),
          } as Response;
        }

        return {
          ok: true,
          json: async () => ({ ok: true, entries: [] }),
        } as Response;
      });

      const { result } = renderHook(() => useFileTree('main'));

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
      });

      const hydratedPaths = mockFetch.mock.calls
        .map((call) => getRequestUrl(call[0]).searchParams.get('path'))
        .filter(Boolean);

      expect(hydratedPaths).toHaveLength(64);
      expect(result.current.expandedPaths.size).toBe(64);
      expect(result.current.expandedPaths.has('dir-063')).toBe(true);
      expect(result.current.expandedPaths.has('dir-064')).toBe(false);
    });

    it('includes showHidden in tree requests when enabled', async () => {
      const mockFetch = vi.mocked(fetch);
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({
          ok: true,
          entries: [],
          workspaceInfo: { isCustomWorkspace: false, rootPath: '/workspace' },
        }),
      } as Response);

      renderHook(() => useFileTree('main', true));

      await waitFor(() => {
        expect(mockFetch).toHaveBeenCalled();
      });

      const requestUrl = getRequestUrl(mockFetch.mock.calls[0]![0]);
      expect(requestUrl.searchParams.get('showHidden')).toBe('true');
    });

    it('reloads the tree when hidden entry visibility changes', async () => {
      const mockFetch = vi.mocked(fetch);
      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            ok: true,
            entries: [
              { name: 'src', path: 'src', type: 'directory' as const, children: null },
            ],
            workspaceInfo: { isCustomWorkspace: false, rootPath: '/workspace' },
          }),
        } as Response)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            ok: true,
            entries: [
              { name: '.plans', path: '.plans', type: 'directory' as const, children: null },
              { name: 'src', path: 'src', type: 'directory' as const, children: null },
            ],
            workspaceInfo: { isCustomWorkspace: false, rootPath: '/workspace' },
          }),
        } as Response)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            ok: true,
            entries: [
              { name: 'demo.md', path: '.plans/demo.md', type: 'file' as const, children: null },
            ],
          }),
        } as Response);

      const { result, rerender } = renderHook(
        ({ showHidden }: { showHidden: boolean }) => useFileTree('main', showHidden),
        { initialProps: { showHidden: false } },
      );

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
        expect(result.current.entries.map((entry) => entry.path)).toEqual(['src']);
      });

      rerender({ showHidden: true });

      await waitFor(() => {
        expect(result.current.entries.map((entry) => entry.path)).toEqual(['.plans', 'src']);
      });

      await act(async () => {
        await result.current.revealPath('.plans/demo.md', 'file');
      });

      await waitFor(() => {
        expect(result.current.expandedPaths.has('.plans')).toBe(true);
        expect(result.current.selectedPath).toBe('.plans/demo.md');
      });

      const reloadedRootUrl = getRequestUrl(mockFetch.mock.calls[1]![0]);
      const revealUrl = getRequestUrl(mockFetch.mock.calls[2]![0]);
      expect(reloadedRootUrl.searchParams.get('showHidden')).toBe('true');
      expect(revealUrl.searchParams.get('showHidden')).toBe('true');
      expect(revealUrl.searchParams.get('path')).toBe('.plans');
    });
  });

  describe('return object includes workspaceInfo', () => {
    it('exports workspaceInfo in the return object', async () => {
      const mockFetch = vi.mocked(fetch);
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({
          ok: true,
          entries: [],
          workspaceInfo: { isCustomWorkspace: true, rootPath: '/custom' },
        }),
      } as Response);

      const { result } = renderHook(() => useFileTree());

      // Check that workspaceInfo is in the return object
      expect('workspaceInfo' in result.current).toBe(true);
      expect(result.current.workspaceInfo).toBeNull();

      await waitFor(() => {
        expect(result.current.workspaceInfo).toEqual({
          isCustomWorkspace: true,
          rootPath: '/custom',
        });
      });
    });

    it('includes all expected return properties', async () => {
      const mockFetch = vi.mocked(fetch);
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({
          ok: true,
          entries: [],
          workspaceInfo: { isCustomWorkspace: false, rootPath: '/workspace' },
        }),
      } as Response);

      const { result } = renderHook(() => useFileTree());

      const returnKeys = Object.keys(result.current);
      const expectedKeys = [
        'entries',
        'loading',
        'error',
        'expandedPaths',
        'selectedPath',
        'loadingPaths',
        'workspaceInfo',
        'toggleDirectory',
        'selectFile',
        'refresh',
        'applyPathChange',
        'handleFileChange',
        'refreshOpenDirectories',
        'revealPath',
      ];

      expect(returnKeys).toEqual(expect.arrayContaining(expectedKeys));
      expect(returnKeys).toHaveLength(expectedKeys.length);
    });
  });

  describe('cache eviction on invalid paths', () => {
    it('evicts path from expandedPaths on 404 error', async () => {
      const mockLocalStorage = vi.mocked(localStorage);
      mockLocalStorage.getItem.mockReturnValue('["src","invalid-dir"]');

      const mockFetch = vi.mocked(fetch);
      
      // Initial load succeeds
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: true,
          entries: [
            { name: 'src', path: 'src', type: 'directory', children: null },
          ],
          workspaceInfo: { isCustomWorkspace: false, rootPath: '/workspace' },
        }),
      } as Response);

      // Fetch for 'src' succeeds
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: true,
          entries: [
            { name: 'index.ts', path: 'src/index.ts', type: 'file', children: null },
          ],
        }),
      } as Response);

      // Fetch for 'invalid-dir' returns 404
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 404,
        json: async () => ({ ok: false, error: 'Directory not found' }),
      } as Response);

      const { result } = renderHook(() => useFileTree());

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
      });

      // 'invalid-dir' should be removed from expandedPaths
      await waitFor(() => {
        expect(result.current.expandedPaths.has('invalid-dir')).toBe(false);
        expect(result.current.expandedPaths.has('src')).toBe(true);
      });
    });

    it('evicts path from expandedPaths on 400 Invalid path error', async () => {
      const mockFetch = vi.mocked(fetch);
      
      // Initial load succeeds
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: true,
          entries: [
            { name: 'src', path: 'src', type: 'directory', children: null },
          ],
          workspaceInfo: { isCustomWorkspace: false, rootPath: '/workspace' },
        }),
      } as Response);

      const { result } = renderHook(() => useFileTree());

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
      });

      // Toggle a directory that returns 400 Invalid path
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: async () => ({ ok: false, error: 'Invalid path' }),
      } as Response);

      result.current.toggleDirectory('src');

      await waitFor(() => {
        expect(result.current.expandedPaths.has('src')).toBe(false);
      });
    });

    it('evicts path from expandedPaths on 400 Not a directory error', async () => {
      const mockFetch = vi.mocked(fetch);
      
      // Initial load succeeds
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: true,
          entries: [
            { name: 'file.txt', path: 'file.txt', type: 'directory', children: null },
          ],
          workspaceInfo: { isCustomWorkspace: false, rootPath: '/workspace' },
        }),
      } as Response);

      const { result } = renderHook(() => useFileTree());

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
      });

      // Toggle what appears to be a directory but is actually a file
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: async () => ({ ok: false, error: 'Not a directory' }),
      } as Response);

      result.current.toggleDirectory('file.txt');

      await waitFor(() => {
        expect(result.current.expandedPaths.has('file.txt')).toBe(false);
      });
    });

    it('does not evict path on server error statuses (500)', async () => {
      const mockFetch = vi.mocked(fetch);
      
      // Initial load succeeds
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: true,
          entries: [
            { name: 'src', path: 'src', type: 'directory', children: null },
          ],
          workspaceInfo: { isCustomWorkspace: false, rootPath: '/workspace' },
        }),
      } as Response);

      const { result } = renderHook(() => useFileTree());

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
      });

      // Toggle directory - returns 500 server error
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 500,
        json: async () => ({ ok: false, error: 'Server error' }),
      } as Response);

      result.current.toggleDirectory('src');

      await waitFor(() => {
        // Path should still be in expandedPaths (transient error, might work later)
        expect(result.current.expandedPaths.has('src')).toBe(true);
      });
    });

    it('persists cache eviction to localStorage', async () => {
      const mockLocalStorage = vi.mocked(localStorage);
      mockLocalStorage.getItem.mockReturnValue('[]');

      const mockFetch = vi.mocked(fetch);
      
      // Initial load succeeds
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: true,
          entries: [
            { name: 'src', path: 'src', type: 'directory', children: null },
          ],
          workspaceInfo: { isCustomWorkspace: false, rootPath: '/workspace' },
        }),
      } as Response);

      const { result } = renderHook(() => useFileTree());

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
      });

      const writesBeforeToggle = mockLocalStorage.setItem.mock.calls.length;

      // Toggle directory that returns 404
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 404,
        json: async () => ({ ok: false, error: 'Directory not found' }),
      } as Response);

      result.current.toggleDirectory('src');

      await waitFor(() => {
        expect(result.current.expandedPaths.has('src')).toBe(false);
      });

      // Verify localStorage.setItem was called to persist the change
      await waitFor(() => {
        expect(mockLocalStorage.setItem.mock.calls.length).toBeGreaterThan(writesBeforeToggle);
        expect(mockLocalStorage.setItem).toHaveBeenLastCalledWith(
          getWorkspaceStorageKey('file-tree-expanded', 'main'),
          expect.not.stringContaining('src'),
        );
      });
    });
  });

  describe('permanent error cache cleanup', () => {
    it('prunes descendant expanded paths when a parent directory returns 404 on restore', async () => {
      const mockLocalStorage = vi.mocked(localStorage);
      mockLocalStorage.getItem.mockReturnValue('["src","src/components","src/components/button"]');

      const mockFetch = vi.mocked(fetch);

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: true,
          entries: [
            { name: 'src', path: 'src', type: 'directory', children: null },
          ],
          workspaceInfo: { isCustomWorkspace: false, rootPath: '/workspace' },
        }),
      } as Response);

      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 404,
        json: async () => ({ ok: false, error: 'Directory not found' }),
      } as Response);

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: true,
          entries: [
            { name: 'button.tsx', path: 'src/components/button.tsx', type: 'file', children: null },
          ],
        }),
      } as Response);

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: true,
          entries: [],
        }),
      } as Response);

      const { result } = renderHook(() => useFileTree());

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
      });

      await waitFor(() => {
        expect(result.current.expandedPaths.has('src')).toBe(false);
        expect(result.current.expandedPaths.has('src/components')).toBe(false);
        expect(result.current.expandedPaths.has('src/components/button')).toBe(false);
      });
    });

    it('clears cached children after a permanent error so a later expand refetches', async () => {
      const mockFetch = vi.mocked(fetch);

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: true,
          entries: [
            { name: 'src', path: 'src', type: 'directory', children: null },
          ],
          workspaceInfo: { isCustomWorkspace: false, rootPath: '/workspace' },
        }),
      } as Response);

      const { result } = renderHook(() => useFileTree());

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
      });

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: true,
          entries: [
            { name: 'index.ts', path: 'src/index.ts', type: 'file', children: null },
          ],
        }),
      } as Response);

      result.current.toggleDirectory('src');

      await waitFor(() => {
        expect(result.current.expandedPaths.has('src')).toBe(true);
        expect(result.current.entries.find((entry) => entry.path === 'src')?.children).toHaveLength(1);
        expect(result.current.entries.find((entry) => entry.path === 'src')?.children?.[0]?.path).toBe('src/index.ts');
      });

      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 404,
        json: async () => ({ ok: false, error: 'Directory not found' }),
      } as Response);

      result.current.handleFileChange('src/index.ts');

      await waitFor(() => {
        expect(result.current.expandedPaths.has('src')).toBe(false);
        expect(result.current.entries.find((entry) => entry.path === 'src')?.children).toBeNull();
      });

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: true,
          entries: [
            { name: 'main.ts', path: 'src/main.ts', type: 'file', children: null },
          ],
        }),
      } as Response);

      result.current.toggleDirectory('src');

      await waitFor(() => {
        expect(result.current.expandedPaths.has('src')).toBe(true);
        expect(result.current.entries.find((entry) => entry.path === 'src')?.children).toHaveLength(1);
        expect(result.current.entries.find((entry) => entry.path === 'src')?.children?.[0]?.path).toBe('src/main.ts');
      });
    });
  });

  describe('refreshing the open folders after missed events', () => {
    it('lists the root and every open folder again in place, outer folders first', async () => {
      const mockLocalStorage = vi.mocked(localStorage);
      mockLocalStorage.getItem.mockImplementation((key: string) => (
        key === getWorkspaceStorageKey('file-tree-expanded', 'main') ? JSON.stringify(['src/lib', 'src']) : null
      ));

      const disk: Record<string, string[]> = {
        '': ['src'],
        src: ['lib'],
        'src/lib': ['a.ts'],
      };
      const listed: string[] = [];
      vi.mocked(fetch).mockImplementation(async (input) => {
        const url = new URL(String(input), 'http://localhost');
        const dir = url.searchParams.get('path') ?? '';
        listed.push(dir);
        const entries: TreeEntry[] = (disk[dir] ?? []).map((name) => {
          const path = dir ? `${dir}/${name}` : name;
          return { name, path, type: name.includes('.') ? 'file' : 'directory', children: null };
        });
        return { ok: true, json: async () => ({ ok: true, entries }) } as Response;
      });

      const { result } = renderHook(() => useFileTree('main'));
      await waitFor(() => {
        expect(result.current.entries[0]?.children?.[0]?.children?.map((entry) => entry.path)).toEqual(['src/lib/a.ts']);
      });

      // What changed while the stream was down, with no event sent for it.
      disk[''] = ['src', 'new.md'];
      disk.src = ['lib', 'b.ts'];
      disk['src/lib'] = ['a.ts', 'c.ts'];
      listed.length = 0;

      await act(async () => {
        await result.current.refreshOpenDirectories();
      });

      expect(listed).toEqual(['', 'src', 'src/lib']);
      expect(result.current.entries.map((entry) => entry.path)).toEqual(['src', 'new.md']);
      const src = result.current.entries[0];
      expect(src.children?.map((entry) => entry.path)).toEqual(['src/lib', 'src/b.ts']);
      expect(src.children?.[0]?.children?.map((entry) => entry.path)).toEqual(['src/lib/a.ts', 'src/lib/c.ts']);
      expect(result.current.loading).toBe(false);
    });
  });

  describe('agent-scoped state', () => {
    it('persists selected paths under an agent-scoped key', async () => {
      const mockLocalStorage = vi.mocked(localStorage);
      const mockFetch = vi.mocked(fetch);
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({
          ok: true,
          entries: [],
          workspaceInfo: { isCustomWorkspace: false, rootPath: '/workspace' },
        }),
      } as Response);

      const { result } = renderHook(() => useFileTree('main'));

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
      });

      act(() => {
        result.current.selectFile('src/index.ts');
      });

      expect(mockLocalStorage.setItem).toHaveBeenCalledWith(
        getWorkspaceStorageKey('file-tree-selected', 'main'),
        'src/index.ts',
      );
    });

    it('reloads scoped state and tree data when the agent changes', async () => {
      const mockLocalStorage = vi.mocked(localStorage);
      mockLocalStorage.getItem.mockImplementation((key: string) => {
        if (key === getWorkspaceStorageKey('file-tree-expanded', 'main')) return JSON.stringify(['src']);
        if (key === getWorkspaceStorageKey('file-tree-selected', 'main')) return 'src/index.ts';
        if (key === getWorkspaceStorageKey('file-tree-expanded', 'research')) return JSON.stringify(['notes']);
        if (key === getWorkspaceStorageKey('file-tree-selected', 'research')) return 'notes/todo.md';
        return null;
      });

      const mockFetch = vi.mocked(fetch);
      mockFetch.mockImplementation(async (input) => {
        const requestUrl = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
        const url = new URL(requestUrl, 'http://localhost');
        const agentId = url.searchParams.get('agentId') || 'main';
        const path = url.searchParams.get('path');

        if (!path && agentId === 'main') {
          return {
            ok: true,
            json: async () => ({
              ok: true,
              entries: [
                { name: 'src', path: 'src', type: 'directory' as const, children: null },
              ],
              workspaceInfo: { isCustomWorkspace: false, rootPath: '/workspace-main' },
            }),
          } as Response;
        }

        if (path === 'src' && agentId === 'main') {
          return {
            ok: true,
            json: async () => ({
              ok: true,
              entries: [
                { name: 'index.ts', path: 'src/index.ts', type: 'file' as const, children: null },
              ],
            }),
          } as Response;
        }

        if (!path && agentId === 'research') {
          return {
            ok: true,
            json: async () => ({
              ok: true,
              entries: [
                { name: 'notes', path: 'notes', type: 'directory' as const, children: null },
              ],
              workspaceInfo: { isCustomWorkspace: true, rootPath: '/workspace-research' },
            }),
          } as Response;
        }

        if (path === 'notes' && agentId === 'research') {
          return {
            ok: true,
            json: async () => ({
              ok: true,
              entries: [
                { name: 'todo.md', path: 'notes/todo.md', type: 'file' as const, children: null },
              ],
            }),
          } as Response;
        }

        return {
          ok: false,
          status: 404,
          json: async () => ({ ok: false, error: 'Not found' }),
        } as Response;
      });

      const { result, rerender } = renderHook(
        ({ agentId }) => useFileTree(agentId),
        { initialProps: { agentId: 'main' } },
      );

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
        expect(result.current.entries.map((entry) => entry.path)).toEqual(['src']);
        expect(result.current.expandedPaths.has('src')).toBe(true);
        expect(result.current.selectedPath).toBe('src/index.ts');
      });

      rerender({ agentId: 'research' });

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
        expect(result.current.entries.map((entry) => entry.path)).toEqual(['notes']);
        expect(result.current.expandedPaths.has('notes')).toBe(true);
        expect(result.current.expandedPaths.has('src')).toBe(false);
        expect(result.current.selectedPath).toBe('notes/todo.md');
        expect(result.current.workspaceInfo).toEqual({
          isCustomWorkspace: true,
          rootPath: '/workspace-research',
        });
      });

      expect(mockFetch).toHaveBeenCalledWith(expect.stringContaining('agentId=main'));
      expect(mockFetch).toHaveBeenCalledWith(expect.stringContaining('agentId=research'));
    });

    it('hides the previous agent tree on the first render after switching workspaces', async () => {
      const { mock } = createLocalStorageMock({
        [getWorkspaceStorageKey('file-tree-expanded', 'main')]: JSON.stringify(['src']),
        [getWorkspaceStorageKey('file-tree-selected', 'main')]: 'src/index.ts',
        [getWorkspaceStorageKey('file-tree-expanded', 'research')]: JSON.stringify(['notes']),
        [getWorkspaceStorageKey('file-tree-selected', 'research')]: 'notes/todo.md',
      });
      vi.stubGlobal('localStorage', mock);

      const mockFetch = vi.mocked(fetch);
      mockFetch.mockImplementation(async (input) => {
        const url = getRequestUrl(input);
        const agentId = url.searchParams.get('agentId') || 'main';
        const path = url.searchParams.get('path');

        if (!path && agentId === 'main') {
          return {
            ok: true,
            json: async () => ({
              ok: true,
              entries: [
                { name: 'src', path: 'src', type: 'directory' as const, children: null },
              ],
              workspaceInfo: { isCustomWorkspace: false, rootPath: '/workspace-main' },
            }),
          } as Response;
        }

        if (path === 'src' && agentId === 'main') {
          return {
            ok: true,
            json: async () => ({
              ok: true,
              entries: [
                { name: 'index.ts', path: 'src/index.ts', type: 'file' as const, children: null },
              ],
            }),
          } as Response;
        }

        if (!path && agentId === 'research') {
          return {
            ok: true,
            json: async () => ({
              ok: true,
              entries: [
                { name: 'notes', path: 'notes', type: 'directory' as const, children: null },
              ],
              workspaceInfo: { isCustomWorkspace: true, rootPath: '/workspace-research' },
            }),
          } as Response;
        }

        if (path === 'notes' && agentId === 'research') {
          return {
            ok: true,
            json: async () => ({
              ok: true,
              entries: [
                { name: 'todo.md', path: 'notes/todo.md', type: 'file' as const, children: null },
              ],
            }),
          } as Response;
        }

        return {
          ok: false,
          status: 404,
          json: async () => ({ ok: false, error: 'Not found' }),
        } as Response;
      });

      const researchSnapshots: FileTreeRenderSnapshot[] = [];
      let currentApi!: ReturnType<typeof useFileTree>;

      const { rerender } = render(createElement(FileTreeRenderObserver, {
        agentId: 'main',
        onRender: (_, api) => {
          currentApi = api;
        },
      }));

      await waitFor(() => {
        expect(currentApi.loading).toBe(false);
        expect(currentApi.entries.map((entry) => entry.path)).toEqual(['src']);
        expect(currentApi.expandedPaths.has('src')).toBe(true);
        expect(currentApi.selectedPath).toBe('src/index.ts');
      });

      rerender(createElement(FileTreeRenderObserver, {
        agentId: 'research',
        onRender: (snapshot) => {
          researchSnapshots.push(snapshot);
        },
      }));

      expect(researchSnapshots[0]).toMatchObject({
        agentId: 'research',
        entryPaths: [],
        expandedPaths: ['notes'],
        selectedPath: 'notes/todo.md',
        loading: true,
        loadingPaths: [],
        workspaceRoot: null,
      });

      await waitFor(() => {
        expect(researchSnapshots.at(-1)).toMatchObject({
          agentId: 'research',
          entryPaths: ['notes'],
          expandedPaths: ['notes'],
          selectedPath: 'notes/todo.md',
          loading: false,
          workspaceRoot: '/workspace-research',
        });
      });
    });

    it('drops late root loads that resolve during the pre-effect switch window', async () => {
      const { mock } = createLocalStorageMock();
      vi.stubGlobal('localStorage', mock);

      const mainRootLoad = createDeferred<Response>();
      const researchSnapshots: FileTreeRenderSnapshot[] = [];
      let currentApi!: ReturnType<typeof useFileTree>;
      let resolveMainRootOnResearchRender = false;
      let resolvedMainRoot = false;

      const mockFetch = vi.mocked(fetch);
      mockFetch.mockImplementation(async (input) => {
        const url = getRequestUrl(input);
        const agentId = url.searchParams.get('agentId') || 'main';
        const path = url.searchParams.get('path');

        if (!path && agentId === 'main') {
          return mainRootLoad.promise;
        }

        if (!path && agentId === 'research') {
          return {
            ok: true,
            json: async () => ({
              ok: true,
              entries: [
                { name: 'notes', path: 'notes', type: 'directory' as const, children: null },
              ],
              workspaceInfo: { isCustomWorkspace: true, rootPath: '/workspace-research' },
            }),
          } as Response;
        }

        return {
          ok: false,
          status: 404,
          json: async () => ({ ok: false, error: 'Not found' }),
        } as Response;
      });

      const { rerender } = render(createElement(FileTreeRenderObserver, {
        agentId: 'main',
        onRender: (_, api) => {
          currentApi = api;
        },
      }));

      await waitFor(() => {
        expect(currentApi.loading).toBe(true);
      });

      await act(async () => {
        resolveMainRootOnResearchRender = true;

        rerender(createElement(FileTreeRenderObserver, {
          agentId: 'research',
          onRender: (snapshot, api) => {
            currentApi = api;
            researchSnapshots.push(snapshot);
            if (resolveMainRootOnResearchRender && !resolvedMainRoot) {
              resolvedMainRoot = true;
              mainRootLoad.resolve({
                ok: true,
                json: async () => ({
                  ok: true,
                  entries: [
                    { name: 'src', path: 'src', type: 'directory' as const, children: null },
                  ],
                  workspaceInfo: { isCustomWorkspace: false, rootPath: '/workspace-main' },
                }),
              } as Response);
            }
          },
        }));

        await Promise.resolve();
        await Promise.resolve();
      });

      expect(researchSnapshots[0]).toMatchObject({
        agentId: 'research',
        entryPaths: [],
      });
      expect(researchSnapshots.some((snapshot) => snapshot.entryPaths.includes('src'))).toBe(false);

      await waitFor(() => {
        expect(currentApi.loading).toBe(false);
        expect(currentApi.entries.map((entry) => entry.path)).toEqual(['notes']);
        expect(currentApi.workspaceInfo).toEqual({
          isCustomWorkspace: true,
          rootPath: '/workspace-research',
        });
      });
    });

    it('restores the destination agent tree state without overwriting its persisted storage on switch', async () => {
      const { store, mock } = createLocalStorageMock({
        [getWorkspaceStorageKey('file-tree-expanded', 'main')]: JSON.stringify(['src']),
        [getWorkspaceStorageKey('file-tree-selected', 'main')]: 'src/index.ts',
        [getWorkspaceStorageKey('file-tree-expanded', 'research')]: JSON.stringify(['notes']),
        [getWorkspaceStorageKey('file-tree-selected', 'research')]: 'notes/todo.md',
      });
      vi.stubGlobal('localStorage', mock);

      const mockFetch = vi.mocked(fetch);
      mockFetch.mockImplementation(async (input) => {
        const url = getRequestUrl(input);
        const agentId = url.searchParams.get('agentId') || 'main';
        const path = url.searchParams.get('path');

        if (!path && agentId === 'main') {
          return {
            ok: true,
            json: async () => ({
              ok: true,
              entries: [
                { name: 'src', path: 'src', type: 'directory' as const, children: null },
              ],
              workspaceInfo: { isCustomWorkspace: false, rootPath: '/workspace-main' },
            }),
          } as Response;
        }

        if (path === 'src' && agentId === 'main') {
          return {
            ok: true,
            json: async () => ({
              ok: true,
              entries: [
                { name: 'index.ts', path: 'src/index.ts', type: 'file' as const, children: null },
              ],
            }),
          } as Response;
        }

        if (!path && agentId === 'research') {
          return {
            ok: true,
            json: async () => ({
              ok: true,
              entries: [
                { name: 'notes', path: 'notes', type: 'directory' as const, children: null },
              ],
              workspaceInfo: { isCustomWorkspace: true, rootPath: '/workspace-research' },
            }),
          } as Response;
        }

        if (path === 'notes' && agentId === 'research') {
          return {
            ok: true,
            json: async () => ({
              ok: true,
              entries: [
                { name: 'todo.md', path: 'notes/todo.md', type: 'file' as const, children: null },
              ],
            }),
          } as Response;
        }

        return {
          ok: false,
          status: 404,
          json: async () => ({ ok: false, error: 'Not found' }),
        } as Response;
      });

      const { result, rerender } = renderHook(
        ({ agentId }) => useFileTree(agentId),
        { initialProps: { agentId: 'main' } },
      );

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
        expect(result.current.expandedPaths.has('src')).toBe(true);
        expect(result.current.selectedPath).toBe('src/index.ts');
      });

      rerender({ agentId: 'research' });

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
        expect(result.current.entries.map((entry) => entry.path)).toEqual(['notes']);
        expect(result.current.expandedPaths.has('notes')).toBe(true);
        expect(result.current.selectedPath).toBe('notes/todo.md');
      });

      expect(store.get(getWorkspaceStorageKey('file-tree-expanded', 'research'))).toBe(JSON.stringify(['notes']));
      expect(store.get(getWorkspaceStorageKey('file-tree-selected', 'research'))).toBe('notes/todo.md');
    });

    it('ignores stale refreshes from the previous agent after a workspace switch', async () => {
      const { mock } = createLocalStorageMock({
        [getWorkspaceStorageKey('file-tree-expanded', 'main')]: JSON.stringify(['src']),
        [getWorkspaceStorageKey('file-tree-selected', 'main')]: 'src/index.ts',
        [getWorkspaceStorageKey('file-tree-expanded', 'research')]: JSON.stringify(['notes']),
        [getWorkspaceStorageKey('file-tree-selected', 'research')]: 'notes/todo.md',
      });
      vi.stubGlobal('localStorage', mock);

      const mockFetch = vi.mocked(fetch);
      mockFetch.mockImplementation(async (input) => {
        const url = getRequestUrl(input);
        const agentId = url.searchParams.get('agentId') || 'main';
        const path = url.searchParams.get('path');

        if (!path && agentId === 'main') {
          return {
            ok: true,
            json: async () => ({
              ok: true,
              entries: [
                { name: 'src', path: 'src', type: 'directory' as const, children: null },
              ],
              workspaceInfo: { isCustomWorkspace: false, rootPath: '/workspace-main' },
            }),
          } as Response;
        }

        if (path === 'src' && agentId === 'main') {
          return {
            ok: true,
            json: async () => ({
              ok: true,
              entries: [
                { name: 'index.ts', path: 'src/index.ts', type: 'file' as const, children: null },
              ],
            }),
          } as Response;
        }

        if (!path && agentId === 'research') {
          return {
            ok: true,
            json: async () => ({
              ok: true,
              entries: [
                { name: 'notes', path: 'notes', type: 'directory' as const, children: null },
              ],
              workspaceInfo: { isCustomWorkspace: true, rootPath: '/workspace-research' },
            }),
          } as Response;
        }

        if (path === 'notes' && agentId === 'research') {
          return {
            ok: true,
            json: async () => ({
              ok: true,
              entries: [
                { name: 'todo.md', path: 'notes/todo.md', type: 'file' as const, children: null },
              ],
            }),
          } as Response;
        }

        return {
          ok: false,
          status: 404,
          json: async () => ({ ok: false, error: 'Not found' }),
        } as Response;
      });

      const { result, rerender } = renderHook(
        ({ agentId }) => useFileTree(agentId),
        { initialProps: { agentId: 'main' } },
      );

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
        expect(result.current.entries.map((entry) => entry.path)).toEqual(['src']);
      });

      const staleRefresh = result.current.refresh;

      rerender({ agentId: 'research' });

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
        expect(result.current.entries.map((entry) => entry.path)).toEqual(['notes']);
        expect(result.current.selectedPath).toBe('notes/todo.md');
      });

      const callsBeforeStaleRefresh = mockFetch.mock.calls.length;

      act(() => {
        staleRefresh('main');
      });

      expect(mockFetch.mock.calls).toHaveLength(callsBeforeStaleRefresh);
      expect(result.current.loading).toBe(false);
      expect(result.current.entries.map((entry) => entry.path)).toEqual(['notes']);
      expect(result.current.selectedPath).toBe('notes/todo.md');
    });

    it('stores late file selections under the originating agent without changing the active tree', async () => {
      const { store, mock } = createLocalStorageMock({
        [getWorkspaceStorageKey('file-tree-expanded', 'main')]: JSON.stringify(['src']),
        [getWorkspaceStorageKey('file-tree-selected', 'main')]: 'src/index.ts',
        [getWorkspaceStorageKey('file-tree-expanded', 'research')]: JSON.stringify(['notes']),
        [getWorkspaceStorageKey('file-tree-selected', 'research')]: 'notes/todo.md',
      });
      vi.stubGlobal('localStorage', mock);

      const mockFetch = vi.mocked(fetch);
      mockFetch.mockImplementation(async (input) => {
        const url = getRequestUrl(input);
        const agentId = url.searchParams.get('agentId') || 'main';
        const path = url.searchParams.get('path');

        if (!path && agentId === 'main') {
          return {
            ok: true,
            json: async () => ({
              ok: true,
              entries: [
                { name: 'src', path: 'src', type: 'directory' as const, children: null },
              ],
              workspaceInfo: { isCustomWorkspace: false, rootPath: '/workspace-main' },
            }),
          } as Response;
        }

        if (path === 'src' && agentId === 'main') {
          return {
            ok: true,
            json: async () => ({
              ok: true,
              entries: [
                { name: 'index.ts', path: 'src/index.ts', type: 'file' as const, children: null },
              ],
            }),
          } as Response;
        }

        if (!path && agentId === 'research') {
          return {
            ok: true,
            json: async () => ({
              ok: true,
              entries: [
                { name: 'notes', path: 'notes', type: 'directory' as const, children: null },
              ],
              workspaceInfo: { isCustomWorkspace: true, rootPath: '/workspace-research' },
            }),
          } as Response;
        }

        if (path === 'notes' && agentId === 'research') {
          return {
            ok: true,
            json: async () => ({
              ok: true,
              entries: [
                { name: 'todo.md', path: 'notes/todo.md', type: 'file' as const, children: null },
              ],
            }),
          } as Response;
        }

        return {
          ok: false,
          status: 404,
          json: async () => ({ ok: false, error: 'Not found' }),
        } as Response;
      });

      const { result, rerender } = renderHook(
        ({ agentId }) => useFileTree(agentId),
        { initialProps: { agentId: 'main' } },
      );

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
        expect(result.current.selectedPath).toBe('src/index.ts');
      });

      const staleSelectFile = result.current.selectFile;

      rerender({ agentId: 'research' });

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
        expect(result.current.selectedPath).toBe('notes/todo.md');
      });

      act(() => {
        staleSelectFile('src/renamed.ts', 'main');
      });

      expect(result.current.selectedPath).toBe('notes/todo.md');
      expect(store.get(getWorkspaceStorageKey('file-tree-selected', 'main'))).toBe('src/renamed.ts');
      expect(store.get(getWorkspaceStorageKey('file-tree-selected', 'research'))).toBe('notes/todo.md');
    });
  });

  describe('regression: existing behavior unchanged', () => {
    it('still loads children successfully on valid paths', async () => {
      const mockFetch = vi.mocked(fetch);
      
      // Initial load
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: true,
          entries: [
            { name: 'src', path: 'src', type: 'directory', children: null },
          ],
          workspaceInfo: { isCustomWorkspace: false, rootPath: '/workspace' },
        }),
      } as Response);

      const { result } = renderHook(() => useFileTree());

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
      });

      // Toggle directory - succeeds
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: true,
          entries: [
            { name: 'index.ts', path: 'src/index.ts', type: 'file', children: null },
          ],
        }),
      } as Response);

      result.current.toggleDirectory('src');

      await waitFor(() => {
        expect(result.current.expandedPaths.has('src')).toBe(true);
        expect(result.current.entries.find((entry) => entry.path === 'src')?.children).toHaveLength(1);
      });
    });

    it('still handles network errors without evicting from cache', async () => {
      const mockFetch = vi.mocked(fetch);
      
      // Initial load
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: true,
          entries: [
            { name: 'src', path: 'src', type: 'directory', children: null },
          ],
          workspaceInfo: { isCustomWorkspace: false, rootPath: '/workspace' },
        }),
      } as Response);

      const { result } = renderHook(() => useFileTree());

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
      });

      // Toggle directory - network error
      mockFetch.mockRejectedValueOnce(new Error('Network error'));

      result.current.toggleDirectory('src');

      await waitFor(() => {
        // Path should still be in expandedPaths (might work on retry)
        expect(result.current.expandedPaths.has('src')).toBe(true);
      });
    });

    it('still collapses directories when toggled again', async () => {
      const mockFetch = vi.mocked(fetch);
      
      // Initial load
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: true,
          entries: [
            { name: 'src', path: 'src', type: 'directory', children: null },
          ],
          workspaceInfo: { isCustomWorkspace: false, rootPath: '/workspace' },
        }),
      } as Response);

      const { result } = renderHook(() => useFileTree());

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
      });

      // Expand directory
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: true,
          entries: [
            { name: 'index.ts', path: 'src/index.ts', type: 'file', children: null },
          ],
        }),
      } as Response);

      result.current.toggleDirectory('src');

      await waitFor(() => {
        expect(result.current.expandedPaths.has('src')).toBe(true);
      });

      // Collapse directory
      result.current.toggleDirectory('src');

      await waitFor(() => {
        expect(result.current.expandedPaths.has('src')).toBe(false);
      });
    });
  });

  describe('refreshing a directory that has expanded subfolders', () => {
    const dir = (path: string, children: TreeEntry[] | null = null): TreeEntry => ({
      name: path.split('/').pop()!,
      path,
      type: 'directory',
      children,
    });
    const file = (path: string): TreeEntry => ({
      name: path.split('/').pop()!,
      path,
      type: 'file',
      children: null,
    });

    it('keeps hydrated children when a newer root arrives first', async () => {
      vi.stubGlobal('localStorage', createLocalStorageMock({
        [getWorkspaceStorageKey('file-tree-expanded', 'main')]: '["docs"]',
      }).mock);
      const docs = createDeferred<Response>();
      vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ok: true, entries: [dir('docs')] }))
        .mockReturnValueOnce(docs.promise)
        .mockResolvedValueOnce(Response.json({ ok: true, entries: [dir('docs'), file('added')] }));
      const { result } = renderHook(() => useFileTree('main'));
      await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
      act(() => result.current.handleFileChange('added'));
      await waitFor(() => expect(result.current.entries).toHaveLength(2));
      await act(async () => { docs.resolve(Response.json({ ok: true, entries: [file('docs/a')] })); });
      expect(result.current.entries).toEqual([dir('docs', [file('docs/a')]), file('added')]);
    });

    it('does not restore stale siblings when another folder opens during hydration', async () => {
      vi.stubGlobal('localStorage', createLocalStorageMock({
        [getWorkspaceStorageKey('file-tree-expanded', 'main')]: '["docs"]',
      }).mock);
      const docs = createDeferred<Response>();
      const root = () => Response.json({ ok: true, entries: [dir('docs'), dir('misc')] });
      vi.mocked(fetch).mockResolvedValueOnce(root())
        .mockResolvedValueOnce(Response.json({ ok: true, entries: [file('docs/old')] }))
        .mockResolvedValueOnce(root()).mockReturnValueOnce(docs.promise)
        .mockResolvedValueOnce(Response.json({ ok: true, entries: [file('misc/b')] }));
      const { result } = renderHook(() => useFileTree('main'));
      await waitFor(() => expect(result.current.loading).toBe(false));
      act(() => result.current.refresh());
      await waitFor(() => expect(fetch).toHaveBeenCalledTimes(4));
      await act(async () => { await result.current.toggleDirectory('misc'); });
      await act(async () => { docs.resolve(Response.json({ ok: true, entries: [file('docs/new')] })); });
      expect(result.current.entries).toEqual([dir('docs', [file('docs/new')]), dir('misc', [file('misc/b')])]);
    });

    /** Serve one-level listings from a mutable map keyed by directory path, like the server does. */
    function serveListings(listings: Map<string, TreeEntry[]>) {
      vi.mocked(fetch).mockImplementation(async (input) => {
        const entries = listings.get(getRequestUrl(input).searchParams.get('path') ?? '');
        if (!entries) {
          return { ok: false, status: 404, json: async () => ({ ok: false, error: 'Directory not found' }) } as Response;
        }
        return {
          ok: true,
          json: async () => ({
            ok: true,
            entries,
            workspaceInfo: { isCustomWorkspace: false, rootPath: '/workspace' },
          }),
        } as Response;
      });
    }

    async function renderWithExpandedSubfolders(listings: Map<string, TreeEntry[]>) {
      serveListings(listings);
      const hook = renderHook(() => useFileTree());
      await waitFor(() => expect(hook.result.current.loading).toBe(false));

      for (const path of ['projects', 'projects/app', 'projects/app/src']) {
        await act(async () => {
          await hook.result.current.toggleDirectory(path);
        });
      }
      await waitFor(() => {
        expect(hook.result.current.expandedPaths.has('projects/app/src')).toBe(true);
      });
      return hook;
    }

    function childPaths(entries: TreeEntry[], path: string): string[] | null {
      for (const entry of entries) {
        if (entry.path === path) return entry.children?.map((child) => child.path) ?? null;
        if (entry.children) {
          const found = childPaths(entry.children, path);
          if (found) return found;
        }
      }
      return null;
    }

    function baseListings() {
      return new Map<string, TreeEntry[]>([
        ['', [dir('projects')]],
        ['projects', [dir('projects/app'), file('projects/readme.md')]],
        ['projects/app', [dir('projects/app/src'), file('projects/app/package.json')]],
        ['projects/app/src', [file('projects/app/src/index.ts')]],
      ]);
    }

    it('keeps the contents of expanded subfolders when a file appears next to them', async () => {
      const listings = baseListings();
      const { result } = await renderWithExpandedSubfolders(listings);

      listings.set('projects', [dir('projects/app'), file('projects/notes.md'), file('projects/readme.md')]);
      await act(async () => {
        result.current.handleFileChange('projects/notes.md');
      });

      await waitFor(() => {
        expect(childPaths(result.current.entries, 'projects')).toEqual([
          'projects/app',
          'projects/notes.md',
          'projects/readme.md',
        ]);
      });
      expect(childPaths(result.current.entries, 'projects/app')).toEqual([
        'projects/app/src',
        'projects/app/package.json',
      ]);
      expect(childPaths(result.current.entries, 'projects/app/src')).toEqual(['projects/app/src/index.ts']);
    });

    it('drops a subfolder that was deleted on disk and keeps its expanded siblings', async () => {
      const listings = baseListings();
      listings.set('projects', [dir('projects/app'), dir('projects/old'), file('projects/readme.md')]);
      const { result } = await renderWithExpandedSubfolders(listings);

      listings.set('projects', [dir('projects/app'), file('projects/readme.md')]);
      await act(async () => {
        result.current.handleFileChange('projects/old');
      });

      await waitFor(() => {
        expect(childPaths(result.current.entries, 'projects')).toEqual(['projects/app', 'projects/readme.md']);
      });
      expect(childPaths(result.current.entries, 'projects/app/src')).toEqual(['projects/app/src/index.ts']);
    });

    it('drops a deleted expanded subfolder together with its contents', async () => {
      const listings = baseListings();
      const { result } = await renderWithExpandedSubfolders(listings);

      listings.set('projects', [file('projects/readme.md')]);
      await act(async () => {
        result.current.handleFileChange('projects/app');
      });

      await waitFor(() => {
        expect(childPaths(result.current.entries, 'projects')).toEqual(['projects/readme.md']);
      });
      expect(childPaths(result.current.entries, 'projects/app')).toBeNull();
    });

    it('shows a folder that was replaced by a file as a file', async () => {
      const listings = baseListings();
      const { result } = await renderWithExpandedSubfolders(listings);

      listings.set('projects', [file('projects/app'), file('projects/readme.md')]);
      await act(async () => {
        result.current.handleFileChange('projects/app');
      });

      await waitFor(() => {
        const projects = result.current.entries.find((entry) => entry.path === 'projects');
        expect(projects?.children?.find((child) => child.path === 'projects/app')).toMatchObject({
          type: 'file',
          children: null,
        });
      });
    });

    it('keeps the contents of expanded top-level folders when a root file changes', async () => {
      const listings = baseListings();
      const { result } = await renderWithExpandedSubfolders(listings);

      listings.set('', [dir('projects'), file('notes.md')]);
      await act(async () => {
        result.current.handleFileChange('notes.md');
      });

      await waitFor(() => {
        expect(result.current.entries.map((entry) => entry.path)).toEqual(['projects', 'notes.md']);
      });
      expect(childPaths(result.current.entries, 'projects/app/src')).toEqual(['projects/app/src/index.ts']);
    });

    describe('a closed folder that held open folders', () => {
      function teamListings() {
        return new Map<string, TreeEntry[]>([
          ['', [dir('projects')]],
          ['projects', [dir('projects/team')]],
          ['projects/team', [dir('projects/team/assets'), dir('projects/team/docs'), file('projects/team/notes.md')]],
          ['projects/team/assets', [file('projects/team/assets/logo.png')]],
          ['projects/team/docs', [dir('projects/team/docs/old'), file('projects/team/docs/guide.md')]],
          ['projects/team/docs/old', [file('projects/team/docs/old/v1.md')]],
        ]);
      }

      async function openThenCloseTeam(listings: Map<string, TreeEntry[]>, open: string[]) {
        serveListings(listings);
        const hook = renderHook(() => useFileTree());
        await waitFor(() => expect(hook.result.current.loading).toBe(false));
        for (const path of open) {
          await act(async () => {
            await hook.result.current.toggleDirectory(path);
          });
        }

        // Only team is closed; projects and the folders inside team stay open in the remembered state.
        await act(async () => {
          await hook.result.current.toggleDirectory('projects/team');
        });
        expect(hook.result.current.expandedPaths.has('projects/team')).toBe(false);

        // A root file changes, so the root refresh clears what team held.
        listings.set('', [dir('projects'), file('notes.md')]);
        await act(async () => {
          hook.result.current.handleFileChange('notes.md');
        });
        await waitFor(() => {
          expect(hook.result.current.entries.map((entry) => entry.path)).toEqual(['projects', 'notes.md']);
        });
        expect(childPaths(hook.result.current.entries, 'projects/team')).toBeNull();
        return hook;
      }

      function listedPaths() {
        return vi.mocked(fetch).mock.calls.map(([input]) => getRequestUrl(input).searchParams.get('path') ?? '');
      }

      it('lists the folders that were open inside it when it is opened again, a folder before the ones in it', async () => {
        const listings = teamListings();
        const { result } = await openThenCloseTeam(listings, [
          'projects',
          'projects/team',
          'projects/team/docs',
          'projects/team/docs/old',
        ]);
        expect(result.current.expandedPaths.has('projects/team/docs')).toBe(true);
        expect(result.current.expandedPaths.has('projects/team/docs/old')).toBe(true);

        vi.mocked(fetch).mockClear();
        await act(async () => {
          await result.current.toggleDirectory('projects/team');
        });

        await waitFor(() => {
          expect(childPaths(result.current.entries, 'projects/team/docs/old')).toEqual(['projects/team/docs/old/v1.md']);
        });
        expect(childPaths(result.current.entries, 'projects/team/docs')).toEqual([
          'projects/team/docs/old',
          'projects/team/docs/guide.md',
        ]);
        expect(listedPaths()).toEqual(['projects/team', 'projects/team/docs', 'projects/team/docs/old']);
        expect(result.current.loadingPaths.size).toBe(0);
        // They are still open, so the first click on one closes it.
        expect(result.current.expandedPaths.has('projects/team/docs')).toBe(true);
        expect(result.current.expandedPaths.has('projects/team/docs/old')).toBe(true);
      });

      it('leaves the folders the user closed inside it unloaded', async () => {
        const listings = teamListings();
        const { result } = await openThenCloseTeam(listings, [
          'projects',
          'projects/team',
          'projects/team/assets',
          'projects/team/docs',
          'projects/team/docs/old',
        ]);
        // Open team again, then close assets and docs/old on purpose, and team after them.
        for (const path of [
          'projects/team',
          'projects/team/assets',
          'projects/team/docs/old',
          'projects/team',
        ]) {
          await act(async () => {
            await result.current.toggleDirectory(path);
          });
        }
        expect(result.current.expandedPaths.has('projects/team')).toBe(false);
        expect(result.current.expandedPaths.has('projects/team/assets')).toBe(false);
        expect(result.current.expandedPaths.has('projects/team/docs/old')).toBe(false);

        // The root is refreshed while team is closed, so team is cleared once more.
        listings.set('', [dir('projects'), file('notes.md'), file('todo.md')]);
        await act(async () => {
          result.current.handleFileChange('todo.md');
        });
        await waitFor(() => {
          expect(result.current.entries.map((entry) => entry.path)).toEqual(['projects', 'notes.md', 'todo.md']);
        });
        expect(childPaths(result.current.entries, 'projects/team')).toBeNull();

        vi.mocked(fetch).mockClear();
        await act(async () => {
          await result.current.toggleDirectory('projects/team');
        });

        await waitFor(() => {
          expect(childPaths(result.current.entries, 'projects/team/docs')).toEqual([
            'projects/team/docs/old',
            'projects/team/docs/guide.md',
          ]);
        });
        expect(listedPaths()).toEqual(['projects/team', 'projects/team/docs']);
        expect(childPaths(result.current.entries, 'projects/team/assets')).toBeNull();
        expect(childPaths(result.current.entries, 'projects/team/docs/old')).toBeNull();
      });

      it('does not reach a remembered open folder that sits under a folder that is closed', async () => {
        const listings = teamListings();
        const { result } = await openThenCloseTeam(listings, [
          'projects',
          'projects/team',
          'projects/team/docs',
          'projects/team/docs/old',
        ]);
        // Open team again, then close docs on purpose (old stays remembered as open under it), and team after it.
        for (const path of ['projects/team', 'projects/team/docs', 'projects/team']) {
          await act(async () => {
            await result.current.toggleDirectory(path);
          });
        }
        expect(result.current.expandedPaths.has('projects/team')).toBe(false);
        expect(result.current.expandedPaths.has('projects/team/docs')).toBe(false);
        expect(result.current.expandedPaths.has('projects/team/docs/old')).toBe(true);

        // The root is refreshed while team is closed, so team is cleared once more.
        listings.set('', [dir('projects'), file('notes.md'), file('todo.md')]);
        await act(async () => {
          result.current.handleFileChange('todo.md');
        });
        await waitFor(() => {
          expect(result.current.entries.map((entry) => entry.path)).toEqual(['projects', 'notes.md', 'todo.md']);
        });

        vi.mocked(fetch).mockClear();
        await act(async () => {
          await result.current.toggleDirectory('projects/team');
        });

        await waitFor(() => {
          expect(childPaths(result.current.entries, 'projects/team')).not.toBeNull();
        });
        expect(listedPaths()).toEqual(['projects/team']);
        expect(childPaths(result.current.entries, 'projects/team/docs')).toBeNull();
      });

      it('lists them too when the folder is opened by revealing a path inside it', async () => {
        const listings = teamListings();
        const { result } = await openThenCloseTeam(listings, ['projects', 'projects/team', 'projects/team/docs']);

        vi.mocked(fetch).mockClear();
        await act(async () => {
          await result.current.revealPath('projects/team/notes.md', 'file');
        });

        await waitFor(() => {
          expect(childPaths(result.current.entries, 'projects/team/docs')).toEqual([
            'projects/team/docs/old',
            'projects/team/docs/guide.md',
          ]);
        });
        expect(result.current.selectedPath).toBe('projects/team/notes.md');
        expect(result.current.expandedPaths.has('projects/team')).toBe(true);
        expect(result.current.expandedPaths.has('projects/team/docs')).toBe(true);
      });
    });

    describe('revealing a path', () => {
      const deepListings = () => new Map<string, TreeEntry[]>([
        ['', [dir('docs'), file('notes.md')]],
        ['docs', [dir('docs/guides'), file('docs/api.md')]],
        ['docs/guides', [dir('docs/guides/setup')]],
        ['docs/guides/setup', [file('docs/guides/setup/linux.md')]],
      ]);
      const deepFile = 'docs/guides/setup/linux.md';

      it('lists every folder on the way to it, not only the first', async () => {
        serveListings(deepListings());
        const { result } = renderHook(() => useFileTree());
        await waitFor(() => expect(result.current.loading).toBe(false));

        await act(async () => {
          await result.current.revealPath(deepFile, 'file');
        });
        expect(childPaths(result.current.entries, 'docs')).toEqual(['docs/guides', 'docs/api.md']);
        expect(childPaths(result.current.entries, 'docs/guides')).toEqual(['docs/guides/setup']);
        expect(childPaths(result.current.entries, 'docs/guides/setup')).toEqual([deepFile]);
        expect(result.current.selectedPath).toBe(deepFile);

        // What is there already is not listed again.
        vi.mocked(fetch).mockClear();
        await act(async () => {
          expect(await result.current.revealPath(deepFile, 'file')).toBe(true);
        });
        expect(fetch).not.toHaveBeenCalled();
      });

      it('says when a folder on the way could not be listed', async () => {
        const listings = deepListings();
        listings.delete('docs/guides');
        serveListings(listings);
        const { result } = renderHook(() => useFileTree());
        await waitFor(() => expect(result.current.loading).toBe(false));
        await act(async () => {
          expect(await result.current.revealPath('docs/guides', 'directory')).toBe(false);
        });
      });

      it('lists what a folder holds when the folder itself is revealed', async () => {
        serveListings(deepListings());
        const { result } = renderHook(() => useFileTree());
        await waitFor(() => expect(result.current.loading).toBe(false));
        await act(async () => {
          await result.current.revealPath('docs/guides/setup', 'directory');
        });
        expect(childPaths(result.current.entries, 'docs/guides/setup')).toEqual([deepFile]);
      });

      it('shows it when it is asked for while the tree is still loading, as when a phone opens the panel', async () => {
        const listings = deepListings();
        serveListings(listings);
        const serve = vi.mocked(fetch).getMockImplementation()!;
        const root = createDeferred<void>();
        vi.mocked(fetch).mockImplementation(async (input, init) => {
          if (!getRequestUrl(input).searchParams.get('path')) await root.promise;
          return serve(input, init);
        });
        const { result } = renderHook(() => useFileTree());
        await act(async () => {
          await result.current.revealPath(deepFile, 'file');
        });
        expect(result.current.loading).toBe(true);
        await act(async () => {
          root.resolve();
        });
        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(childPaths(result.current.entries, 'docs/guides/setup')).toEqual([deepFile]);
        expect(result.current.selectedPath).toBe(deepFile);
      });

      it('selects a folder only when asked to, and never over a newer choice', async () => {
        const listings = deepListings();
        serveListings(listings);
        const serve = vi.mocked(fetch).getMockImplementation()!;
        const { result } = renderHook(() => useFileTree());
        await waitFor(() => expect(result.current.loading).toBe(false));
        await act(async () => {
          await result.current.revealPath('docs', 'directory');
        });
        expect(result.current.selectedPath).toBeFalsy();
        await act(async () => {
          await result.current.revealPath('docs', 'directory', 'main', { select: true });
        });
        expect(result.current.selectedPath).toBe('docs');

        const guides = createDeferred<void>();
        vi.mocked(fetch).mockImplementation(async (input, init) => {
          if (getRequestUrl(input).searchParams.get('path') === 'docs/guides') await guides.promise;
          return serve(input, init);
        });
        let slow!: Promise<boolean>;
        act(() => {
          slow = result.current.revealPath('docs/guides', 'directory', 'main', { select: true });
        });
        act(() => result.current.selectFile('notes.md'));
        await act(async () => {
          guides.resolve();
          await slow;
        });
        expect(childPaths(result.current.entries, 'docs/guides')).toEqual(['docs/guides/setup']);
        expect(result.current.selectedPath).toBe('notes.md');
      });

      // The deep file takes longer to get to, so one of these ends in the other order than it began.
      it.each([[deepFile, 'docs/api.md'], ['docs/api.md', deepFile]])('asked for %s and then %s, ends on the second', async (first, second) => {
        serveListings(deepListings());
        const { result } = renderHook(() => useFileTree());
        await waitFor(() => expect(result.current.loading).toBe(false));
        await act(async () => {
          await Promise.all([result.current.revealPath(first, 'file'), result.current.revealPath(second, 'file')]);
        });
        expect(result.current.selectedPath).toBe(second);
      });

      it('leaves the tree of another agent alone when the agent changes on the way', async () => {
        const { store, mock } = createLocalStorageMock();
        vi.stubGlobal('localStorage', mock);
        serveListings(deepListings());
        const serve = vi.mocked(fetch).getMockImplementation()!;
        const { result, rerender } = renderHook(({ agent }) => useFileTree(agent), { initialProps: { agent: 'main' } });
        await waitFor(() => expect(result.current.loading).toBe(false));

        const docs = createDeferred<void>();
        vi.mocked(fetch).mockImplementation(async (input, init) => {
          const { searchParams } = getRequestUrl(input);
          if (searchParams.get('agentId') === 'main' && searchParams.get('path') === 'docs') await docs.promise;
          return serve(input, init);
        });
        let revealed!: Promise<boolean>;
        act(() => {
          revealed = result.current.revealPath(deepFile, 'file');
        });
        rerender({ agent: 'research' });
        await waitFor(() => expect(result.current.loading).toBe(false));
        await act(async () => {
          docs.resolve();
          await revealed;
        });
        expect(result.current.selectedPath).toBeNull();
        expect([...result.current.expandedPaths]).toEqual([]);
        // The agent it was asked for finds the file selected on the next visit.
        expect(store.get(getWorkspaceStorageKey('file-tree-selected', 'main'))).toBe(deepFile);
      });
    });

    describe('a folder that is closed', () => {
      const listing = (entries: TreeEntry[]) => ({
        ok: true,
        json: async () => ({ ok: true, entries }),
      } as Response);

      async function renderWithClosedDocs(listings: Map<string, TreeEntry[]>) {
        serveListings(listings);
        const hook = renderHook(() => useFileTree());
        await waitFor(() => expect(hook.result.current.loading).toBe(false));

        await act(async () => {
          await hook.result.current.toggleDirectory('docs');
        });
        await waitFor(() => expect(childPaths(hook.result.current.entries, 'docs')).toEqual(['docs/old.md']));
        return hook;
      }

      it('reads its contents again when it is opened after the tree was refreshed', async () => {
        const listings = new Map<string, TreeEntry[]>([
          ['', [dir('docs')]],
          ['docs', [file('docs/old.md')]],
        ]);
        const { result } = await renderWithClosedDocs(listings);

        await act(async () => {
          await result.current.toggleDirectory('docs');
        });
        expect(result.current.expandedPaths.has('docs')).toBe(false);

        // While docs is closed an agent replaces old.md with new.md and adds a file at the top.
        listings.set('docs', [file('docs/new.md')]);
        listings.set('', [dir('docs'), file('notes.md')]);
        await act(async () => {
          result.current.handleFileChange('notes.md');
        });
        await waitFor(() => {
          expect(result.current.entries.map((entry) => entry.path)).toEqual(['docs', 'notes.md']);
        });

        await act(async () => {
          await result.current.toggleDirectory('docs');
        });

        await waitFor(() => {
          expect(childPaths(result.current.entries, 'docs')).toEqual(['docs/new.md']);
        });
      });

      it('starts over even when it was closed only after the refresh was asked for', async () => {
        const listings = new Map<string, TreeEntry[]>([
          ['', [dir('docs')]],
          ['docs', [file('docs/old.md')]],
        ]);
        const { result } = await renderWithClosedDocs(listings);

        // The root is listed again, and docs is closed before that answer lands.
        const rootAnswer = createDeferred<Response>();
        vi.mocked(fetch).mockImplementation(async () => await rootAnswer.promise);
        act(() => {
          result.current.handleFileChange('notes.md');
        });
        await act(async () => {
          await result.current.toggleDirectory('docs');
        });
        expect(result.current.expandedPaths.has('docs')).toBe(false);

        await act(async () => {
          rootAnswer.resolve(listing([dir('docs'), file('notes.md')]));
          await Promise.resolve();
        });

        await waitFor(() => {
          expect(result.current.entries.map((entry) => entry.path)).toEqual(['docs', 'notes.md']);
        });
        expect(childPaths(result.current.entries, 'docs')).toBeNull();
      });
    });

    it('publishes only the newest answer when two refreshes of a folder overlap', async () => {
      const listings = baseListings();
      const { result } = await renderWithExpandedSubfolders(listings);

      // Two refreshes of projects are out at once, and the older one answers last.
      const older = createDeferred<Response>();
      const newer = createDeferred<Response>();
      const slots = [older, newer];
      vi.mocked(fetch).mockImplementation(async () => await slots.shift()!.promise);
      const listing = (entries: TreeEntry[]) => ({ ok: true, json: async () => ({ ok: true, entries }) } as Response);

      act(() => {
        result.current.handleFileChange('projects/a.md');
      });
      act(() => {
        result.current.handleFileChange('projects/b.md');
      });
      await waitFor(() => expect(slots).toHaveLength(0));

      await act(async () => {
        newer.resolve(listing([dir('projects/app'), file('projects/b.md'), file('projects/readme.md')]));
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(childPaths(result.current.entries, 'projects')).toEqual([
          'projects/app',
          'projects/b.md',
          'projects/readme.md',
        ]);
      });

      await act(async () => {
        older.resolve(listing([dir('projects/app'), file('projects/a.md'), file('projects/readme.md')]));
        await Promise.resolve();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(childPaths(result.current.entries, 'projects')).toEqual([
        'projects/app',
        'projects/b.md',
        'projects/readme.md',
      ]);
    });

    describe('answers that are out of date by the time they arrive', () => {
      const answer = (entries: TreeEntry[]) => ({ ok: true, json: async () => ({ ok: true, entries }) } as Response);
      const notFound = () => ({
        ok: false,
        status: 404,
        json: async () => ({ ok: false, error: 'Directory not found' }),
      } as Response);

      async function renderWithLoadedDocs(listings: Map<string, TreeEntry[]>) {
        serveListings(listings);
        const hook = renderHook(() => useFileTree());
        await waitFor(() => expect(hook.result.current.loading).toBe(false));
        await act(async () => {
          await hook.result.current.toggleDirectory('docs');
        });
        await waitFor(() => expect(childPaths(hook.result.current.entries, 'docs')).toEqual(['docs/old.md']));
        return hook;
      }

      it('reads a closed folder again when it is opened, even inside an open folder that a refresh kept', async () => {
        const listings = new Map<string, TreeEntry[]>([
          ['', [dir('projects')]],
          ['projects', [dir('projects/app'), dir('projects/docs')]],
          ['projects/app', [file('projects/app/main.ts')]],
          ['projects/docs', [file('projects/docs/old.md')]],
        ]);
        serveListings(listings);
        const { result } = renderHook(() => useFileTree());
        await waitFor(() => expect(result.current.loading).toBe(false));
        for (const path of ['projects', 'projects/app', 'projects/docs']) {
          await act(async () => {
            await result.current.toggleDirectory(path);
          });
        }
        await waitFor(() => {
          expect(childPaths(result.current.entries, 'projects/docs')).toEqual(['projects/docs/old.md']);
        });

        // Only docs is closed; projects and app stay open.
        await act(async () => {
          await result.current.toggleDirectory('projects/docs');
        });

        // An agent replaces old.md with new.md and adds a file at the top, which lists the root again.
        listings.set('projects/docs', [file('projects/docs/new.md')]);
        listings.set('', [dir('projects'), file('notes.md')]);
        await act(async () => {
          result.current.handleFileChange('notes.md');
        });
        await waitFor(() => {
          expect(result.current.entries.map((entry) => entry.path)).toEqual(['projects', 'notes.md']);
        });

        // The folder that is still open keeps what it showed; the closed one starts over.
        expect(childPaths(result.current.entries, 'projects/app')).toEqual(['projects/app/main.ts']);
        expect(childPaths(result.current.entries, 'projects/docs')).toBeNull();

        await act(async () => {
          await result.current.toggleDirectory('projects/docs');
        });
        await waitFor(() => {
          expect(childPaths(result.current.entries, 'projects/docs')).toEqual(['projects/docs/new.md']);
        });
      });

      it('leaves a folder that a newer refresh found again when an older request hears late that it was gone', async () => {
        const { result } = await renderWithLoadedDocs(new Map<string, TreeEntry[]>([
          ['', [dir('docs')]],
          ['docs', [file('docs/old.md')]],
        ]));

        // The first refresh of docs asked while it was gone, the second after it was recreated.
        const lateNotFound = createDeferred<Response>();
        const recreated = createDeferred<Response>();
        const slots = [lateNotFound, recreated];
        vi.mocked(fetch).mockImplementation(async () => await slots.shift()!.promise);
        act(() => {
          result.current.handleFileChange('docs/a.md');
        });
        act(() => {
          result.current.handleFileChange('docs/b.md');
        });
        await waitFor(() => expect(slots).toHaveLength(0));

        await act(async () => {
          recreated.resolve(answer([file('docs/new.md')]));
          await Promise.resolve();
        });
        await waitFor(() => expect(childPaths(result.current.entries, 'docs')).toEqual(['docs/new.md']));

        await act(async () => {
          lateNotFound.resolve(notFound());
          await Promise.resolve();
          await new Promise((resolve) => setTimeout(resolve, 0));
        });

        expect(result.current.expandedPaths.has('docs')).toBe(true);
        expect(childPaths(result.current.entries, 'docs')).toEqual(['docs/new.md']);
      });

      it('still clears a folder when the newest refresh of it finds it gone', async () => {
        const listings = new Map<string, TreeEntry[]>([
          ['', [dir('docs')]],
          ['docs', [file('docs/old.md')]],
        ]);
        const { result } = await renderWithLoadedDocs(listings);

        listings.delete('docs');
        await act(async () => {
          result.current.handleFileChange('docs/old.md');
        });

        await waitFor(() => expect(result.current.expandedPaths.has('docs')).toBe(false));
        expect(childPaths(result.current.entries, 'docs')).toBeNull();
      });

      it('drops a refresh that went out before the hidden-files filter changed', async () => {
        const visible = [file('notes.md')];
        const withHidden = [file('.env.example'), file('notes.md')];
        let heldRefresh: ReturnType<typeof createDeferred<Response>> | null = null;
        vi.mocked(fetch).mockImplementation(async (input) => {
          const showHidden = getRequestUrl(input).searchParams.get('showHidden') === 'true';
          if (showHidden && heldRefresh) {
            const held = heldRefresh;
            heldRefresh = null;
            return await held.promise;
          }
          return answer(showHidden ? withHidden : visible);
        });
        const { result, rerender } = renderHook(
          ({ hidden }) => useFileTree('main', hidden),
          { initialProps: { hidden: true } },
        );
        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(result.current.entries.map((entry) => entry.path)).toEqual(['.env.example', 'notes.md']);

        // A refresh goes out with hidden files shown, and they are turned off before it answers.
        const held = createDeferred<Response>();
        heldRefresh = held;
        act(() => {
          result.current.handleFileChange('notes.md');
        });
        rerender({ hidden: false });
        await waitFor(() => {
          expect(result.current.entries.map((entry) => entry.path)).toEqual(['notes.md']);
        });

        await act(async () => {
          held.resolve(answer(withHidden));
          await Promise.resolve();
          await new Promise((resolve) => setTimeout(resolve, 0));
        });

        expect(result.current.entries.map((entry) => entry.path)).toEqual(['notes.md']);
      });

      it('stops a catch-up that is under way when the hidden-files filter changes, so it asks for nothing with the old filter', async () => {
        const requests: Array<{ dir: string; showHidden: boolean }> = [];
        const rootAnswer = createDeferred<Response>();
        let holdRoot = false;
        vi.mocked(fetch).mockImplementation(async (input) => {
          const url = getRequestUrl(input);
          const dirPath = url.searchParams.get('path') ?? '';
          const showHidden = url.searchParams.get('showHidden') === 'true';
          requests.push({ dir: dirPath, showHidden });
          if (holdRoot && dirPath === '' && showHidden) {
            holdRoot = false;
            return await rootAnswer.promise;
          }
          if (dirPath === '') return answer(showHidden ? [dir('docs'), file('.env.example')] : [dir('docs')]);
          return answer([file(`${dirPath}/a.md`)]);
        });
        const { result, rerender } = renderHook(
          ({ hidden }) => useFileTree('main', hidden),
          { initialProps: { hidden: true } },
        );
        await waitFor(() => expect(result.current.loading).toBe(false));
        await act(async () => {
          await result.current.toggleDirectory('docs');
        });
        await waitFor(() => expect(childPaths(result.current.entries, 'docs')).toEqual(['docs/a.md']));

        // The catch-up after a reconnect has docs still to list when hidden files are turned off.
        holdRoot = true;
        let catchUp!: Promise<void>;
        act(() => {
          catchUp = result.current.refreshOpenDirectories();
        });
        await waitFor(() => expect(holdRoot).toBe(false));
        rerender({ hidden: false });
        await waitFor(() => expect(result.current.loading).toBe(false));
        const requestsBeforeAnswer = requests.length;

        await act(async () => {
          rootAnswer.resolve(answer([dir('docs'), file('.env.example')]));
          await catchUp;
        });

        expect(requests.slice(requestsBeforeAnswer).filter((request) => request.showHidden)).toEqual([]);
        expect(result.current.entries.map((entry) => entry.path)).toEqual(['docs']);
      });

      it('does not keep the listing of a folder that was closed before its reconnect listing arrived', async () => {
        const listings = new Map<string, TreeEntry[]>([
          ['', [dir('projects')]],
          ['projects', [dir('projects/docs'), file('projects/readme.md')]],
          ['projects/docs', [file('projects/docs/old.md')]],
        ]);
        serveListings(listings);
        const { result } = renderHook(() => useFileTree());
        await waitFor(() => expect(result.current.loading).toBe(false));
        for (const path of ['projects', 'projects/docs']) {
          await act(async () => {
            await result.current.toggleDirectory(path);
          });
        }
        await waitFor(() => {
          expect(childPaths(result.current.entries, 'projects/docs')).toEqual(['projects/docs/old.md']);
        });

        // The catch-up after a reconnect: the root and projects answer at once, docs is still on its way.
        const docsAnswer = createDeferred<Response>();
        vi.mocked(fetch).mockImplementation(async (input) => {
          const dirPath = getRequestUrl(input).searchParams.get('path') ?? '';
          if (dirPath === 'projects/docs') return await docsAnswer.promise;
          return answer(dirPath === ''
            ? [dir('projects')]
            : [dir('projects/docs'), file('projects/new.md'), file('projects/readme.md')]);
        });
        let catchUp!: Promise<void>;
        act(() => {
          catchUp = result.current.refreshOpenDirectories();
        });
        await waitFor(() => {
          expect(childPaths(result.current.entries, 'projects')).toEqual([
            'projects/docs',
            'projects/new.md',
            'projects/readme.md',
          ]);
        });

        // docs is closed before its listing arrives.
        await act(async () => {
          await result.current.toggleDirectory('projects/docs');
        });
        await act(async () => {
          docsAnswer.resolve(answer([file('projects/docs/new.md')]));
          await catchUp;
        });
        expect(childPaths(result.current.entries, 'projects/docs')).toBeNull();

        // Opening it reads it.
        vi.mocked(fetch).mockImplementation(async () => answer([file('projects/docs/newest.md')]));
        await act(async () => {
          await result.current.toggleDirectory('projects/docs');
        });
        await waitFor(() => {
          expect(childPaths(result.current.entries, 'projects/docs')).toEqual(['projects/docs/newest.md']);
        });
      });
    });

    describe('after the panel renamed, moved, trashed or restored something', () => {
      function projectListings() {
        return new Map<string, TreeEntry[]>([
          ['', [dir('projects')]],
          ['projects', [dir('projects/app'), dir('projects/lib'), file('projects/readme.md')]],
          ['projects/app', [dir('projects/app/src'), file('projects/app/package.json')]],
          ['projects/app/src', [file('projects/app/src/index.ts')]],
          ['projects/lib', [file('projects/lib/util.ts')]],
        ]);
      }

      /** Every folder is open: projects, app, app/src and lib. `renders` records what each render showed. */
      async function renderWithOpenProjects(listings: Map<string, TreeEntry[]>) {
        serveListings(listings);
        const renders: { loading: boolean; entryCount: number }[] = [];
        const hook = renderHook(() => {
          const api = useFileTree();
          renders.push({ loading: api.loading, entryCount: api.entries.length });
          return api;
        });
        await waitFor(() => expect(hook.result.current.loading).toBe(false));
        for (const path of ['projects', 'projects/app', 'projects/app/src', 'projects/lib']) {
          await act(async () => {
            await hook.result.current.toggleDirectory(path);
          });
        }
        await waitFor(() => expect(childPaths(hook.result.current.entries, 'projects/lib')).toEqual(['projects/lib/util.ts']));
        return { ...hook, renders };
      }

      function listedPaths() {
        return vi.mocked(fetch).mock.calls.map(([input]) => getRequestUrl(input).searchParams.get('path') ?? '');
      }

      it('renames an open folder in place: it stays open with its contents, and only its parent and itself are read', async () => {
        const listings = projectListings();
        const { result, renders } = await renderWithOpenProjects(listings);

        listings.set('projects', [dir('projects/lib'), dir('projects/web'), file('projects/readme.md')]);
        listings.set('projects/web', listings.get('projects/app')!.map((entry) => (
          { ...entry, path: entry.path.replace('projects/app', 'projects/web') }
        )));
        listings.set('projects/web/src', [file('projects/web/src/index.ts')]);
        listings.delete('projects/app');
        listings.delete('projects/app/src');
        vi.mocked(fetch).mockClear();
        renders.length = 0;

        await act(async () => {
          await result.current.applyPathChange('projects/app', 'projects/web', 'main');
        });

        expect(listedPaths().sort()).toEqual(['projects', 'projects/web', 'projects/web/src']);
        expect([...result.current.expandedPaths].sort()).toEqual([
          'projects',
          'projects/lib',
          'projects/web',
          'projects/web/src',
        ]);
        expect(childPaths(result.current.entries, 'projects')).toEqual([
          'projects/lib',
          'projects/web',
          'projects/readme.md',
        ]);
        expect(childPaths(result.current.entries, 'projects/web')).toEqual([
          'projects/web/src',
          'projects/web/package.json',
        ]);
        expect(childPaths(result.current.entries, 'projects/web/src')).toEqual(['projects/web/src/index.ts']);
        // The sibling kept what it held, and the tree never went back to loading.
        expect(childPaths(result.current.entries, 'projects/lib')).toEqual(['projects/lib/util.ts']);
        expect(renders.length).toBeGreaterThan(0);
        expect(renders.every((render) => !render.loading && render.entryCount > 0)).toBe(true);
      });

      it('moves a folder into another open folder: both parents are read and it stays open there', async () => {
        const listings = projectListings();
        const { result } = await renderWithOpenProjects(listings);

        listings.set('projects', [dir('projects/lib'), file('projects/readme.md')]);
        listings.set('projects/lib', [dir('projects/lib/app'), file('projects/lib/util.ts')]);
        listings.set('projects/lib/app', [dir('projects/lib/app/src'), file('projects/lib/app/package.json')]);
        listings.set('projects/lib/app/src', [file('projects/lib/app/src/index.ts')]);
        listings.delete('projects/app');
        listings.delete('projects/app/src');
        vi.mocked(fetch).mockClear();

        await act(async () => {
          await result.current.applyPathChange('projects/app', 'projects/lib/app', 'main');
        });

        expect(listedPaths().sort()).toEqual(['projects', 'projects/lib', 'projects/lib/app', 'projects/lib/app/src']);
        expect(result.current.expandedPaths.has('projects/app')).toBe(false);
        expect(result.current.expandedPaths.has('projects/lib/app/src')).toBe(true);
        expect(childPaths(result.current.entries, 'projects/lib')).toEqual(['projects/lib/app', 'projects/lib/util.ts']);
        expect(childPaths(result.current.entries, 'projects/lib/app/src')).toEqual(['projects/lib/app/src/index.ts']);
      });

      it('lists the root for a .trash the tree does not hold yet, and drops the open state of a permanent delete', async () => {
        const listings = projectListings();
        const { result } = await renderWithOpenProjects(listings);

        listings.set('', [dir('.trash'), dir('projects')]);
        listings.set('projects', [dir('projects/lib'), file('projects/readme.md')]);
        listings.delete('projects/app');
        listings.delete('projects/app/src');
        vi.mocked(fetch).mockClear();

        await act(async () => {
          await result.current.applyPathChange('projects/app', '.trash/app-1', 'main');
        });

        expect(listedPaths().sort()).toEqual(['', 'projects']);
        expect(result.current.entries.map((entry) => entry.path)).toEqual(['.trash', 'projects']);
        // The open state follows the folder into the trash, so an undo brings it back open.
        expect(result.current.expandedPaths.has('.trash/app-1/src')).toBe(true);
        expect(result.current.expandedPaths.has('projects/app/src')).toBe(false);

        await act(async () => {
          await result.current.applyPathChange('projects/lib', '', 'main');
        });
        expect(result.current.expandedPaths.has('projects/lib')).toBe(false);
        expect([...result.current.expandedPaths].some((path) => path.startsWith('/'))).toBe(false);
      });

      it('ignores a change that finished for another workspace', async () => {
        const listings = projectListings();
        const { result } = await renderWithOpenProjects(listings);
        vi.mocked(fetch).mockClear();

        await act(async () => {
          await result.current.applyPathChange('projects/app', 'projects/web', 'other-agent');
        });

        expect(listedPaths()).toEqual([]);
        expect(result.current.expandedPaths.has('projects/app')).toBe(true);
      });
    });
  });
});
