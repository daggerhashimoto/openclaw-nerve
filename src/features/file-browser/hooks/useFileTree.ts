import { useState, useCallback, useEffect, useRef } from 'react';
import { getWorkspaceStorageKey } from '@/features/workspace/workspaceScope';
import { RecentWorkspaces } from '@/features/workspace/recentWorkspaces';
import type { TreeEntry } from '../types';
import { fetchTreeListing } from '../utils/fetchTreeListing';

const DEFAULT_AGENT_ID = 'main';
const MAX_RESTORED_EXPANDED_PATHS = 64;
const RESTORE_EXPANSION_CONCURRENCY = 4;

function normalizeAgentId(agentId?: string): string {
  return agentId?.trim() || DEFAULT_AGENT_ID;
}

function getExpandedStorageKey(agentId: string): string {
  return getWorkspaceStorageKey('file-tree-expanded', normalizeAgentId(agentId));
}

function getSelectedStorageKey(agentId: string): string {
  return getWorkspaceStorageKey('file-tree-selected', normalizeAgentId(agentId));
}

/** Load expanded paths from localStorage for persistence. */
function loadExpandedPaths(agentId: string): Set<string> {
  try {
    const stored = localStorage.getItem(getExpandedStorageKey(agentId));
    if (stored) return new Set(JSON.parse(stored));
  } catch {
    // ignore storage errors
  }
  return new Set<string>();
}

/** Save expanded paths to localStorage for persistence. */
function saveExpandedPaths(agentId: string, paths: Set<string>) {
  try {
    localStorage.setItem(getExpandedStorageKey(agentId), JSON.stringify([...paths]));
  } catch {
    // ignore storage errors
  }
}

function loadSelectedPath(agentId: string): string | null {
  try {
    return localStorage.getItem(getSelectedStorageKey(agentId));
  } catch {
    return null;
  }
}

function saveSelectedPath(agentId: string, path: string | null) {
  try {
    const storageKey = getSelectedStorageKey(agentId);
    if (path) {
      localStorage.setItem(storageKey, path);
      return;
    }
    localStorage.removeItem(storageKey);
  } catch {
    // ignore storage errors
  }
}

const NO_EXPANDED_PATHS: ReadonlySet<string> = new Set();

/**
 * Drops the loaded children of every collapsed directory under `entries`, however deep, and keeps those of the
 * expanded ones. A subtree kept across a refresh can hold the listing of a folder that was closed inside it.
 */
function clearClosedChildren(entries: TreeEntry[], expandedPaths: ReadonlySet<string>): TreeEntry[] {
  let changed = false;
  const next = entries.map((entry) => {
    if (entry.type !== 'directory' || !entry.children) return entry;
    if (!expandedPaths.has(entry.path)) {
      changed = true;
      return { ...entry, children: null };
    }
    const children = clearClosedChildren(entry.children, expandedPaths);
    if (children === entry.children) return entry;
    changed = true;
    return { ...entry, children };
  });
  return changed ? next : entries;
}

/**
 * Fresh listings are one level deep, so their subdirectories arrive unloaded.
 * Carry over what is already loaded under each same-path directory that is
 * expanded (with its own collapsed subfolders starting over); the fresh list
 * still decides which entries exist, so deleted ones drop out. A collapsed
 * directory starts over, so opening it reads it again instead of showing what
 * it held when it was closed.
 */
function keepLoadedChildren(
  existing: TreeEntry[] | null | undefined,
  fresh: TreeEntry[],
  expandedPaths: ReadonlySet<string>,
): TreeEntry[] {
  if (!existing?.length) return fresh;
  const loaded = new Map(existing.map((entry) => [entry.path, entry]));
  return fresh.map((entry) => {
    const prior = loaded.get(entry.path);
    if (
      entry.type !== 'directory'
      || !expandedPaths.has(entry.path)
      || prior?.type !== 'directory'
      || !prior.children
    ) {
      return entry;
    }
    return {
      ...entry,
      children: clearClosedChildren(prior.children, expandedPaths),
      ...(prior.childrenTruncated ? { childrenTruncated: true } : {}),
    };
  });
}

/**
 * Merge freshly loaded children into the tree (immutable update). `expandedPaths` names the
 * directories whose already loaded children survive; a first load has none to keep.
 */
function mergeChildren(
  entries: TreeEntry[],
  parentPath: string,
  children: TreeEntry[],
  expandedPaths: ReadonlySet<string> = NO_EXPANDED_PATHS,
): TreeEntry[] {
  return entries.map((entry) => {
    if (entry.path === parentPath && entry.type === 'directory') {
      return { ...entry, children: keepLoadedChildren(entry.children, children, expandedPaths) };
    }
    if (entry.children && entry.type === 'directory') {
      return { ...entry, children: mergeChildren(entry.children, parentPath, children, expandedPaths) };
    }
    return entry;
  });
}

/** Clear cached children for a directory entry and reset to unloaded state */
function clearEntryFromTree(entries: TreeEntry[], targetPath: string): TreeEntry[] {
  return entries.map((entry) => {
    if (entry.path === targetPath && entry.type === 'directory') {
      return { ...entry, children: null };
    }
    if (entry.children && entry.type === 'directory') {
      return { ...entry, children: clearEntryFromTree(entry.children, targetPath) };
    }
    return entry;
  });
}

function buildTreeUrl(dirPath: string, agentId: string, showHiddenEntries: boolean): string {
  const params = new URLSearchParams({ depth: '1', agentId });
  if (showHiddenEntries) params.set('showHidden', 'true');
  if (dirPath) params.set('path', dirPath);
  return `/api/files/tree?${params.toString()}`;
}

function pathDepth(path: string): number {
  return path.split('/').filter(Boolean).length;
}

function orderedExpansionPaths(paths: Set<string>): string[] {
  return [...paths]
    .map((path, index) => ({ path, index }))
    .sort((a, b) => {
      const depthDiff = pathDepth(a.path) - pathDepth(b.path);
      return depthDiff || a.index - b.index;
    })
    .map((entry) => entry.path);
}

function limitRestoredExpandedPaths(paths: Set<string>): Set<string> {
  if (paths.size <= MAX_RESTORED_EXPANDED_PATHS) return paths;
  return new Set(orderedExpansionPaths(paths).slice(0, MAX_RESTORED_EXPANDED_PATHS));
}

function parentPath(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash === -1 ? '' : path.slice(0, slash);
}

/**
 * Moves the open state of `from` and of every folder under it to `to`, so a renamed or moved folder stays open.
 * An empty `to` (a permanent delete) drops it instead. Returns the same set when nothing was under `from`.
 */
function remapExpandedPaths(paths: Set<string>, from: string, to: string): Set<string> {
  let changed = false;
  const next = new Set<string>();
  for (const path of paths) {
    if (path === from || path.startsWith(`${from}/`)) {
      changed = true;
      if (to) next.add(`${to}${path.slice(from.length)}`);
    } else {
      next.add(path);
    }
  }
  return changed ? next : paths;
}

function indexEntries(entries: TreeEntry[]): Map<string, TreeEntry> {
  const index = new Map<string, TreeEntry>();
  const stack = [...entries];

  while (stack.length > 0) {
    const entry = stack.pop()!;
    index.set(entry.path, entry);
    if (entry.type === 'directory' && entry.children) {
      stack.push(...entry.children);
    }
  }

  return index;
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  mapper: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      results[currentIndex] = await mapper(items[currentIndex]!);
    }
  });

  await Promise.all(workers);
  return results;
}

const EMPTY_TREE: TreeEntry[] = [];

/** Use only the ordinary listing. A tree opened with hidden files enabled
 * must not populate search after hidden files are turned off. */
export function loadedTree(cache: RecentWorkspaces<TreeSnapshot>, agentId: string) {
  return cache.visible(buildTreeUrl('', agentId, false))?.entries ?? EMPTY_TREE;
}

export interface TreeSnapshot {
  entries: TreeEntry[];
  workspaceInfo: { isCustomWorkspace: boolean; rootPath: string; remoteWorkspace?: true } | null;
}

/** Hook for managing file tree state with workspace info and persistence. */
export function useFileTree(agentId = DEFAULT_AGENT_ID, showHiddenEntries = false, cache?: RecentWorkspaces<TreeSnapshot>) {
  const scopedAgentId = normalizeAgentId(agentId);
  const [localCache] = useState(() => new RecentWorkspaces<TreeSnapshot>());
  const recent = cache ?? localCache;
  const listingKey = buildTreeUrl('', scopedAgentId, showHiddenEntries);
  const [ownerKey, setOwnerKey] = useState(listingKey);
  const [entries, setEntries] = useState<TreeEntry[]>([]);
  const entriesRef = useRef<TreeEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(() => loadExpandedPaths(scopedAgentId));
  const [selectedPath, setSelectedPathState] = useState<string | null>(() => loadSelectedPath(scopedAgentId));
  const [loadingPaths, setLoadingPaths] = useState<Set<string>>(new Set());
  // `remoteWorkspace` is set when the root listing came from the gateway (the workspace is not on this host).
  const [workspaceInfo, setWorkspaceInfo] = useState<TreeSnapshot['workspaceInfo']>(null);
  const entryIndexRef = useRef<Map<string, TreeEntry>>(new Map());
  const mountedRef = useRef(true);
  const agentIdRef = useRef(scopedAgentId);
  const stateOwnerAgentRef = useRef(scopedAgentId);
  const requestVersionRef = useRef(0);
  /** Latest refresh number per directory, so a slow answer cannot replace a newer one. */
  const refreshVersionsRef = useRef<Map<string, number>>(new Map());
  // Listings completed by clicks and file events while the initial tree is being restored.
  const duringRestoreRef = useRef<Map<string, TreeEntry[]> | null>(null);
  const expandedPathsRef = useRef(expandedPaths);
  /** Counts what is selected or asked to be, so a reveal that takes long does not replace a newer choice. */
  const selectionRef = useRef(0);
  agentIdRef.current = scopedAgentId;
  expandedPathsRef.current = expandedPaths;

  const ownsVisibleState = ownerKey === listingKey;
  const visibleEntries = ownsVisibleState ? entries : [];
  const visibleExpandedPaths = ownsVisibleState
    ? expandedPaths
    : limitRestoredExpandedPaths(loadExpandedPaths(scopedAgentId));
  const visibleSelectedPath = ownsVisibleState ? selectedPath : loadSelectedPath(scopedAgentId);
  const visibleLoadingPaths = ownsVisibleState ? loadingPaths : new Set<string>();
  const visibleWorkspaceInfo = ownsVisibleState ? workspaceInfo : null;
  const visibleLoading = ownsVisibleState ? loading : true;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    entriesRef.current = entries;
    entryIndexRef.current = indexEntries(entries);
  }, [entries]);

  useEffect(() => {
    if (!ownsVisibleState || loading || error) return;
    // Large recursive trees stay only in the active view.
    const view = { entries, workspaceInfo };
    recent.put(listingKey, entryIndexRef.current.size <= 2000 ? view : undefined);
    return recent.mount(listingKey, view);
  }, [entries, error, listingKey, loading, ownsVisibleState, recent, workspaceInfo]);

  // Persist expanded paths
  useEffect(() => {
    if (stateOwnerAgentRef.current !== scopedAgentId) return;
    saveExpandedPaths(scopedAgentId, expandedPaths);
  }, [expandedPaths, scopedAgentId]);

  // Persist selected path
  useEffect(() => {
    if (stateOwnerAgentRef.current !== scopedAgentId) return;
    saveSelectedPath(scopedAgentId, selectedPath);
  }, [scopedAgentId, selectedPath]);

  // Fetch a directory's children. A caller that can be overtaken (a refresh) passes `isCurrent`: once it
  // says the request is out of date, its answer, error or not, changes nothing.
  const fetchChildren = useCallback(async (
    dirPath: string,
    requestAgentId = agentIdRef.current,
    isCurrent?: () => boolean,
  ): Promise<TreeEntry[] | null> => {
    try {
      const { response: res, payload: data } = await fetchTreeListing<{
        ok?: boolean;
        entries?: TreeEntry[];
        workspaceInfo?: { isCustomWorkspace: boolean; rootPath: string };
        remoteWorkspace?: boolean;
      }>(buildTreeUrl(dirPath, requestAgentId, showHiddenEntries));
      if (isCurrent && !isCurrent()) return null;
      if (!res.ok) {
        if (dirPath && (res.status === 400 || res.status === 404) && agentIdRef.current === requestAgentId) {
          setExpandedPaths((prev) => {
            const next = new Set(prev);
            for (const path of next) {
              if (path === dirPath || path.startsWith(`${dirPath}/`)) {
                next.delete(path);
              }
            }
            return next;
          });

          setEntries((prev) => {
            const next = clearEntryFromTree(prev, dirPath);
            entriesRef.current = next;
            entryIndexRef.current = indexEntries(next);
            return next;
          });
        }
        return null;
      }

      if (data?.ok && data.workspaceInfo && mountedRef.current && agentIdRef.current === requestAgentId) {
        setWorkspaceInfo(data.remoteWorkspace === true ? { ...data.workspaceInfo, remoteWorkspace: true } : data.workspaceInfo);
      }
      return data?.ok ? data.entries ?? null : null;
    } catch {
      return null;
    }
  }, [showHiddenEntries]);

  // Initial load and agent changes
  const loadRoot = useCallback(async (targetAgentId = scopedAgentId) => {
    const requestAgentId = normalizeAgentId(targetAgentId);
    if (agentIdRef.current !== requestAgentId) return;

    const requestVersion = ++requestVersionRef.current;
    const persistedExpandedPaths = limitRestoredExpandedPaths(loadExpandedPaths(requestAgentId));
    const persistedSelectedPath = loadSelectedPath(requestAgentId);

    const current = () => mountedRef.current && requestVersionRef.current === requestVersion && agentIdRef.current === requestAgentId;
    const snapshot = recent.get(listingKey);
    const initial = snapshot ? clearClosedChildren(snapshot.entries, persistedExpandedPaths) : [];
    const newer = new Map<string, TreeEntry[]>();
    duringRestoreRef.current = newer;
    refreshVersionsRef.current.clear();
    stateOwnerAgentRef.current = requestAgentId;
    setOwnerKey(listingKey);
    setLoading(!snapshot);
    setError(null);
    entriesRef.current = initial;
    entryIndexRef.current = indexEntries(initial);
    setEntries(initial);
    setLoadingPaths(new Set());
    setWorkspaceInfo(snapshot?.workspaceInfo ?? null);
    setExpandedPaths(persistedExpandedPaths);
    setSelectedPathState(persistedSelectedPath);

    const children = await fetchChildren('', requestAgentId, current);
    if (!current()) return;

    if (children || newer.has('')) {
      const paths = orderedExpansionPaths(persistedExpandedPaths);
      const restored = new Map<string, TreeEntry[]>();
      await mapWithConcurrency(paths, RESTORE_EXPANSION_CONCURRENCY, async (path) => {
        if (!current() || newer.has(path)) return;
        const listing = await fetchChildren(path, requestAgentId, current);
        if (listing) restored.set(path, listing);
      });
      if (!current()) return;

      // Only the newest root decides what exists. A click on one folder must
      // not replace a sibling's fresh listing with its cached children.
      let tree = newer.get('') ?? children!;
      for (const path of orderedExpansionPaths(expandedPathsRef.current)) {
        const listing = newer.get(path) ?? restored.get(path);
        if (listing) tree = mergeChildren(tree, path, listing);
      }
      entriesRef.current = tree;
      entryIndexRef.current = indexEntries(tree);
      setEntries(tree);
    } else {
      // Keep the same dated listing through a failed refresh. The panel
      // shows a retry action and expiry still applies to the next visit.
      setError('Failed to load file tree');
    }

    duringRestoreRef.current = null;
    setLoading(false);
  }, [fetchChildren, listingKey, recent, scopedAgentId]);

  useEffect(() => {
    void loadRoot();
  }, [loadRoot]);

  /**
   * Lists a directory that has no loaded children and puts the listing in the tree. Folders that were open
   * inside it before it was cleared (a refresh drops the subtree of a closed folder, but the open state of the
   * folders inside it is remembered) are listed too, so they do not come back open and empty.
   * False when the directory itself could not be listed.
   */
  const loadDirectory = useCallback(async (dirPath: string, requestAgentId: string): Promise<boolean> => {
    const reloadVersion = requestVersionRef.current;
    const isCurrent = () => (
      mountedRef.current && agentIdRef.current === requestAgentId && requestVersionRef.current === reloadVersion
    );

    const listDirectory = async (path: string): Promise<TreeEntry[] | null> => {
      setLoadingPaths((prev) => new Set([...prev, path]));
      if (!isCurrent()) return null;
      const children = await fetchChildren(path, requestAgentId, isCurrent);
      if (!isCurrent()) return null;

      setLoadingPaths((prev) => {
        const next = new Set(prev);
        next.delete(path);
        return next;
      });

      if (children) {
        duringRestoreRef.current?.set(path, children);
        setEntries((prev) => {
          const next = mergeChildren(prev, path, children);
          entriesRef.current = next;
          entryIndexRef.current = indexEntries(next);
          return next;
        });
      }
      return children;
    };

    const listing = await listDirectory(dirPath);
    let level = listing;
    // A folder is listed before the ones inside it, one depth at a time. Only folders that are open and sit
    // inside a listed one are reached, so one the user closed stays unloaded, and so does everything under it.
    while (level?.length && isCurrent()) {
      const expanded = expandedPathsRef.current;
      const open = level.filter((entry) => entry.type === 'directory' && expanded.has(entry.path));
      const listings = await mapWithConcurrency(open, RESTORE_EXPANSION_CONCURRENCY, async (entry) => (
        isCurrent() ? await listDirectory(entry.path) : null
      ));
      level = listings.flatMap((entries) => entries ?? []);
    }
    return listing !== null;
  }, [fetchChildren]);

  const toggleDirectory = useCallback(async (dirPath: string) => {
    setExpandedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) {
        next.delete(dirPath);
        return next;
      }
      next.add(dirPath);
      return next;
    });

    if (expandedPaths.has(dirPath)) return;

    const entry = entryIndexRef.current.get(dirPath);
    if (entry?.children !== null && entry?.children !== undefined) return;

    await loadDirectory(dirPath, agentIdRef.current);
  }, [expandedPaths, loadDirectory]);

  const selectFile = useCallback((filePath: string, targetAgentId = scopedAgentId) => {
    selectionRef.current += 1;
    const requestAgentId = normalizeAgentId(targetAgentId);
    if (agentIdRef.current !== requestAgentId) {
      saveSelectedPath(requestAgentId, filePath);
      return;
    }

    setSelectedPathState(filePath);
  }, [scopedAgentId]);

  const refresh = useCallback((targetAgentId = scopedAgentId) => {
    void loadRoot(targetAgentId);
  }, [loadRoot, scopedAgentId]);

  /** Refresh a specific directory (or root) when a file changes externally. */
  const refreshDirectory = useCallback(async (dirPath: string) => {
    const requestAgentId = agentIdRef.current;
    const version = (refreshVersionsRef.current.get(dirPath) ?? 0) + 1;
    refreshVersionsRef.current.set(dirPath, version);
    // Out of date once a newer refresh of this directory went out, or the whole tree was loaded again
    // since (another agent, a changed listing filter, Refresh): the tree it described is gone.
    const reloadVersion = requestVersionRef.current;
    const isCurrent = () => (
      refreshVersionsRef.current.get(dirPath) === version && requestVersionRef.current === reloadVersion
    );
    const children = await fetchChildren(dirPath, requestAgentId, isCurrent);
    if (!mountedRef.current || !children || agentIdRef.current !== requestAgentId || !isCurrent()) return;

    // Which folders are open is read when the answer lands: one closed meanwhile starts over.
    const expanded = expandedPathsRef.current;

    duringRestoreRef.current?.set(dirPath, children);
    if (!dirPath) {
      setEntries((prev) => {
        const next = keepLoadedChildren(prev, children, expanded);
        entriesRef.current = next;
        entryIndexRef.current = indexEntries(next);
        return next;
      });
      return;
    }

    // Closed while its listing was on its way: show nothing for it, and clear what it held, so opening it
    // later lists it again instead of showing a listing that was already out of date.
    if (!expanded.has(dirPath)) {
      setEntries((prev) => {
        const next = clearEntryFromTree(prev, dirPath);
        entriesRef.current = next;
        entryIndexRef.current = indexEntries(next);
        return next;
      });
      return;
    }

    setEntries((prev) => {
      const next = mergeChildren(prev, dirPath, children, expanded);
      entriesRef.current = next;
      entryIndexRef.current = indexEntries(next);
      return next;
    });
  }, [fetchChildren]);

  /**
   * Handle an external file change event.
   * Refreshes the parent directory of the changed file so the tree
   * picks up new/deleted files.
   */
  const handleFileChange = useCallback((changedPath: string) => {
    const parentDir = changedPath.includes('/')
      ? changedPath.substring(0, changedPath.lastIndexOf('/'))
      : '';
    if (!parentDir || expandedPaths.has(parentDir)) {
      void refreshDirectory(parentDir);
    } else {
      setEntries((prev) => {
        const next = clearEntryFromTree(prev, parentDir);
        entriesRef.current = next;
        entryIndexRef.current = indexEntries(next);
        return next;
      });
    }
  }, [expandedPaths, refreshDirectory]);

  /**
   * Lists the root and every open folder again, in place, for changes whose events were missed (the
   * stream was down). A folder's listing replaces its children, so a folder is read before the ones inside it.
   */
  const refreshOpenDirectories = useCallback(async () => {
    const requestAgentId = agentIdRef.current;
    const reloadVersion = requestVersionRef.current;
    for (const dirPath of ['', ...orderedExpansionPaths(expandedPaths)]) {
      // Another agent, or the whole tree loaded again (a changed listing filter, Refresh): what is left to
      // list belongs to a tree that is gone, and these calls would still ask with the old filter.
      if (agentIdRef.current !== requestAgentId || requestVersionRef.current !== reloadVersion) return;
      await refreshDirectory(dirPath);
    }
  }, [expandedPaths, refreshDirectory]);

  /**
   * Brings the tree up to date after the panel renamed, moved, trashed or restored `from` (now at `to`, or nothing
   * for a permanent delete), in place and without loading the whole tree again: the folders that held it are
   * listed again, and the open state of a folder that moved goes with it.
   */
  const applyPathChange = useCallback(async (from: string, to: string, targetAgentId = scopedAgentId) => {
    const requestAgentId = normalizeAgentId(targetAgentId);
    if (agentIdRef.current !== requestAgentId) return;
    const reloadVersion = requestVersionRef.current;

    // The ref is read by the listings below, and only catches up with the state on the next render.
    expandedPathsRef.current = remapExpandedPaths(expandedPathsRef.current, from, to);
    setExpandedPaths((prev) => remapExpandedPaths(prev, from, to));

    const parents = new Set<string>();
    for (const path of [from, to]) {
      if (!path) continue;
      // A folder the tree does not hold yet (the first .trash, one a restore made again) comes with the
      // listing of the nearest folder above it that the tree does hold.
      let dirPath = parentPath(path);
      while (dirPath && !entryIndexRef.current.has(dirPath)) dirPath = parentPath(dirPath);
      parents.add(dirPath);
    }
    await Promise.all([...parents].map((dirPath) => refreshDirectory(dirPath)));
    if (!mountedRef.current || agentIdRef.current !== requestAgentId || requestVersionRef.current !== reloadVersion) return;

    // The listing of the folder that held `to` has it unloaded, so a folder that was open comes back empty
    // unless it is listed too, with the open ones inside it.
    const expanded = expandedPathsRef.current;
    const parent = parentPath(to);
    if (to && expanded.has(to) && (!parent || expanded.has(parent))) {
      await loadDirectory(to, requestAgentId);
    }
  }, [loadDirectory, refreshDirectory, scopedAgentId]);

  const ensureDirectoryLoaded = useCallback(async (dirPath: string, requestAgentId = agentIdRef.current) => {
    // The index follows the rendered tree. It does not know a folder whose parent was listed a moment ago, or any
    // folder while the tree is still loading, and those need a listing the most.
    const entry = entryIndexRef.current.get(dirPath);
    if (entry && (entry.type !== 'directory' || entry.children)) return true;

    return loadDirectory(dirPath, requestAgentId);
  }, [loadDirectory]);

  /**
   * Opens the folders on the way to a path and, for a file or when asked to, selects it.
   * False when a folder could not be listed.
   */
  const revealPath = useCallback(async (
    targetPath: string,
    kind: 'file' | 'directory',
    targetAgentId = scopedAgentId,
    { select = kind === 'file' }: { select?: boolean } = {},
  ): Promise<boolean> => {
    const requestAgentId = normalizeAgentId(targetAgentId);
    if (agentIdRef.current !== requestAgentId) {
      if (select) {
        saveSelectedPath(requestAgentId, targetPath);
      }
      return true;
    }

    const normalized = targetPath.replace(/^\.\//, '').replace(/^\/+|\/+$/g, '');
    if (!normalized) return true;

    const segments = normalized.split('/').filter(Boolean);
    const ancestors = kind === 'directory'
      ? segments.map((_, index) => segments.slice(0, index + 1).join('/'))
      : segments.slice(0, -1).map((_, index) => segments.slice(0, index + 1).join('/'));

    if (select) selectionRef.current += 1;
    const selection = selectionRef.current;
    let listed = true;
    for (const dirPath of ancestors) {
      if (agentIdRef.current !== requestAgentId) break;
      const open = (prev: Set<string>) => (prev.has(dirPath) ? prev : new Set(prev).add(dirPath));
      // The ref is read when a listing lands, and only catches up with the state on the next render.
      expandedPathsRef.current = open(expandedPathsRef.current);
      setExpandedPaths(open);
      listed = await ensureDirectoryLoaded(dirPath, requestAgentId) && listed;
    }

    if (select && selectionRef.current === selection) selectFile(normalized, requestAgentId);
    return listed;
  }, [ensureDirectoryLoaded, scopedAgentId, selectFile]);

  return {
    entries: visibleEntries,
    loading: visibleLoading,
    error: ownsVisibleState ? error : null,
    expandedPaths: visibleExpandedPaths,
    selectedPath: visibleSelectedPath,
    loadingPaths: visibleLoadingPaths,
    workspaceInfo: visibleWorkspaceInfo,
    toggleDirectory,
    selectFile,
    refresh,
    applyPathChange,
    handleFileChange,
    refreshOpenDirectories,
    revealPath,
  };
}
