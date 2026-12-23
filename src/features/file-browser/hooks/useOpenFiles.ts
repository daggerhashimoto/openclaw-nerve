import {
  useState,
  useCallback,
  useRef,
  useEffect,
  useLayoutEffect,
  useMemo,
} from 'react';
import { getWorkspaceStorageKey } from '@/features/workspace/workspaceScope';
import { fileTabId, tabFilePath } from '../fileTabId';
import { keepLineEnds } from '@/lib/text/lineDiff';
import { isRawAssetFile } from '../utils/fileTypes';
import type { DiskVersion, OpenFile } from '../types';

const MAX_OPEN_TABS = 20;
/** How long the events of the operator's own rename, move or restore are ignored. */
const OWN_PATH_CHANGE_MS = 2000;
/** How long the watcher bounce-back of the operator's own save is ignored. */
const RECENT_SAVE_IGNORE_MS = 2000;

function normalizeAgentId(agentId: string): string {
  return agentId.trim();
}

function getFilesStorageKey(agentId: string): string {
  return getWorkspaceStorageKey('open-files', normalizeAgentId(agentId));
}

function getActiveTabStorageKey(agentId: string): string {
  return getWorkspaceStorageKey('active-tab', normalizeAgentId(agentId));
}

function loadPersistedFiles(agentId: string): string[] {
  try {
    const stored = localStorage.getItem(getFilesStorageKey(agentId));
    return stored ? JSON.parse(stored) : [];
  } catch {
    return [];
  }
}

function loadPersistedTab(agentId: string): string {
  if (!agentId) return 'chat';
  try {
    return localStorage.getItem(getActiveTabStorageKey(agentId)) || 'chat';
  } catch {
    return 'chat';
  }
}

function persistFilePaths(agentId: string, filePaths: string[]) {
  try {
    localStorage.setItem(getFilesStorageKey(agentId), JSON.stringify(filePaths));
  } catch {
    // ignore storage errors
  }
}

function persistFiles(agentId: string, files: OpenFile[]) {
  persistFilePaths(agentId, files.map((file) => file.path));
}

function persistTab(agentId: string, tab: string) {
  try {
    localStorage.setItem(getActiveTabStorageKey(agentId), tab);
  } catch {
    // ignore storage errors
  }
}

function basename(filePath: string): string {
  return filePath.split('/').pop() || filePath;
}

function fileSource(data: { remoteWorkspace?: boolean }): NonNullable<OpenFile['source']> {
  return data.remoteWorkspace ? 'gateway' : 'local';
}

function matchesPathPrefix(candidatePath: string, prefix: string): boolean {
  return candidatePath === prefix || candidatePath.startsWith(`${prefix}/`);
}

function remapPathPrefix(candidatePath: string, fromPrefix: string, toPrefix: string): string {
  if (candidatePath === fromPrefix) return toPrefix;
  if (!candidatePath.startsWith(`${fromPrefix}/`)) return candidatePath;
  return `${toPrefix}${candidatePath.slice(fromPrefix.length)}`;
}

function buildReadUrl(filePath: string, agentId: string): string {
  const params = new URLSearchParams({ path: filePath, agentId });
  return `/api/files/read?${params.toString()}`;
}

function getAgentScopedPathKey(agentId: string, filePath: string): string {
  return `${normalizeAgentId(agentId)}::${filePath}`;
}

function getRestoredActiveTab(persistedTab: string, files: OpenFile[]): string {
  if (persistedTab === 'chat') return 'chat';
  return files.some((file) => fileTabId(file.path) === persistedTab)
    ? persistedTab
    : files.length ? fileTabId(files[files.length - 1].path) : 'chat';
}

interface DirtyFileSnapshot extends SaveFileTarget {
  savedContent: string;
  /** The tab's changed-on-disk notice is up, so it comes back with the edits. */
  changedOnDisk?: boolean;
}

interface SaveFileTarget {
  content: string;
  mtime: number | null;
  source?: OpenFile['source'];
}

interface DirtyFileTarget extends SaveFileTarget {
  path: string;
}

interface SaveFileOptions {
  /** A save from the tab itself: a failure other than a conflict shows on the tab. Dialogs say so on their own. */
  reportFailure?: boolean;
}

interface ReloadFileOptions {
  /** A tab that has unsaved edits by the time the read lands keeps them and is flagged instead. */
  keepUnsavedEdits?: boolean;
  /** Leave a tab alone when the file on disk is the version it already has. */
  onlyIfChanged?: boolean;
}

/**
 * A tab restored from its dirty snapshot. `diskMtime` is the mtime of the file as just read: when it is not the
 * one the draft was made from, the file moved on while the draft was away, so the notice goes up. The draft
 * keeps its own mtime, so a save still meets the conflict check.
 */
function createSnapshotBackedOpenFile(filePath: string, snapshot: DirtyFileSnapshot, diskMtime?: number): OpenFile {
  const movedOnDisk = diskMtime !== undefined && diskMtime !== snapshot.mtime;
  return {
    path: filePath,
    name: basename(filePath),
    content: snapshot.content,
    savedContent: snapshot.savedContent,
    source: snapshot.source,
    dirty: snapshot.content !== snapshot.savedContent,
    locked: false,
    mtime: snapshot.mtime,
    loading: false,
    changedOnDisk: movedOnDisk ? true : snapshot.changedOnDisk,
  };
}

/** A tab whose file has a version on disk that it does not know. Its edits stay. */
function withDiskChange(file: OpenFile, atSave = false): OpenFile {
  return { ...file, changedOnDisk: true, diskChanges: (file.diskChanges ?? 0) + 1, changedAtSave: atSave, locked: false };
}

function mergeRestoredFiles(restoredFiles: OpenFile[], currentFiles: OpenFile[]): OpenFile[] {
  const currentFilesByPath = new Map(currentFiles.map((file) => [file.path, file]));
  const nextFiles = restoredFiles.map((restoredFile) => {
    const currentFile = currentFilesByPath.get(restoredFile.path);
    currentFilesByPath.delete(restoredFile.path);
    if (!currentFile?.dirty) return restoredFile;
    // The draft was shown before its file was read again. What that read noticed about the disk still holds,
    // unless the draft was saved meanwhile.
    const moved = restoredFile.changedOnDisk && !currentFile.changedOnDisk && restoredFile.mtime === currentFile.mtime;
    return moved ? withDiskChange(currentFile) : currentFile;
  });

  for (const file of currentFiles) {
    if (!currentFilesByPath.has(file.path)) continue;
    nextFiles.push(file);
  }

  return nextFiles;
}

function collectDirtyFilePaths(visibleFiles: OpenFile[], storedDirtyPaths: string[]): string[] {
  const dirtyPaths = new Set(storedDirtyPaths);

  for (const file of visibleFiles) {
    if (!file.dirty) continue;
    dirtyPaths.add(file.path);
  }

  return [...dirtyPaths];
}

function collectDirtyFileTargets(
  visibleFiles: OpenFile[],
  storedDirtyFiles?: Map<string, DirtyFileSnapshot>,
): DirtyFileTarget[] {
  const dirtyFiles = new Map<string, SaveFileTarget>();

  for (const [path, snapshot] of storedDirtyFiles ?? []) {
    dirtyFiles.set(path, {
      content: snapshot.content,
      mtime: snapshot.mtime,
      source: snapshot.source,
    });
  }

  for (const file of visibleFiles) {
    if (!file.dirty || dirtyFiles.has(file.path)) continue;
    dirtyFiles.set(file.path, {
      content: file.content,
      mtime: file.mtime,
      source: file.source,
    });
  }

  return [...dirtyFiles.entries()].map(([path, target]) => ({
    path,
    ...target,
  }));
}

export function useOpenFiles(agentId: string) {
  const scopedAgentId = normalizeAgentId(agentId);
  const [openFiles, setOpenFiles] = useState<OpenFile[]>([]);
  const [activeTab, setActiveTabState] = useState<string>(() => loadPersistedTab(scopedAgentId));
  const [stateOwnerAgentId, setStateOwnerAgentId] = useState(scopedAgentId);
  const [dirtyFilePathsByAgent, setDirtyFilePathsByAgent] = useState<Record<string, string[]>>({});
  const [tabLimit, setTabLimit] = useState<{
    agentId: string;
    requested: string;
    candidate: string;
    phase: 'choose' | 'saving' | 'saved' | 'failed';
  } | null>(null);
  if (tabLimit && tabLimit.agentId !== scopedAgentId) setTabLimit(null);
  const restoreRequestRef = useRef(0);
  const restorePersistedFilesRef = useRef<(targetAgentId?: string) => Promise<void>>(async () => {});

  // Track recent saves with an expiry timestamp so rapid back-to-back saves
  // extend the suppression window instead of an older timer clearing a newer save.
  const recentSaveMtimes = useRef<Map<string, { mtime: number; expiresAt: number }>>(new Map());
  /** Paths currently being saved, blocks lock overlay during the save round-trip. */
  const savingPaths = useRef<Set<string>>(new Set());
  /**
   * Paths the operator is renaming, moving or restoring, each with the time to stop ignoring it.
   * The watcher reports both names of such a change, but it is the operator's own doing, not an agent's edit.
   */
  const ownPathChanges = useRef<Map<string, number>>(new Map());
  /** Latest async read token per agent/path so older reads cannot patch newer state. */
  const readRequestTokensRef = useRef<Map<string, number>>(new Map());
  /** Structural offscreen mutations that must invalidate in-flight restores. */
  const backgroundMutationVersionsRef = useRef<Map<string, number>>(new Map());

  const agentIdRef = useRef(scopedAgentId);
  const stateOwnerAgentIdRef = useRef(scopedAgentId);
  const restoringAgentIdRef = useRef<string | null>(null);
  const dirtyFilesByAgentRef = useRef<Map<string, Map<string, DirtyFileSnapshot>>>(new Map());

  const ownsVisibleState = stateOwnerAgentId === scopedAgentId;
  const visibleOpenFiles = useMemo(() => (
    ownsVisibleState ? openFiles : []
  ), [openFiles, ownsVisibleState]);
  const visibleActiveTab = ownsVisibleState ? activeTab : loadPersistedTab(scopedAgentId);
  const visibleDirtyFilePaths = useMemo(() => (
    dirtyFilePathsByAgent[scopedAgentId] ?? []
  ), [dirtyFilePathsByAgent, scopedAgentId]);

  const openFilesRef = useRef<OpenFile[]>(visibleOpenFiles);

  useLayoutEffect(() => {
    agentIdRef.current = scopedAgentId;
    stateOwnerAgentIdRef.current = stateOwnerAgentId;
    openFilesRef.current = visibleOpenFiles;
  }, [scopedAgentId, stateOwnerAgentId, visibleOpenFiles]);

  const unlockTimers = useRef<Map<string, number>>(new Map());

  const setDirtyFilesForAgent = useCallback((targetAgentId: string, dirtyFiles: Map<string, DirtyFileSnapshot>) => {
    dirtyFilesByAgentRef.current.set(targetAgentId, dirtyFiles);

    const nextPaths = [...dirtyFiles.keys()];
    setDirtyFilePathsByAgent((prev) => {
      const currentPaths = prev[targetAgentId] ?? [];
      const pathsUnchanged = currentPaths.length === nextPaths.length
        && currentPaths.every((path, index) => path === nextPaths[index]);

      if (pathsUnchanged) return prev;
      return { ...prev, [targetAgentId]: nextPaths };
    });
  }, []);

  const rememberDirtyFiles = useCallback((targetAgentId: string, files: OpenFile[]) => {
    const dirtyFiles = new Map<string, DirtyFileSnapshot>();

    for (const file of files) {
      if (!file.dirty) continue;
      dirtyFiles.set(file.path, {
        content: file.content,
        savedContent: file.savedContent,
        mtime: file.mtime,
        source: file.source,
        changedOnDisk: file.changedOnDisk,
      });
    }

    setDirtyFilesForAgent(targetAgentId, dirtyFiles);
  }, [setDirtyFilesForAgent]);

  const nextReadRequestToken = useCallback((targetAgentId: string, filePath: string) => {
    const scopedPathKey = getAgentScopedPathKey(targetAgentId, filePath);
    const token = (readRequestTokensRef.current.get(scopedPathKey) ?? 0) + 1;
    readRequestTokensRef.current.set(scopedPathKey, token);
    return { scopedPathKey, token };
  }, []);

  const isLatestReadRequest = useCallback((scopedPathKey: string, token: number) => (
    readRequestTokensRef.current.get(scopedPathKey) === token
  ), []);

  const getBackgroundMutationVersion = useCallback((targetAgentId: string) => (
    backgroundMutationVersionsRef.current.get(targetAgentId) ?? 0
  ), []);

  const bumpBackgroundMutationVersion = useCallback((targetAgentId: string) => {
    const nextVersion = getBackgroundMutationVersion(targetAgentId) + 1;
    backgroundMutationVersionsRef.current.set(targetAgentId, nextVersion);
    return nextVersion;
  }, [getBackgroundMutationVersion]);

  const claimStateOwnership = useCallback((targetAgentId: string) => {
    if (stateOwnerAgentIdRef.current === targetAgentId) return;
    // A click before the restore finishes must not inherit the previous agent's tabs
    // or replace drafts belonging to the newly selected agent.
    const drafts = Array.from(dirtyFilesByAgentRef.current.get(targetAgentId) ?? [],
      ([filePath, snapshot]) => createSnapshotBackedOpenFile(filePath, snapshot));
    setOpenFiles(drafts);
    openFilesRef.current = drafts;
    stateOwnerAgentIdRef.current = targetAgentId;
    setStateOwnerAgentId(targetAgentId);
  }, []);

  const reconcileDirtyFileSnapshotAfterSave = useCallback((
    targetAgentId: string,
    filePath: string,
    savedContent: string,
    nextMtime: number,
    submitted: string,
  ) => {
    const dirtyFiles = new Map(dirtyFilesByAgentRef.current.get(targetAgentId) ?? []);
    const snapshot = dirtyFiles.get(filePath);

    if (!snapshot) {
      setDirtyFilesForAgent(targetAgentId, dirtyFiles);
      return;
    }

    if (snapshot.content === submitted || snapshot.content === savedContent) {
      dirtyFiles.delete(filePath);
    } else {
      // The save went through with the file's current mtime, so whatever the notice was about is settled.
      dirtyFiles.set(filePath, {
        ...snapshot,
        savedContent,
        mtime: nextMtime,
        changedOnDisk: false,
      });
    }

    setDirtyFilesForAgent(targetAgentId, dirtyFiles);
  }, [setDirtyFilesForAgent]);

  /**
   * Raises or clears a file's changed-on-disk notice for one agent. It is set on the open tab while that
   * agent's tabs are the ones held, and always on its dirty snapshot, so the notice survives switching to
   * another agent and back, and a save that comes back after a switch still flags the agent that saved.
   */
  const setChangedOnDisk = useCallback((targetAgentId: string, filePath: string, changedOnDisk: boolean, atSave = false) => {
    if (stateOwnerAgentIdRef.current === targetAgentId) {
      setOpenFiles((prev) => {
        const next = prev.map((file) => {
          if (file.path !== filePath) return file;
          if (changedOnDisk) return withDiskChange(file, atSave);
          return file.changedOnDisk ? { ...file, changedOnDisk } : file;
        });
        rememberDirtyFiles(targetAgentId, next);
        return next;
      });
      return;
    }

    const dirtyFiles = dirtyFilesByAgentRef.current.get(targetAgentId);
    const snapshot = dirtyFiles?.get(filePath);
    if (!dirtyFiles || !snapshot) return;

    setDirtyFilesForAgent(targetAgentId, new Map(dirtyFiles).set(filePath, { ...snapshot, changedOnDisk }));
  }, [rememberDirtyFiles, setDirtyFilesForAgent]);

  /** Shows, or clears, why a save of the tab failed, while that agent's tabs are the ones shown. */
  const setSaveError = useCallback((targetAgentId: string, filePath: string, saveError: string | undefined) => {
    if (stateOwnerAgentIdRef.current !== targetAgentId) return;
    setOpenFiles((prev) => prev.map((file) => (
      file.path === filePath && file.saveError !== saveError ? { ...file, saveError } : file
    )));
  }, []);

  const remapDirtyFiles = useCallback((targetAgentId: string, fromPath: string, toPath: string) => {
    const dirtyFiles = dirtyFilesByAgentRef.current.get(targetAgentId);
    if (!dirtyFiles) return;

    const nextDirtyFiles = new Map<string, DirtyFileSnapshot>();
    for (const [path, snapshot] of dirtyFiles.entries()) {
      const nextPath = matchesPathPrefix(path, fromPath)
        ? remapPathPrefix(path, fromPath, toPath)
        : path;
      nextDirtyFiles.set(nextPath, snapshot);
    }

    setDirtyFilesForAgent(targetAgentId, nextDirtyFiles);
  }, [setDirtyFilesForAgent]);

  const closeDirtyFilesByPrefix = useCallback((targetAgentId: string, pathPrefix: string) => {
    const dirtyFiles = dirtyFilesByAgentRef.current.get(targetAgentId);
    if (!dirtyFiles) return;

    const nextDirtyFiles = new Map<string, DirtyFileSnapshot>();
    for (const [path, snapshot] of dirtyFiles.entries()) {
      if (matchesPathPrefix(path, pathPrefix)) continue;
      nextDirtyFiles.set(path, snapshot);
    }

    setDirtyFilesForAgent(targetAgentId, nextDirtyFiles);
  }, [setDirtyFilesForAgent]);

  const restorePersistedFiles = useCallback(async (targetAgentId = scopedAgentId) => {
    if (!targetAgentId) return;
    const requestId = ++restoreRequestRef.current;
    const persistedPaths = new Set([
      ...loadPersistedFiles(targetAgentId),
      ...(dirtyFilesByAgentRef.current.get(targetAgentId)?.keys() ?? []),
    ]);
    const persistedTab = loadPersistedTab(targetAgentId);
    const startBackgroundMutationVersion = getBackgroundMutationVersion(targetAgentId);
    const clearRestore = () => {
      if (restoringAgentIdRef.current === targetAgentId) {
        restoringAgentIdRef.current = null;
      }
    };
    const restartRestore = () => {
      clearRestore();
      if (restoreRequestRef.current !== requestId || agentIdRef.current !== targetAgentId) {
        return;
      }
      void restorePersistedFilesRef.current(targetAgentId);
    };

    restoringAgentIdRef.current = targetAgentId;
    await Promise.resolve();

    if (restoreRequestRef.current !== requestId || agentIdRef.current !== targetAgentId) {
      clearRestore();
      return;
    }

    const files: OpenFile[] = [];
    for (const path of persistedPaths) {
      const { scopedPathKey, token } = nextReadRequestToken(targetAgentId, path);
      const getDirtySnapshot = () => dirtyFilesByAgentRef.current.get(targetAgentId)?.get(path);
      const restoreDirtySnapshot = () => {
        const dirtySnapshot = getDirtySnapshot();
        if (!dirtySnapshot) return;
        files.push(createSnapshotBackedOpenFile(path, dirtySnapshot));
      };

      // Skip /api/files/read for files the viewers load raw; restore them directly
      const fileName = basename(path);
      if (isRawAssetFile(fileName)) {
        const dirtySnapshot = getDirtySnapshot();
        if (dirtySnapshot) {
          files.push(createSnapshotBackedOpenFile(path, dirtySnapshot));
        } else {
          files.push({
            path,
            name: fileName,
            content: '',
            savedContent: '',
            dirty: false,
            locked: false,
            mtime: 0,
            loading: false,
          });
        }
        continue;
      }

      try {
        const res = await fetch(buildReadUrl(path, targetAgentId));
        if (!isLatestReadRequest(scopedPathKey, token)) {
          restartRestore();
          return;
        }
        if (!res.ok) {
          restoreDirtySnapshot();
          continue;
        }

        const data = await res.json().catch(() => null);
        if (!isLatestReadRequest(scopedPathKey, token)) {
          restartRestore();
          return;
        }
        if (!data?.ok) {
          restoreDirtySnapshot();
          continue;
        }

        const dirtySnapshot = getDirtySnapshot();
        files.push(dirtySnapshot
          ? createSnapshotBackedOpenFile(path, dirtySnapshot, data.mtime)
          : {
              path,
              name: basename(path),
              content: data.content,
              savedContent: data.content,
              source: fileSource(data),
              dirty: false,
              locked: false,
              mtime: data.mtime,
              loading: false,
            });
      } catch {
        if (!isLatestReadRequest(scopedPathKey, token)) {
          restartRestore();
          return;
        }
        restoreDirtySnapshot();
      }

      if (restoreRequestRef.current !== requestId || agentIdRef.current !== targetAgentId) {
        clearRestore();
        return;
      }
      if (
        stateOwnerAgentIdRef.current !== targetAgentId
        && getBackgroundMutationVersion(targetAgentId) !== startBackgroundMutationVersion
      ) {
        restartRestore();
        return;
      }
    }

    if (restoreRequestRef.current !== requestId || agentIdRef.current !== targetAgentId) {
      clearRestore();
      return;
    }
    if (
      stateOwnerAgentIdRef.current !== targetAgentId
      && getBackgroundMutationVersion(targetAgentId) !== startBackgroundMutationVersion
    ) {
      restartRestore();
      return;
    }

    clearRestore();
    const ownsTargetState = stateOwnerAgentIdRef.current === targetAgentId;
    stateOwnerAgentIdRef.current = targetAgentId;
    setStateOwnerAgentId(targetAgentId);
    setOpenFiles((prev) => {
      const baseFiles = ownsTargetState ? prev : [];
      const next = mergeRestoredFiles(files, baseFiles);
      rememberDirtyFiles(targetAgentId, next);
      persistFiles(targetAgentId, next);
      return next;
    });
    setActiveTabState((currentTab) => {
      const nextTab = ownsTargetState && currentTab !== persistedTab
        ? currentTab
        : getRestoredActiveTab(persistedTab, files);
      persistTab(targetAgentId, nextTab);
      return nextTab;
    });
  }, [
    getBackgroundMutationVersion,
    isLatestReadRequest,
    nextReadRequestToken,
    rememberDirtyFiles,
    scopedAgentId,
  ]);

  useLayoutEffect(() => {
    restorePersistedFilesRef.current = restorePersistedFiles;
  }, [restorePersistedFiles]);

  useEffect(() => {
    for (const timer of unlockTimers.current.values()) {
      clearTimeout(timer);
    }
    unlockTimers.current.clear();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- restore orchestration intentionally rehydrates agent-scoped editor state from persisted storage
    void restorePersistedFiles(scopedAgentId);
  }, [restorePersistedFiles, scopedAgentId]);

  const setActiveTab = useCallback((tab: string) => {
    if (!agentIdRef.current) return;
    const requestAgentId = agentIdRef.current;
    claimStateOwnership(requestAgentId);
    setActiveTabState(tab);
    persistTab(requestAgentId, tab);
  }, [claimStateOwnership]);

  const openFile = useCallback(async (filePath: string, replacePath?: string) => {
    const requestAgentId = agentIdRef.current;
    claimStateOwnership(requestAgentId);
    if (openFilesRef.current.some((file) => file.path === filePath)) {
      setActiveTab(fileTabId(filePath));
      return;
    }
    if (!agentIdRef.current) return;

    const tabs = openFilesRef.current;
    if (tabs.length >= MAX_OPEN_TABS && tabs.every(file => file.dirty)) {
      setTabLimit({ agentId: requestAgentId, requested: filePath, candidate: tabs[0].path, phase: 'choose' });
      return;
    }
    const { scopedPathKey, token } = nextReadRequestToken(requestAgentId, filePath);

    setOpenFiles((prev) => {
      const baseFiles = stateOwnerAgentIdRef.current === requestAgentId ? prev : [];
      const existing = baseFiles.find((file) => file.path === filePath);
      if (existing) return baseFiles;

      let nextBase = baseFiles;
      if (nextBase.length >= MAX_OPEN_TABS) {
        const oldest = nextBase.find((file) => !file.dirty && (!replacePath || file.path === replacePath));
        // Recheck in the updater too: an edit queued in this batch may have dirtied the last clean tab.
        if (!oldest) {
          setTabLimit({ agentId: requestAgentId, requested: filePath, candidate: replacePath ?? nextBase[0].path, phase: 'choose' });
          return baseFiles;
        }
        nextBase = nextBase.filter((file) => file.path !== oldest.path);
      }

      const newFile: OpenFile = {
        path: filePath,
        name: basename(filePath),
        content: '',
        savedContent: '',
        dirty: false,
        locked: false,
        mtime: 0,
        loading: true,
      };
      const next = [...nextBase, newFile];
      rememberDirtyFiles(requestAgentId, next);
      persistFiles(requestAgentId, next);
      setActiveTab(fileTabId(filePath));
      return next;
    });

    if (isRawAssetFile(basename(filePath))) {
      setOpenFiles((prev) => prev.map((file) => (
        file.path === filePath ? { ...file, loading: false } : file
      )));
      return;
    }

    try {
      const res = await fetch(buildReadUrl(filePath, requestAgentId));
      const data = await res.json().catch(() => null);

      if (agentIdRef.current !== requestAgentId || !isLatestReadRequest(scopedPathKey, token)) {
        return;
      }

      setOpenFiles((prev) => prev.map((file) => {
        if (file.path !== filePath) return file;
        if (!res.ok || !data?.ok) {
          return { ...file, loading: false, error: data?.error || 'Failed to load', errorStatus: res.status };
        }
        return {
          ...file,
          content: data.content,
          savedContent: data.content,
          source: fileSource(data),
          mtime: data.mtime,
          loading: false,
          error: undefined,
          errorStatus: undefined,
        };
      }));
    } catch {
      if (agentIdRef.current !== requestAgentId || !isLatestReadRequest(scopedPathKey, token)) {
        return;
      }

      setOpenFiles((prev) => prev.map((file) => (
        file.path === filePath
          ? { ...file, loading: false, error: 'Network error' }
          : file
      )));
    }
  }, [claimStateOwnership, isLatestReadRequest, nextReadRequestToken, rememberDirtyFiles, setActiveTab]);

  const closeFile = useCallback((filePath: string) => {
    const requestAgentId = agentIdRef.current;
    claimStateOwnership(requestAgentId);

    setOpenFiles((prev) => {
      const next = prev.filter((file) => file.path !== filePath);
      rememberDirtyFiles(requestAgentId, next);
      persistFiles(requestAgentId, next);
      return next;
    });

    setActiveTabState((currentTab) => {
      if (currentTab !== fileTabId(filePath)) return currentTab;
      persistTab(requestAgentId, 'chat');
      return 'chat';
    });
  }, [claimStateOwnership, rememberDirtyFiles]);

  const updateContent = useCallback((filePath: string, content: string) => {
    const requestAgentId = agentIdRef.current;
    claimStateOwnership(requestAgentId);
    setOpenFiles((prev) => {
      const next = prev.map((file) => {
        if (file.path !== filePath) return file;
        // An editor drops the line ends of Windows files, which would make every line a changed one
        const typed = keepLineEnds(file.savedContent, content);
        const edited = { ...file, content: typed, dirty: typed !== file.savedContent };
        if (edited.saveError) edited.saveError = undefined;
        return edited;
      });
      rememberDirtyFiles(requestAgentId, next);
      return next;
    });
  }, [claimStateOwnership, rememberDirtyFiles]);

  const saveFileForAgent = useCallback(async (
    filePath: string,
    requestAgentId: string,
    target?: SaveFileTarget,
    options?: SaveFileOptions,
  ): Promise<{ ok: boolean; conflict?: boolean }> => {
    const file = target ?? openFilesRef.current.find((openFile) => openFile.path === filePath);
    if (!file) return { ok: false };

    const scopedPathKey = getAgentScopedPathKey(requestAgentId, filePath);

    if (savingPaths.current.has(scopedPathKey)) {
      if (options?.reportFailure) setSaveError(requestAgentId, filePath, 'A save is in progress. Save remaining changes when it finishes.');
      return { ok: false };
    }
    try {
      savingPaths.current.add(scopedPathKey);

      const res = await fetch('/api/files/write', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          path: filePath,
          content: file.content,
          expectedMtime: file.mtime,
          source: file.source,
          agentId: requestAgentId,
        }),
      });
      const data = await res.json().catch(() => null);

      if (res.ok && data?.ok) {
        const submitted = file.content;
        const savedContent = typeof data.content === 'string' ? data.content : submitted;
        const ownsRequestState = stateOwnerAgentIdRef.current === requestAgentId;

        const now = Date.now();
        for (const [key, entry] of recentSaveMtimes.current) {
          if (entry.expiresAt <= now) recentSaveMtimes.current.delete(key);
        }
        recentSaveMtimes.current.set(scopedPathKey, {
          mtime: data.mtime,
          expiresAt: now + RECENT_SAVE_IGNORE_MS,
        });

        // A read of this file that left before the save answers with the file as it was before it, so
        // it must not land on the tab this save just brought up to date.
        nextReadRequestToken(requestAgentId, filePath);

        if (ownsRequestState) {
          setOpenFiles((prev) => {
            const next = prev.map((openFile) => {
              if (openFile.path !== filePath) return openFile;
              const content = openFile.content === submitted ? savedContent : openFile.content;
              return {
                ...openFile,
                content,
                savedContent,
                dirty: content !== savedContent,
                mtime: data.mtime,
                changedOnDisk: false,
                saveError: undefined,
              };
            });
            rememberDirtyFiles(requestAgentId, next);
            return next;
          });
        } else {
          reconcileDirtyFileSnapshotAfterSave(requestAgentId, filePath, savedContent, data.mtime, submitted);
        }

        savingPaths.current.delete(scopedPathKey);
        return { ok: true };
      }

      if (res.status === 409) {
        // Raises the tab's notice, which stays until the operator chose a version.
        savingPaths.current.delete(scopedPathKey);
        setChangedOnDisk(requestAgentId, filePath, true, true);
        return { ok: false, conflict: true };
      }

      savingPaths.current.delete(scopedPathKey);
      if (options?.reportFailure) setSaveError(requestAgentId, filePath, data?.error || 'Failed to save');
      return { ok: false };
    } catch {
      savingPaths.current.delete(scopedPathKey);
      if (options?.reportFailure) setSaveError(requestAgentId, filePath, 'Network error');
      return { ok: false };
    }
  }, [nextReadRequestToken, reconcileDirtyFileSnapshotAfterSave, rememberDirtyFiles, setChangedOnDisk, setSaveError]);

  const saveFile = useCallback(async (
    filePath: string,
    options?: SaveFileOptions,
  ): Promise<{ ok: boolean; conflict?: boolean }> => {
    const requestAgentId = agentIdRef.current;
    return saveFileForAgent(filePath, requestAgentId, undefined, options);
  }, [saveFileForAgent]);

  // Resume only after React has applied the save. An edit that landed while the save
  // was out keeps the tab dirty, so the original eviction rule must still apply.
  useEffect(() => {
    if (tabLimit?.phase !== 'saved') return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled || agentIdRef.current !== tabLimit.agentId) return;
      setTabLimit(null);
      void openFile(tabLimit.requested, tabLimit.candidate);
    });
    return () => { cancelled = true; };
  }, [tabLimit, openFile]);

  const tabLimitDialog = tabLimit && {
    open: true,
    title: 'All file tabs have unsaved changes',
    message: tabLimit.phase === 'failed'
      ? `Could not save ${tabLimit.candidate}. Cancel to review the file or choose another tab.`
      : `Save and close ${tabLimit.candidate} to open ${tabLimit.requested}?`,
    busy: tabLimit.phase === 'saving' || tabLimit.phase === 'saved',
    confirmLabel: tabLimit.phase === 'saving' ? 'Saving…' : 'Save and close',
    alternateLabel: 'Next tab',
    cancelLabel: 'Cancel',
    onCancel: () => setTabLimit(null),
    onAlternate: () => {
      const tabs = openFilesRef.current;
      const index = tabs.findIndex(file => file.path === tabLimit.candidate);
      const next = tabs[(index + 1) % tabs.length];
      setTabLimit(next ? { ...tabLimit, candidate: next.path, phase: 'choose' } : null);
    },
    onConfirm: async () => {
      if (agentIdRef.current !== tabLimit.agentId) return;
      setTabLimit({ ...tabLimit, phase: 'saving' });
      const result = await saveFile(tabLimit.candidate, { reportFailure: true });
      setTabLimit(current => current?.phase === 'saving' && current.agentId === tabLimit.agentId
        && current.candidate === tabLimit.candidate && current.requested === tabLimit.requested
        ? { ...current, phase: result.ok ? 'saved' : 'failed' }
        : current);
    },
  };

  /**
   * Reads a tab's file from disk into the tab. With `keepUnsavedEdits` (a change on disk the
   * operator did not ask for), a tab that has unsaved edits by then keeps them and is flagged instead.
   * With `onlyIfChanged`, a tab whose file has the mtime it already holds is left as it is.
   */
  const reloadFile = useCallback(async (filePath: string, options?: ReloadFileOptions) => {
    if (!agentIdRef.current) return;
    const requestAgentId = agentIdRef.current;
    const { scopedPathKey, token } = nextReadRequestToken(requestAgentId, filePath);

    try {
      const res = await fetch(buildReadUrl(filePath, requestAgentId));
      const data = await res.json().catch(() => null);

      if (agentIdRef.current !== requestAgentId || !isLatestReadRequest(scopedPathKey, token)) {
        return;
      }

      if (!res.ok || !data?.ok) {
        if (res.status === 404) {
          setOpenFiles((prev) => {
            const next = prev.map((file) => {
              if (file.path !== filePath) return file;
              if (options?.keepUnsavedEdits && file.dirty) return withDiskChange(file);
              return {
                ...file,
                content: file.savedContent,
                dirty: false,
                saveError: undefined,
                error: 'File was deleted',
                errorStatus: 404,
                locked: false,
                loading: false,
                changedOnDisk: false,
              };
            });
            rememberDirtyFiles(requestAgentId, next);
            return next;
          });
          return;
        }
        const errorMessage = data?.error
          || (res.status === 413 ? 'File is too large to open' : `Failed to reload file (HTTP ${res.status})`);
        setOpenFiles((prev) => {
          const next = prev.map((file) => {
            if (file.path !== filePath) return file;
            if (options?.keepUnsavedEdits && file.dirty) return withDiskChange(file);
            return {
              ...file,
              error: errorMessage,
              errorStatus: res.status || undefined,
              locked: false,
              loading: false,
              changedOnDisk: false,
            };
          });
          rememberDirtyFiles(requestAgentId, next);
          return next;
        });
        return;
      }

      setOpenFiles((prev) => {
        const next = prev.map((file) => {
          if (file.path !== filePath) return file;
          const source = fileSource(data);
          if (options?.onlyIfChanged && !file.error && file.mtime === data.mtime && file.source === source) return file;
          if (options?.keepUnsavedEdits && file.dirty) return withDiskChange(file);
          return {
            ...file,
            content: data.content,
            savedContent: data.content,
            source,
            dirty: false,
            mtime: data.mtime,
            error: undefined,
            errorStatus: undefined,
            changedOnDisk: false,
          };
        });
        rememberDirtyFiles(requestAgentId, next);
        return next;
      });
    } catch {
      // ignore reload failures
    }
  }, [isLatestReadRequest, nextReadRequestToken, rememberDirtyFiles]);

  // Clean up pending unlock timers on unmount
  useEffect(() => {
    const timers = unlockTimers.current;
    return () => {
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  /**
   * Note that the operator is renaming, moving or restoring `filePath` (a file or a folder), so the
   * `file.changed` events for it and for what is under it are ignored for a moment. The file tree calls
   * this before it sends the request, because the watcher's events can arrive before the response.
   */
  const ignorePathChange = useCallback((filePath: string, targetAgentId?: string) => {
    const now = Date.now();
    const changes = ownPathChanges.current;
    for (const [key, expiresAt] of changes) {
      if (expiresAt <= now) changes.delete(key);
    }
    changes.set(getAgentScopedPathKey(targetAgentId ?? agentIdRef.current, filePath), now + OWN_PATH_CHANGE_MS);
  }, []);

  /**
   * Handle an external file change event (from SSE `file.changed`).
   *
   * - If this was our own save, or the operator's own rename, move or restore, ignore it.
   * - If the open tab has unsaved edits, keep them and flag the tab (`changedOnDisk`) so the
   *   operator chooses between their version and the one on disk.
   * - Otherwise, if the file is open in the targeted workspace, lock it and reload content from disk.
   * - Lock clears automatically after a short delay.
   */
  const handleFileChanged = useCallback((changedPath: string, targetAgentId?: string) => {
    const requestAgentId = normalizeAgentId(targetAgentId ?? agentIdRef.current);
    if (agentIdRef.current !== requestAgentId) return;

    const scopedPathKey = getAgentScopedPathKey(requestAgentId, changedPath);

    const now = Date.now();
    const recentSave = recentSaveMtimes.current.get(scopedPathKey);
    if (recentSave) {
      if (recentSave.expiresAt > now) return;
      recentSaveMtimes.current.delete(scopedPathKey);
    }
    if (savingPaths.current.has(scopedPathKey)) return;
    for (const [key, expiresAt] of ownPathChanges.current) {
      if (expiresAt > now && matchesPathPrefix(scopedPathKey, key)) return;
    }

    const openFile = openFilesRef.current.find((file) => file.path === changedPath);
    if (!openFile) return;

    if (openFile.dirty) {
      setChangedOnDisk(requestAgentId, changedPath, true);
      return;
    }

    const fileName = basename(changedPath);
    const isRawAsset = isRawAssetFile(fileName);

    setOpenFiles((prev) => prev.map((file) => (
      file.path === changedPath ? { ...file, locked: true } : file
    )));

    // For raw assets (images, PDFs, video, audio), bump viewerVersion to remount the viewer
    if (isRawAsset) {
      setOpenFiles((prev) => prev.map((file) => (
        file.path === changedPath 
          ? { ...file, viewerVersion: (file.viewerVersion ?? 0) + 1, locked: false }
          : file
      )));
      return;
    }

    // For text files, reload content from disk
    void reloadFile(changedPath, { keepUnsavedEdits: true }).then(() => {
      if (agentIdRef.current !== requestAgentId) return;

      const existing = unlockTimers.current.get(scopedPathKey);
      if (existing) clearTimeout(existing);

      const timer = window.setTimeout(() => {
        unlockTimers.current.delete(scopedPathKey);
        if (agentIdRef.current !== requestAgentId) return;

        setOpenFiles((prev) => prev.map((file) => (
          file.path === changedPath ? { ...file, locked: false } : file
        )));
      }, 5000);
      unlockTimers.current.set(scopedPathKey, timer);
    });
  }, [reloadFile, setChangedOnDisk]);

  /**
   * Catch the open tabs up after the server-events stream came back from a drop, which lost the
   * `file.changed` events sent meanwhile. Each text tab is read again: a clean one whose file moved on takes
   * the new version, one with unsaved edits keeps them and is flagged `changedOnDisk`, and one whose file is
   * unchanged stays as it is. Nothing is locked. Images, PDFs, audio and video are left alone: their viewers
   * refresh from live `file.changed` events, and reloading one here would reset a page or a playing video.
   */
  const resyncOpenFiles = useCallback(() => {
    for (const file of openFilesRef.current) {
      if (file.loading || isRawAssetFile(basename(file.path))) continue;
      void reloadFile(file.path, { keepUnsavedEdits: true, onlyIfChanged: true });
    }
  }, [reloadFile]);

  /**
   * Remap open editor tabs when a file/folder path changes.
   * Supports prefix remaps for directory moves.
   */
  const remapOpenPaths = useCallback((fromPath: string, toPath: string, targetAgentId = scopedAgentId) => {
    if (!fromPath || !toPath || fromPath === toPath) return;

    const requestAgentId = normalizeAgentId(targetAgentId);
    ignorePathChange(fromPath, requestAgentId);
    ignorePathChange(toPath, requestAgentId);

    // A lock from an earlier change must not outlive the old name: its unlock timer is keyed by that name.
    const oldKeyPrefix = getAgentScopedPathKey(requestAgentId, fromPath);
    for (const [key, timer] of unlockTimers.current) {
      if (!matchesPathPrefix(key, oldKeyPrefix)) continue;
      clearTimeout(timer);
      unlockTimers.current.delete(key);
    }

    remapDirtyFiles(requestAgentId, fromPath, toPath);

    if (stateOwnerAgentIdRef.current !== requestAgentId) {
      bumpBackgroundMutationVersion(requestAgentId);
      const nextPaths = loadPersistedFiles(requestAgentId).map((filePath) => (
        matchesPathPrefix(filePath, fromPath)
          ? remapPathPrefix(filePath, fromPath, toPath)
          : filePath
      ));
      persistFilePaths(requestAgentId, nextPaths);

      const selected = tabFilePath(loadPersistedTab(requestAgentId));
      if (selected && matchesPathPrefix(selected, fromPath)) {
        persistTab(requestAgentId, fileTabId(remapPathPrefix(selected, fromPath, toPath)));
      }
      return;
    }

    setOpenFiles((prev) => {
      const next = prev.map((file) => {
        if (!matchesPathPrefix(file.path, fromPath)) return file;
        const nextPath = remapPathPrefix(file.path, fromPath, toPath);
        return {
          ...file,
          path: nextPath,
          name: basename(nextPath),
          locked: false,
        };
      });
      rememberDirtyFiles(requestAgentId, next);
      persistFiles(requestAgentId, next);
      return next;
    });

    setActiveTabState((currentTab) => {
      const selected = tabFilePath(currentTab);
      if (!selected || !matchesPathPrefix(selected, fromPath)) return currentTab;
      const nextTab = fileTabId(remapPathPrefix(selected, fromPath, toPath));
      persistTab(requestAgentId, nextTab);
      return nextTab;
    });
  }, [bumpBackgroundMutationVersion, ignorePathChange, rememberDirtyFiles, remapDirtyFiles, scopedAgentId]);

  /** Close any open tabs under a path prefix (file or folder). */
  const closeOpenPathsByPrefix = useCallback((pathPrefix: string, targetAgentId = scopedAgentId) => {
    if (!pathPrefix) return;

    const requestAgentId = normalizeAgentId(targetAgentId);
    closeDirtyFilesByPrefix(requestAgentId, pathPrefix);

    if (stateOwnerAgentIdRef.current !== requestAgentId) {
      bumpBackgroundMutationVersion(requestAgentId);
      const nextPaths = loadPersistedFiles(requestAgentId).filter(
        (filePath) => !matchesPathPrefix(filePath, pathPrefix),
      );
      persistFilePaths(requestAgentId, nextPaths);

      const selected = tabFilePath(loadPersistedTab(requestAgentId));
      if (selected && matchesPathPrefix(selected, pathPrefix)) {
        persistTab(requestAgentId, 'chat');
      }
      return;
    }

    setOpenFiles((prev) => {
      const next = prev.filter((file) => !matchesPathPrefix(file.path, pathPrefix));
      rememberDirtyFiles(requestAgentId, next);
      persistFiles(requestAgentId, next);
      return next;
    });

    setActiveTabState((currentTab) => {
      const selected = tabFilePath(currentTab);
      if (!selected || !matchesPathPrefix(selected, pathPrefix)) return currentTab;
      persistTab(requestAgentId, 'chat');
      return 'chat';
    });
  }, [bumpBackgroundMutationVersion, closeDirtyFilesByPrefix, rememberDirtyFiles, scopedAgentId]);

  /**
   * Hides a tab's notice: changed on disk, or a failed save. The edits stay, and saving still meets the conflict.
   */
  const dismissDiskChange = useCallback((filePath: string) => {
    setChangedOnDisk(agentIdRef.current, filePath, false);
    setSaveError(agentIdRef.current, filePath, undefined);
  }, [setChangedOnDisk, setSaveError]);

  /**
   * Goes on from the version on disk, as somebody chose on the notice: with `content` in the tab, or with
   * what is in it. The edits stay unsaved, and the next save goes over that version and no later one.
   *
   * `ofAgent` is whose tab that is. An Undo can come when another agent's files show, or when the tab was
   * closed: the text then waits with that agent's other drafts, or opens the tab again.
   */
  const goOnFromDisk = useCallback((filePath: string, disk: DiskVersion, content?: string, ofAgent?: string) => {
    const requestAgentId = normalizeAgentId(ofAgent ?? agentIdRef.current);
    // A read that left before this answers with a text that was just turned down
    nextReadRequestToken(requestAgentId, filePath);
    if (requestAgentId === agentIdRef.current) claimStateOwnership(requestAgentId);

    if (stateOwnerAgentIdRef.current !== requestAgentId) {
      const dirtyFiles = new Map(dirtyFilesByAgentRef.current.get(requestAgentId));
      const before = dirtyFiles.get(filePath);
      const text = content ?? before?.content;
      if (text === undefined) return;
      if (text === disk.content) dirtyFiles.delete(filePath);
      else dirtyFiles.set(filePath, { content: text, savedContent: disk.content, mtime: disk.mtime, source: disk.source ?? before?.source });
      setDirtyFilesForAgent(requestAgentId, dirtyFiles);
      return;
    }

    const goOn = (file: OpenFile): OpenFile => {
      const text = content ?? file.content;
      return {
        ...file, content: text, contentSet: (file.contentSet ?? 0) + 1,
        savedContent: disk.content, mtime: disk.mtime, source: disk.source ?? file.source,
        dirty: text !== disk.content, changedOnDisk: false, changedAtSave: false, saveError: undefined, error: undefined, errorStatus: undefined,
      };
    };
    setOpenFiles((prev) => {
      const isOpen = prev.some((file) => file.path === filePath);
      if (!isOpen && content === undefined) return prev;
      const next = isOpen
        ? prev.map((file) => (file.path === filePath ? goOn(file) : file))
        : [...prev, goOn({
          path: filePath, name: basename(filePath), content: '', savedContent: '', dirty: false, locked: false, mtime: null, loading: false,
        })];
      rememberDirtyFiles(requestAgentId, next);
      if (!isOpen) persistFiles(requestAgentId, next);
      return next;
    });
  }, [claimStateOwnership, nextReadRequestToken, rememberDirtyFiles, setDirtyFilesForAgent]);

  const getDirtyFilePaths = useCallback(() => (
    collectDirtyFilePaths(visibleOpenFiles, visibleDirtyFilePaths)
  ), [visibleDirtyFilePaths, visibleOpenFiles]);

  /** Drops the unsaved edits of one agent's files, whether or not that agent is the one shown. */
  const discardDirtyFilesFor = useCallback((agentIdToDiscard: string) => {
    const requestAgentId = normalizeAgentId(agentIdToDiscard);
    const dirtyPaths = new Set(collectDirtyFilePaths(
      openFilesRef.current,
      [...(dirtyFilesByAgentRef.current.get(requestAgentId)?.keys() ?? [])],
    ));

    if (dirtyPaths.size === 0) return;

    if (stateOwnerAgentIdRef.current !== requestAgentId) {
      setDirtyFilesForAgent(requestAgentId, new Map());
      return;
    }

    setOpenFiles((prev) => {
      const next = prev.map((file) => (
        dirtyPaths.has(file.path)
          ? {
              ...file,
              content: file.savedContent,
              dirty: false,
              error: undefined,
              changedOnDisk: false,
              saveError: undefined,
            }
          : file
      ));
      rememberDirtyFiles(requestAgentId, next);
      return next;
    });
  }, [rememberDirtyFiles, setDirtyFilesForAgent]);

  const discardAllDirtyFiles = useCallback(() => {
    discardDirtyFilesFor(agentIdRef.current);
  }, [discardDirtyFilesFor]);

  const saveAllDirtyFiles = useCallback(async (): Promise<{ ok: boolean; failedPath?: string; conflict?: boolean }> => {
    const requestAgentId = agentIdRef.current;
    const dirtyFiles = collectDirtyFileTargets(
      openFilesRef.current,
      dirtyFilesByAgentRef.current.get(requestAgentId),
    );

    for (const dirtyFile of dirtyFiles) {
      const result = await saveFileForAgent(dirtyFile.path, requestAgentId, dirtyFile);
      if (!result.ok) {
        return { ok: false, failedPath: dirtyFile.path, conflict: result.conflict };
      }
    }
    return { ok: true };
  }, [saveFileForAgent]);

  return {
    openFiles: visibleOpenFiles,
    activeTab: visibleActiveTab,
    setActiveTab,
    openFile,
    closeFile,
    updateContent,
    saveFile,
    reloadFile,
    resyncOpenFiles,
    handleFileChanged,
    ignorePathChange,
    dismissDiskChange,
    goOnFromDisk,
    remapOpenPaths,
    closeOpenPathsByPrefix,
    hasDirtyFiles: visibleOpenFiles.some((file) => file.dirty) || visibleDirtyFilePaths.length > 0,
    hasAnyDirtyFiles: visibleOpenFiles.some(file => file.dirty) || Object.values(dirtyFilePathsByAgent).some(paths => paths.length > 0),
    tabLimitDialog,
    getDirtyFilePaths,
    saveAllDirtyFiles,
    discardAllDirtyFiles,
    discardDirtyFilesFor,
  };
}
