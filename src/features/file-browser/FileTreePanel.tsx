/**
 * FileTreePanel: the Files column, or the drawer of a compact layout.
 *
 * Shows workspace files in a tree structure. Directories lazy-load on expand.
 * Double-click a file to open it as an editor tab.
 */

import { LoadingStatus } from '@/components/ui/LoadingStatus';
import { useRef, useState, useCallback, useEffect, useMemo } from 'react';
import { PanelLeft, RefreshCw, Search, X } from 'lucide-react';
import { ColumnEdge } from '@/components/ColumnEdge';
import { ToolButton } from '@/components/ui/ToolButton';
import { WordButton } from '@/components/ui/WordButton';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { FileSearch } from './FileSearch';
import { FileTreeNode } from './FileTreeNode';
import { buildFileTreeMenuActions } from './fileTreeMenuActions';
import {
  FILE_TREE_OVERSCAN_ROWS,
  fileRowHeight,
  flattenVisibleFileTree,
} from './fileTreeRows';
import { useFileSearch } from './hooks/useFileSearch';
import { FILES_LEAST, FILES_MOST, FILES_WIDTH } from './hooks/useFilesColumn';
import { useFileTree, type TreeSnapshot } from './hooks/useFileTree';
import type { RecentWorkspaces } from '@/features/workspace/recentWorkspaces';
import { GatewayUnavailable } from '@/components/GatewayUnavailable';
import { useGatewayLacks } from '@/lib/gatewayMethods';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { useSettings } from '@/contexts/SettingsContext';
import type { TreeEntry } from './types';
import { opensInEditor } from './utils/fileTypes';

/** How long a file change waits for the run state that explains it before it is forgotten. */
const PENDING_CHANGE_WINDOW_MS = 10_000;
const MENU_VIEWPORT_PADDING = 8;
const MENU_CURSOR_OFFSET = 6;
const MENU_ROW_TOP_OFFSET = 2;
const TOUCH_MENU_OFFSET_X = 0;
const TOUCH_MENU_OFFSET_Y = 0;
const UNDO_TOAST_TTL_MS = 10_000;
const NO_FILE_CHANGES: FileTreeChangeEvent[] = [];
/** Requests that change a path the watcher then reports under both names. */
const PATH_CHANGE_ENDPOINTS = new Set(['/api/files/rename', '/api/files/move', '/api/files/restore']);

/** Get parent directory path from a file path. */
function getParentDir(filePath: string): string {
  const idx = filePath.lastIndexOf('/');
  return idx === -1 ? '' : filePath.slice(0, idx);
}

/** Get basename (filename) from a file path. */
function basename(filePath: string): string {
  const idx = filePath.lastIndexOf('/');
  return idx === -1 ? filePath : filePath.slice(idx + 1);
}

export interface FileTreeChangeEvent {
  path: string;
  agentId: string;
  sequence: number;
  /** When the server noticed it, in ms. */
  ts?: number;
}

interface FileTreePanelProps {
  treeCache?: RecentWorkspaces<TreeSnapshot>;
  workspaceAgentId: string;
  /** `reveal` also shows the file in the tree, for one that was opened from the search. */
  onOpenFile: (path: string, options?: { reveal?: boolean }) => void;
  /** Direct tree navigation supersedes pending links. Programmatic reveals do not. */
  onUserSelect?: () => void;
  onAddToChat?: (path: string, kind: 'file' | 'directory', agentId?: string) => Promise<void> | void;
  addToChatEnabled?: boolean;
  onRemapOpenPaths?: (fromPath: string, toPath: string, targetAgentId?: string) => void;
  /** Called before a rename, move or restore request is sent, so its own file.changed events can be told from an agent's edits. */
  onPathChangeStart?: (path: string, targetAgentId?: string) => void;
  onCloseOpenPaths?: (pathPrefix: string, targetAgentId?: string) => void;
  /** Recent external file changes (SSE), oldest first; each refreshes the folder that holds it, once. */
  fileChanges?: FileTreeChangeEvent[];
  /** Changes when the server-events stream is back after a drop: the tree lists what it shows again. */
  resyncRequest?: number;
  /** Ask the tree to reveal and select a workspace path. */
  revealRequest?: { id: number; path: string; kind: 'file' | 'directory'; agentId: string } | null;
  /** The tree took on a reveal request. Drop it, or a panel that mounts later shows the path again. */
  onRevealHandled?: (id: number) => void;
  /** The drawer of a compact layout, not a column beside the chat. */
  isCompactLayout?: boolean;
  /** The operator put the files away. */
  onHide: () => void;
  /** Put away: the column slides out of sight and stays as it is until it is back. */
  collapsed: boolean;
  /** Width of the column, in design pixels. */
  width?: number;
  onWidthChange?: (width: number) => void;
  /** The file open in the center column; its row is tinted. */
  openPath?: string | null;
  /** Whether the agent is running now; files changed during a run are lit as live work. */
  agentRunning?: boolean;
}

interface FileOpResult {
  ok: boolean;
  from: string;
  to: string;
  undoTtlMs?: number;
  error?: string;
}

type FileTreeToastPayload =
  | { type: 'success' | 'error'; message: string }
  | { type: 'undo'; message: string; trashPath: string; ttlMs: number };

type FileTreeToast = FileTreeToastPayload & { agentId: string };
type ScopedSessionState = { agentId: string; sessionId: number };
type ScopedContextMenu = ScopedSessionState & {
  x: number;
  y: number;
  entry: TreeEntry;
  source: 'mouse' | 'touch';
  touchAnchorX?: number;
  touchAnchorY?: number;
};
type ScopedDeleteConfirmation = ScopedSessionState & { entry: TreeEntry };
type ScopedRenameState = ScopedSessionState & { path: string; value: string };
type ScopedDragSource = { agentId: string; entry: TreeEntry };
type ScopedPathState = { agentId: string; path: string };

function isSameScopedSession<T extends ScopedSessionState>(current: T | null, target: T | null): boolean {
  return Boolean(current && target && current.agentId === target.agentId && current.sessionId === target.sessionId);
}

export function FileTreePanel({
  workspaceAgentId = 'main',
  treeCache,
  onOpenFile,
  onUserSelect,
  onAddToChat,
  addToChatEnabled = false,
  onRemapOpenPaths,
  onPathChangeStart,
  onCloseOpenPaths,
  fileChanges = NO_FILE_CHANGES,
  resyncRequest = 0,
  revealRequest,
  onRevealHandled,
  isCompactLayout = false,
  onHide,
  collapsed,
  width = FILES_WIDTH,
  onWidthChange,
  openPath = null,
  agentRunning = false,
}: FileTreePanelProps) {
  const { showHiddenWorkspaceEntries, fontSize: textSize = 15 } = useSettings();
  const {
    entries, loading, error, expandedPaths, selectedPath,
    loadingPaths, workspaceInfo, toggleDirectory, selectFile, refresh, applyPathChange: applyPathChangeToTree,
    handleFileChange, refreshOpenDirectories, revealPath,
  } = useFileTree(workspaceAgentId, showHiddenWorkspaceEntries, treeCache);
  const search = useFileSearch(workspaceAgentId, showHiddenWorkspaceEntries, !collapsed);
  const { close: closeFileSearch, searchAgain } = search;
  const searchToggleRef = useRef<HTMLButtonElement>(null);
  // The panel renamed, moved, trashed or restored something: the tree and the search results both change.
  const applyPathChange = useCallback((from: string, to: string, targetAgentId: string) => {
    void applyPathChangeToTree(from, to, targetAgentId);
    searchAgain();
  }, [applyPathChangeToTree, searchAgain]);
  // A folder that a link, a path or the search showed here, until the operator picks something
  const [pointedOutPath, setPointedOutPath] = useState<string | null>(null);
  const selectEntry = useCallback((path: string) => {
    onUserSelect?.();
    setPointedOutPath(null);
    selectFile(path);
  }, [onUserSelect, selectFile]);
  const closeSearch = useCallback(() => {
    closeFileSearch();
    searchToggleRef.current?.focus();
  }, [closeFileSearch]);
  // Counts what was shown in the tree on request, so it scrolls to a row that was open and selected already, too.
  const [shownCount, setShownCount] = useState(0);
  // A workspace that lives on the gateway, on a gateway without agents.files.list, cannot be listed at all.
  const filesAbsent = useGatewayLacks('agents.files.list');
  const cannotListFiles = Boolean(workspaceInfo?.remoteWorkspace) && filesAbsent;

  // React to external file changes. Every change newer than the last one handled counts, so changes that land
  // together (a new folder and its first file) all refresh; sequence keeps repeated same-path events distinct,
  // and agentId prevents a stale event from one workspace from replaying in another. On mount only the
  // latest change is handled, not the ones before it.
  const lastHandledChangeSequenceRef = useRef((fileChanges.at(-1)?.sequence ?? 1) - 1);
  // The file the running agent last changed: lit with a live pane until the run ends.
  const [livePath, setLivePath] = useState<string | null>(null);
  // A change that arrives a beat before the run state does: remembered, and lit once the run shows.
  const pendingChangeRef = useRef<{ path: string; at: number } | null>(null);
  useEffect(() => {
    const fresh = fileChanges.filter((change) => change.sequence > lastHandledChangeSequenceRef.current);
    if (fresh.length === 0) return;
    lastHandledChangeSequenceRef.current = fresh[fresh.length - 1].sequence;

    const changedPaths = fresh
      .filter((change) => change.agentId === workspaceAgentId)
      .map((change) => change.path);
    if (changedPaths.length === 0) return;

    // One listing per folder, however many of its files changed.
    const listedFolders = new Set<string>();
    for (const changedPath of changedPaths) {
      const folder = getParentDir(changedPath);
      if (listedFolders.has(folder)) continue;
      listedFolders.add(folder);
      handleFileChange(changedPath);
    }

    const latestPath = changedPaths[changedPaths.length - 1];
    if (agentRunning) setLivePath(latestPath);
    else pendingChangeRef.current = { path: latestPath, at: Date.now() };
  }, [agentRunning, fileChanges, handleFileChange, workspaceAgentId]);

  // The stream dropped and came back: what changed meanwhile never sent an event, so list the open folders again.
  // The value at mount is already handled, so a panel that opens later does not read twice.
  const lastHandledResyncRef = useRef(resyncRequest);
  useEffect(() => {
    if (lastHandledResyncRef.current === resyncRequest) return;
    lastHandledResyncRef.current = resyncRequest;
    void refreshOpenDirectories();
  }, [refreshOpenDirectories, resyncRequest]);

  // The pane goes dark when the run ends or the workspace changes. Mounting the panel
  // (the compact drawer opens) is not a workspace change, so a live file stays lit.
  useEffect(() => {
    if (!agentRunning) {
      setLivePath(null);
      return;
    }
    const pending = pendingChangeRef.current;
    pendingChangeRef.current = null;
    if (pending && Date.now() - pending.at < PENDING_CHANGE_WINDOW_MS) setLivePath(pending.path);
  }, [agentRunning]);
  const previousWorkspaceRef = useRef(workspaceAgentId);
  useEffect(() => {
    if (previousWorkspaceRef.current === workspaceAgentId) return;
    previousWorkspaceRef.current = workspaceAgentId;
    setLivePath(null);
  }, [workspaceAgentId]);

  const lastHandledRevealIdRef = useRef<number | null>(null);
  useEffect(() => {
    if (!revealRequest) return;
    if (revealRequest.agentId !== workspaceAgentId) return;
    if (lastHandledRevealIdRef.current === revealRequest.id) return;

    lastHandledRevealIdRef.current = revealRequest.id;
    onRevealHandled?.(revealRequest.id);
    const { kind, path } = revealRequest;
    void (async () => {
      await revealPath(path, kind, workspaceAgentId);
      // Only a file is selected as well, and the tree scrolls to what is selected.
      if (kind === 'file') setShownCount((count) => count + 1);
      else setPointedOutPath(path);
    })();
  }, [onRevealHandled, revealPath, revealRequest, workspaceAgentId]);

  const panelRef = useRef<HTMLDivElement>(null);
  const treeScrollRef = useRef<HTMLDivElement>(null);
  const [treeScrollTop, setTreeScrollTop] = useState(0);
  // The row the arrow keys moved to. It may lie outside the rows that are drawn, so it is scrolled in first.
  const [focusPath, setFocusPath] = useState<string | null>(null);
  const [treeViewportHeight, setTreeViewportHeight] = useState(0);

  useEffect(() => {
    const scrollEl = treeScrollRef.current;
    if (!scrollEl) return undefined;

    const updateViewport = () => {
      setTreeViewportHeight(scrollEl.clientHeight);
    };

    updateViewport();

    const resizeObserver = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(updateViewport)
      : null;
    resizeObserver?.observe(scrollEl);
    window.addEventListener('resize', updateViewport);

    return () => {
      resizeObserver?.disconnect();
      window.removeEventListener('resize', updateViewport);
    };
  }, [collapsed]);

  const [contextMenu, setContextMenu] = useState<ScopedContextMenu | null>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const contextMenuSessionIdRef = useRef(0);
  const suppressMouseDownUntilRef = useRef(0);

  const [renameState, setRenameState] = useState<ScopedRenameState | null>(null);
  const renameSessionIdRef = useRef(0);
  const renameInFlightRef = useRef<Set<string>>(new Set());

  const [dragSource, setDragSource] = useState<ScopedDragSource | null>(null);
  const [dropTargetPath, setDropTargetPath] = useState<ScopedPathState | null>(null);
  // Moving without dragging: the entry waits here until a folder is picked
  const [moving, setMoving] = useState<ScopedDragSource | null>(null);

  const [toast, setToast] = useState<FileTreeToast | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const workspaceAgentIdRef = useRef(workspaceAgentId);

  // Permanent delete confirmation state
  const [deleteConfirmation, setDeleteConfirmation] = useState<ScopedDeleteConfirmation | null>(null);
  const deleteConfirmationSessionIdRef = useRef(0);

  const clearToastTimer = useCallback(() => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
  }, []);

  const dismissToast = useCallback(() => {
    clearToastTimer();
    setToast(null);
  }, [clearToastTimer]);

  const clearContextMenuIfCurrent = useCallback((targetContextMenu: ScopedContextMenu | null) => {
    setContextMenu((currentContextMenu) => (
      isSameScopedSession(currentContextMenu, targetContextMenu) ? null : currentContextMenu
    ));
  }, []);

  const clearRenameIfCurrent = useCallback((targetRenameState: ScopedRenameState | null) => {
    setRenameState((currentRenameState) => (
      isSameScopedSession(currentRenameState, targetRenameState) ? null : currentRenameState
    ));
  }, []);

  const clearDeleteConfirmationIfCurrent = useCallback((targetDeleteConfirmation: ScopedDeleteConfirmation | null) => {
    setDeleteConfirmation((currentDeleteConfirmation) => (
      isSameScopedSession(currentDeleteConfirmation, targetDeleteConfirmation)
        ? null
        : currentDeleteConfirmation
    ));
  }, []);

  const showToastForAgent = useCallback((
    targetAgentId: string,
    nextToast: FileTreeToastPayload,
    timeoutMs?: number,
  ) => {
    if (workspaceAgentIdRef.current !== targetAgentId) return;

    clearToastTimer();
    const toastWithAgentId = { ...nextToast, agentId: targetAgentId } as FileTreeToast;
    setToast(toastWithAgentId);

    if (timeoutMs && timeoutMs > 0) {
      toastTimerRef.current = window.setTimeout(() => {
        setToast((currentToast) => (currentToast === toastWithAgentId ? null : currentToast));
        toastTimerRef.current = null;
      }, timeoutMs);
    }
  }, [clearToastTimer]);

  const openSearchResult = useCallback(async (entry: TreeEntry) => {
    if (opensInEditor(entry)) {
      onOpenFile(entry.path, { reveal: true });
      return;
    }
    // A folder, or a file without a viewer: show where it is.
    onUserSelect?.();
    closeSearch();
    const listed = await revealPath(entry.path, entry.type, workspaceAgentId, { select: true });
    if (!listed) {
      showToastForAgent(workspaceAgentId, { type: 'error', message: `Could not show ${entry.name} in the tree` }, 4500);
      return;
    }
    setPointedOutPath(entry.path);
    setShownCount((count) => count + 1);
  }, [closeSearch, onOpenFile, onUserSelect, revealPath, showToastForAgent, workspaceAgentId]);

  const visibleToast = toast?.agentId === workspaceAgentId ? toast : null;
  const visibleContextMenu = contextMenu?.agentId === workspaceAgentId ? contextMenu : null;
  const visibleDeleteConfirmation = deleteConfirmation?.agentId === workspaceAgentId
    ? deleteConfirmation
    : null;
  const visibleRenameState = renameState?.agentId === workspaceAgentId ? renameState : null;
  const visibleDragSource = dragSource?.agentId === workspaceAgentId ? dragSource.entry : null;
  const visibleDropTargetPath = dropTargetPath?.agentId === workspaceAgentId ? dropTargetPath.path : null;
  const movingEntry = moving?.agentId === workspaceAgentId ? moving.entry : null;
  const flatRows = useMemo(() => flattenVisibleFileTree(entries, expandedPaths), [entries, expandedPaths]);
  const touch = useMediaQuery('(pointer: coarse)') || isCompactLayout;
  const rowHeight = fileRowHeight(textSize, touch);
  const rawStartIndex = Math.floor(treeScrollTop / rowHeight) - FILE_TREE_OVERSCAN_ROWS;
  const maxStartIndex = Math.max(0, flatRows.length - 1);
  const visibleStartIndex = Math.min(maxStartIndex, Math.max(0, rawStartIndex));
  const visibleCapacity = treeViewportHeight > 0
    ? Math.ceil(treeViewportHeight / rowHeight) + FILE_TREE_OVERSCAN_ROWS * 2
    : 80;
  const visibleEndIndex = Math.min(flatRows.length, visibleStartIndex + visibleCapacity);
  const virtualRows = flatRows.slice(visibleStartIndex, visibleEndIndex);
  const virtualTreeHeight = flatRows.length * rowHeight;
  // Not the height itself: the tree also gets shorter when the search bar opens, and stays where it is then.
  const treeHasHeight = treeViewportHeight > 0;

  useEffect(() => {
    const scrollEl = treeScrollRef.current;
    if (focusPath === null || !scrollEl) return;
    const index = flatRows.findIndex((row) => row.entry.path === focusPath);
    const row = scrollEl.querySelector<HTMLElement>(`[data-tree-path="${CSS.escape(focusPath)}"]`);
    // A renamed row comes with the next reading of its folder. The focus waits for it, unless it is needed elsewhere.
    if (index < 0 && !row && document.activeElement === document.body) return;
    if (index >= 0 && !row) {
      scrollEl.scrollTop = Math.max(0, (index + 1) * rowHeight - scrollEl.clientHeight);
      setTreeScrollTop(scrollEl.scrollTop);
      return;
    }
    row?.focus();
    row?.scrollIntoView?.({ block: 'nearest' });
    setFocusPath(null);
  }, [flatRows, focusPath, rowHeight, treeScrollTop]);

  useEffect(() => {
    if (!selectedPath) return;
    const scrollEl = treeScrollRef.current;
    if (!scrollEl) return;

    const selectedIndex = flatRows.findIndex((row) => row.entry.path === selectedPath);
    if (selectedIndex < 0) return;

    const viewportHeight = scrollEl.clientHeight;
    if (!treeHasHeight || viewportHeight <= 0) return;

    const rowTop = selectedIndex * rowHeight;
    const rowBottom = rowTop + rowHeight;
    const currentTop = scrollEl.scrollTop;
    const currentBottom = currentTop + viewportHeight;
    if (rowTop >= currentTop && rowBottom <= currentBottom) return;

    let nextTop = rowTop < currentTop ? rowTop : rowBottom - viewportHeight;
    if (rowBottom <= currentTop || rowTop >= currentBottom) {
      // Out of sight: bring it in with rows on both sides, so an opened folder shows what it holds.
      const lowestTop = Math.max(0, flatRows.length * rowHeight - viewportHeight);
      nextTop = Math.min(lowestTop, Math.max(0, rowTop - Math.floor(viewportHeight / 3)));
    }
    scrollEl.scrollTop = nextTop;
    setTreeScrollTop(nextTop);
  }, [flatRows, rowHeight, selectedPath, shownCount, treeHasHeight]);

  useEffect(() => {
    workspaceAgentIdRef.current = workspaceAgentId;
    if (toast && toast.agentId !== workspaceAgentId) {
      dismissToast();
    }
    if (contextMenu && contextMenu.agentId !== workspaceAgentId) {
      setContextMenu(null);
    }
    if (deleteConfirmation && deleteConfirmation.agentId !== workspaceAgentId) {
      setDeleteConfirmation(null);
    }
    if (renameState && renameState.agentId !== workspaceAgentId) {
      setRenameState(null);
    }
    if (dragSource && dragSource.agentId !== workspaceAgentId) {
      setDragSource(null);
    }
    if (dropTargetPath && dropTargetPath.agentId !== workspaceAgentId) {
      setDropTargetPath(null);
    }
    if (moving && moving.agentId !== workspaceAgentId) {
      setMoving(null);
    }
  }, [contextMenu, deleteConfirmation, dismissToast, dragSource, dropTargetPath, moving, renameState, toast, workspaceAgentId]);

  useEffect(() => () => clearToastTimer(), [clearToastTimer]);

  // Close context menu on outside click / escape
  useEffect(() => {
    if (!visibleContextMenu) return;

    const onMouseDown = (event: MouseEvent) => {
      if (visibleContextMenu.source === 'touch' && Date.now() < suppressMouseDownUntilRef.current) return;
      const target = event.target as Node;
      if (contextMenuRef.current?.contains(target)) return;
      setContextMenu(null);
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      // Used up here, so the app's own Escape (which stops a running reply) stands down.
      event.preventDefault();
      setContextMenu(null);
    };

    document.addEventListener('mousedown', onMouseDown);
    // Capture phase, so a menu open inside a panel or drawer closes before it.
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [visibleContextMenu]);

  // Clamp context menu within the file explorer bounds after render.
  useEffect(() => {
    if (!visibleContextMenu || !contextMenuRef.current) return;

    const menuEl = contextMenuRef.current;
    const width = menuEl.offsetWidth;
    const height = menuEl.offsetHeight;
    const panelRect = panelRef.current?.getBoundingClientRect();
    const visualViewport = window.visualViewport;
    const viewportLeft = visualViewport?.offsetLeft ?? 0;
    const viewportTop = visualViewport?.offsetTop ?? 0;
    const viewportWidth = visualViewport?.width ?? window.innerWidth;
    const viewportHeight = visualViewport?.height ?? window.innerHeight;

    const minX = visibleContextMenu.source === 'touch'
      ? viewportLeft + MENU_VIEWPORT_PADDING
      : (panelRect ? panelRect.left + MENU_VIEWPORT_PADDING : MENU_VIEWPORT_PADDING);
    const minY = visibleContextMenu.source === 'touch'
      ? viewportTop + MENU_VIEWPORT_PADDING
      : (panelRect ? panelRect.top + MENU_VIEWPORT_PADDING : MENU_VIEWPORT_PADDING);
    const maxX = visibleContextMenu.source === 'touch'
      ? Math.max(minX, viewportLeft + viewportWidth - width - MENU_VIEWPORT_PADDING)
      : (panelRect
        ? Math.max(minX, panelRect.right - width - MENU_VIEWPORT_PADDING)
        : Math.max(MENU_VIEWPORT_PADDING, window.innerWidth - width - MENU_VIEWPORT_PADDING));
    const maxY = visibleContextMenu.source === 'touch'
      ? Math.max(minY, viewportTop + viewportHeight - height - MENU_VIEWPORT_PADDING)
      : (panelRect
        ? Math.max(minY, panelRect.bottom - height - MENU_VIEWPORT_PADDING)
        : Math.max(MENU_VIEWPORT_PADDING, window.innerHeight - height - MENU_VIEWPORT_PADDING));

    const targetX = visibleContextMenu.source === 'touch'
      ? (visibleContextMenu.touchAnchorX ?? visibleContextMenu.x)
      : visibleContextMenu.x;
    const targetY = visibleContextMenu.source === 'touch'
      ? ((visibleContextMenu.touchAnchorY ?? visibleContextMenu.y) - height)
      : visibleContextMenu.y;

    const nextX = Math.min(Math.max(targetX, minX), maxX);
    const nextY = Math.min(Math.max(targetY, minY), maxY);

    if (nextX !== visibleContextMenu.x || nextY !== visibleContextMenu.y) {
      setContextMenu((prev) => (prev ? { ...prev, x: nextX, y: nextY } : prev));
    }
  }, [visibleContextMenu]);

  // A menu takes the focus when it opens, and hands it back to the row it came from
  const menuPath = visibleContextMenu?.entry.path;
  useEffect(() => {
    if (menuPath === undefined) return;
    const before = document.activeElement;
    contextMenuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true });
    const menu = contextMenuRef.current;
    return () => {
      const lost = document.activeElement === document.body || menu?.contains(document.activeElement);
      if (lost && before instanceof HTMLElement && before.isConnected) before.focus({ preventScroll: true });
    };
  }, [menuPath]);

  const handleMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next = event.key === 'ArrowDown' ? (at + 1) % items.length
      : event.key === 'ArrowUp' ? (at - 1 + items.length) % items.length
      : event.key === 'Home' ? 0
      : event.key === 'End' ? items.length - 1
      : -1;
    if (event.key === 'Tab') setContextMenu(null);
    if (next < 0 || items.length === 0) return;
    event.preventDefault();
    items[next].focus();
  };

  // Escape ends a move that waits for its folder, before it does anything else
  const isMoving = movingEntry !== null;
  useEffect(() => {
    if (!isMoving) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || panelRef.current?.checkVisibility?.() === false) return;
      event.preventDefault();
      setMoving(null);
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [isMoving]);

  // Escape closes the search from anywhere in the panel, and while nothing has the focus: a row that had it goes
  // away with a rename or a trashed file. A menu or a rename that closes on Escape uses the key up first.
  const searchIsOpen = search.isOpen;
  useEffect(() => {
    if (!searchIsOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      const panel = panelRef.current;
      const focused = document.activeElement;
      if (focused && focused !== document.body && !panel?.contains(focused)) return;
      // Behind the Desk or the board the panel is only hidden, and Escape is theirs.
      if (panel?.checkVisibility?.() === false) return;
      // Used up here, so the app's own Escape (which stops a running reply) stands down.
      event.preventDefault();
      closeSearch();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [closeSearch, searchIsOpen]);

  const postFileOp = useCallback(async <T extends { ok?: boolean; error?: string }>(
    endpoint: string,
    body: Record<string, unknown>,
    targetAgentId = workspaceAgentId,
  ): Promise<T> => {
    // The watcher can report a rename before the response arrives.
    if (PATH_CHANGE_ENDPOINTS.has(endpoint)) {
      const sourcePath = body.sourcePath ?? body.path;
      if (typeof sourcePath === 'string') onPathChangeStart?.(sourcePath, targetAgentId);
    }

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, agentId: targetAgentId }),
    });

    let data: T;
    try {
      data = await res.json() as T;
    } catch {
      throw new Error('Invalid server response');
    }

    if (!res.ok || data.ok === false) {
      throw new Error(data.error || 'Operation failed');
    }

    return data;
  }, [onPathChangeStart, workspaceAgentId]);

  /** Gives the focus to a row, after what had it here has gone. Somebody who moved on meanwhile keeps theirs. */
  const takeFocus = useCallback((path: string | undefined) => {
    const active = document.activeElement;
    if (path !== undefined && (!active || active === document.body || active.closest('[data-files], [role="menu"], [role="dialog"]'))) setFocusPath(path);
  }, []);
  /** For a row that is about to go: the one beside it takes the focus afterwards. */
  const focusBeside = useCallback((path: string) => {
    const at = flatRows.findIndex((row) => row.entry.path === path);
    const beside = (flatRows[at + 1] ?? flatRows[at - 1])?.entry.path;
    return () => takeFocus(beside);
  }, [flatRows, takeFocus]);

  const runMove = useCallback(async (sourcePath: string, targetDirPath: string) => {
    const focusNext = focusBeside(sourcePath);
    try {
      // Dragging onto .trash behaves like explicit trash action.
      if (targetDirPath === '.trash' && !sourcePath.startsWith('.trash/')) {
        // In custom workspaces, treat drag-to-trash as regular move since undo system doesn't exist
        if (workspaceInfo?.isCustomWorkspace) {
          const result = await postFileOp<FileOpResult>('/api/files/move', {
            sourcePath,
            targetDirPath: '.trash',
          });
          applyPathChange(result.from, result.to, workspaceAgentId);
          focusNext();
          onRemapOpenPaths?.(result.from, result.to, workspaceAgentId);
          selectFile(result.to, workspaceAgentId);
          showToastForAgent(workspaceAgentId, { type: 'success', message: `Moved ${basename(result.from)} to .trash` }, 3000);
          return;
        }

        const result = await postFileOp<FileOpResult>('/api/files/trash', { path: sourcePath });
        onCloseOpenPaths?.(result.from, workspaceAgentId);
        applyPathChange(result.from, result.to, workspaceAgentId);
        focusNext();
        showToastForAgent(
          workspaceAgentId,
          {
            type: 'undo',
            message: `Moved ${basename(result.from)} to Trash`,
            trashPath: result.to,
            ttlMs: result.undoTtlMs ?? UNDO_TOAST_TTL_MS,
          },
          result.undoTtlMs ?? UNDO_TOAST_TTL_MS,
        );
        return;
      }

      const result = await postFileOp<FileOpResult>('/api/files/move', {
        sourcePath,
        targetDirPath,
      });
      applyPathChange(result.from, result.to, workspaceAgentId);
      focusNext();
      onRemapOpenPaths?.(result.from, result.to, workspaceAgentId);
      selectFile(result.to, workspaceAgentId);
      showToastForAgent(workspaceAgentId, { type: 'success', message: `Moved ${basename(result.from)}` }, 3000);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Move failed';
      showToastForAgent(workspaceAgentId, { type: 'error', message }, 4500);
    }
  }, [focusBeside, applyPathChange, onCloseOpenPaths, onRemapOpenPaths, postFileOp, selectFile, showToastForAgent, workspaceAgentId, workspaceInfo]);

  const canDropToTarget = useCallback((source: TreeEntry, targetDirPath: string): boolean => {
    if (source.path === '.trash') return false;

    // No-op move to same parent
    if (getParentDir(source.path) === targetDirPath) return false;

    // Drag to trash allowed (soft-delete flow), unless already in trash.
    if (targetDirPath === '.trash') {
      return !source.path.startsWith('.trash/');
    }

    if (source.type === 'directory') {
      if (targetDirPath === source.path) return false;
      if (targetDirPath.startsWith(`${source.path}/`)) return false;
    }

    return true;
  }, []);

  const handleContextMenu = useCallback((entry: TreeEntry, event: React.MouseEvent) => {
    event.preventDefault();
    selectEntry(entry.path);
    const targetRect = event.currentTarget.getBoundingClientRect();
    const nextX = Math.min(event.clientX + MENU_CURSOR_OFFSET, targetRect.right - MENU_VIEWPORT_PADDING);
    const nextY = targetRect.top + MENU_ROW_TOP_OFFSET;
    contextMenuSessionIdRef.current += 1;
    setContextMenu({
      agentId: workspaceAgentId,
      sessionId: contextMenuSessionIdRef.current,
      x: nextX,
      y: nextY,
      entry,
      source: 'mouse',
    });
  }, [selectEntry, workspaceAgentId]);

  const openTouchContextMenu = useCallback((entry: TreeEntry, touchPoint: { x: number; y: number }) => {
    selectEntry(entry.path);
    contextMenuSessionIdRef.current += 1;
    suppressMouseDownUntilRef.current = Date.now() + 500;
    setContextMenu({
      agentId: workspaceAgentId,
      sessionId: contextMenuSessionIdRef.current,
      x: touchPoint.x + TOUCH_MENU_OFFSET_X,
      y: touchPoint.y + TOUCH_MENU_OFFSET_Y,
      entry,
      source: 'touch',
      touchAnchorX: touchPoint.x,
      touchAnchorY: touchPoint.y,
    });
  }, [selectEntry, workspaceAgentId]);

  const openCompactActionsMenu = useCallback((entry: TreeEntry, anchorRect: DOMRect) => {
    setContextMenu((currentContextMenu) => {
      if (
        currentContextMenu
        && currentContextMenu.agentId === workspaceAgentId
        && currentContextMenu.source === 'mouse'
        && currentContextMenu.entry.path === entry.path
      ) {
        return null;
      }

      contextMenuSessionIdRef.current += 1;
      return {
        agentId: workspaceAgentId,
        sessionId: contextMenuSessionIdRef.current,
        x: anchorRect.right - MENU_CURSOR_OFFSET,
        y: anchorRect.bottom + MENU_VIEWPORT_PADDING,
        entry,
        source: 'mouse',
      };
    });
  }, [workspaceAgentId]);

  const startRename = useCallback((entry: TreeEntry) => {
    if (entry.path === '.trash') {
      showToastForAgent(workspaceAgentId, { type: 'error', message: 'Cannot rename .trash root' }, 3500);
      return;
    }
    renameSessionIdRef.current += 1;
    setRenameState({
      agentId: workspaceAgentId,
      sessionId: renameSessionIdRef.current,
      path: entry.path,
      value: entry.name,
    });
    setContextMenu(null);
  }, [showToastForAgent, workspaceAgentId]);

  const handleRenameChange = useCallback((value: string) => {
    setRenameState((currentRenameState) => {
      if (!currentRenameState || currentRenameState.agentId !== workspaceAgentId) return currentRenameState;
      return { ...currentRenameState, value };
    });
  }, [workspaceAgentId]);

  const renamedPath = renameState?.path;
  const cancelRename = useCallback(() => {
    setRenameState(null);
    if (renamedPath !== undefined) setFocusPath(renamedPath);
  }, [renamedPath]);

  const commitRename = useCallback(async () => {
    if (!renameState) return;

    const renameSession = renameState;
    const renameSessionKey = `${renameSession.agentId}:${renameSession.sessionId}`;
    if (renameInFlightRef.current.has(renameSessionKey)) return;

    // Done with Enter the field still has the focus, and its row takes it back. Somebody who pressed elsewhere is there already.
    const withKey = document.activeElement?.classList.contains('file-rename') ?? false;
    const targetAgentId = renameSession.agentId;
    const nextName = renameSession.value.trim();
    if (!nextName) {
      showToastForAgent(targetAgentId, { type: 'error', message: 'Name cannot be empty' }, 3000);
      clearRenameIfCurrent(renameSession);
      if (withKey) setFocusPath(renameSession.path);
      return;
    }

    renameInFlightRef.current.add(renameSessionKey);
    try {
      const result = await postFileOp<FileOpResult>('/api/files/rename', {
        path: renameSession.path,
        newName: nextName,
      }, targetAgentId);
      clearRenameIfCurrent(renameSession);
      applyPathChange(result.from, result.to, targetAgentId);
      onRemapOpenPaths?.(result.from, result.to, targetAgentId);
      selectFile(result.to, targetAgentId);
      if (withKey) setFocusPath(result.to);
      showToastForAgent(targetAgentId, { type: 'success', message: `Renamed to ${basename(result.to)}` }, 3000);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Rename failed';
      showToastForAgent(targetAgentId, { type: 'error', message }, 4500);
      clearRenameIfCurrent(renameSession);
      if (withKey) setFocusPath(renameSession.path);
    } finally {
      renameInFlightRef.current.delete(renameSessionKey);
    }
  }, [applyPathChange, clearRenameIfCurrent, onRemapOpenPaths, postFileOp, renameState, selectFile, showToastForAgent]);

  const moveToTrash = useCallback(async (entry: TreeEntry) => {
    const targetAgentId = workspaceAgentId;
    const originatingContextMenu = visibleContextMenu?.entry.path === entry.path
      ? visibleContextMenu
      : null;

    if (entry.path === '.trash' || entry.path.startsWith('.trash/')) {
      showToastForAgent(targetAgentId, { type: 'error', message: 'Item is already in Trash' }, 3000);
      setContextMenu(null);
      return;
    }

    // Show confirmation for permanent deletion
    if (workspaceInfo?.isCustomWorkspace) {
      deleteConfirmationSessionIdRef.current += 1;
      setDeleteConfirmation({
        agentId: targetAgentId,
        sessionId: deleteConfirmationSessionIdRef.current,
        entry,
      });
      setContextMenu(null);
      return;
    }

    // Normal trash behavior (no confirmation)
    const focusNext = focusBeside(entry.path);
    try {
      const result = await postFileOp<FileOpResult>('/api/files/trash', { path: entry.path }, targetAgentId);
      onCloseOpenPaths?.(result.from, targetAgentId);
      applyPathChange(result.from, result.to, targetAgentId);
      clearContextMenuIfCurrent(originatingContextMenu);
      focusNext();
      showToastForAgent(
        targetAgentId,
        {
          type: 'undo',
          message: `Moved ${basename(result.from)} to Trash`,
          trashPath: result.to,
          ttlMs: result.undoTtlMs ?? UNDO_TOAST_TTL_MS,
        },
        result.undoTtlMs ?? UNDO_TOAST_TTL_MS,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Move to trash failed';
      showToastForAgent(targetAgentId, { type: 'error', message }, 4500);
      clearContextMenuIfCurrent(originatingContextMenu);
    }
  }, [focusBeside, applyPathChange, clearContextMenuIfCurrent, onCloseOpenPaths, postFileOp, showToastForAgent, visibleContextMenu, workspaceAgentId, workspaceInfo]);

  const confirmPermanentDelete = useCallback(async (confirmation: ScopedDeleteConfirmation) => {
    const targetAgentId = confirmation.agentId;
    try {
      const result = await postFileOp<FileOpResult>('/api/files/trash', { path: confirmation.entry.path }, targetAgentId);
      onCloseOpenPaths?.(result.from, targetAgentId);
      applyPathChange(result.from, result.to, targetAgentId);
      showToastForAgent(
        targetAgentId,
        { type: 'success', message: `Permanently deleted ${basename(result.from)}` },
        3000,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Permanent deletion failed';
      showToastForAgent(targetAgentId, { type: 'error', message }, 4500);
    } finally {
      clearDeleteConfirmationIfCurrent(confirmation);
    }
  }, [applyPathChange, clearDeleteConfirmationIfCurrent, onCloseOpenPaths, postFileOp, showToastForAgent]);

  const restoreEntry = useCallback(async (entryPath: string, targetAgentId = workspaceAgentId) => {
    try {
      const result = await postFileOp<FileOpResult>('/api/files/restore', { path: entryPath }, targetAgentId);
      applyPathChange(result.from, result.to, targetAgentId);
      onRemapOpenPaths?.(result.from, result.to, targetAgentId);
      selectFile(result.to, targetAgentId);
      takeFocus(result.to);
      showToastForAgent(targetAgentId, { type: 'success', message: `Restored ${basename(result.to)}` }, 3000);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Restore failed';
      showToastForAgent(targetAgentId, { type: 'error', message }, 4500);
    }
  }, [takeFocus, applyPathChange, onRemapOpenPaths, postFileOp, selectFile, showToastForAgent, workspaceAgentId]);

  const handleUndoToast = useCallback(async () => {
    if (!visibleToast || visibleToast.type !== 'undo') return;
    const { trashPath, agentId: targetAgentId } = visibleToast;
    dismissToast();
    await restoreEntry(trashPath, targetAgentId);
  }, [dismissToast, restoreEntry, visibleToast]);

  const handleDragStart = useCallback((entry: TreeEntry, event: React.DragEvent) => {
    if (entry.path === '.trash') return;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', entry.path);
    setDragSource({ agentId: workspaceAgentId, entry });
    selectEntry(entry.path);
  }, [selectEntry, workspaceAgentId]);

  const handleDragEnd = useCallback(() => {
    setDragSource(null);
    setDropTargetPath(null);
  }, []);

  const handleDragOverDirectory = useCallback((entry: TreeEntry, event: React.DragEvent) => {
    if (!visibleDragSource) return;
    if (!canDropToTarget(visibleDragSource, entry.path)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    setDropTargetPath({ agentId: workspaceAgentId, path: entry.path });
  }, [canDropToTarget, visibleDragSource, workspaceAgentId]);

  const handleDragLeaveDirectory = useCallback((entry: TreeEntry, event: React.DragEvent) => {
    if (visibleDropTargetPath !== entry.path) return;
    const relatedTarget = event.relatedTarget as Node | null;
    if (relatedTarget && event.currentTarget.contains(relatedTarget)) return;
    setDropTargetPath(null);
  }, [visibleDropTargetPath]);

  const handleDropDirectory = useCallback((entry: TreeEntry, event: React.DragEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (!visibleDragSource) return;

    const source = visibleDragSource;
    setDragSource(null);
    setDropTargetPath(null);

    if (!canDropToTarget(source, entry.path)) return;
    void runMove(source.path, entry.path);
  }, [canDropToTarget, runMove, visibleDragSource]);

  const handleRootDragOver = useCallback((event: React.DragEvent) => {
    if (!visibleDragSource) return;
    if (!canDropToTarget(visibleDragSource, '')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    setDropTargetPath({ agentId: workspaceAgentId, path: '.' });
  }, [canDropToTarget, visibleDragSource, workspaceAgentId]);

  const handleRootDrop = useCallback((event: React.DragEvent) => {
    event.preventDefault();
    if (!visibleDragSource) return;

    const source = visibleDragSource;
    setDragSource(null);
    setDropTargetPath(null);

    if (!canDropToTarget(source, '')) return;
    void runMove(source.path, '');
  }, [canDropToTarget, runMove, visibleDragSource]);

  const moveTo = (targetDirPath: string) => {
    if (!movingEntry) return;
    setMoving(null);
    void runMove(movingEntry.path, targetDirPath);
  };

  // As in any tree: up and down move through the rows, right opens a folder, left closes it or goes to its parent
  const handleTreeKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const row = event.target as HTMLElement;
    const path = row.dataset.treePath;
    if (path === undefined || event.altKey || event.ctrlKey || event.metaKey) return;
    const at = flatRows.findIndex((candidate) => candidate.entry.path === path);
    const { entry } = flatRows[at] ?? {};
    if (!entry) return;
    const isOpenFolder = entry.type === 'directory' && expandedPaths.has(entry.path);
    let next: string | undefined;
    switch (event.key) {
      case 'ArrowDown': next = flatRows[at + 1]?.entry.path; break;
      case 'ArrowUp': next = flatRows[at - 1]?.entry.path; break;
      case 'Home': next = flatRows[0]?.entry.path; break;
      case 'End': next = flatRows[flatRows.length - 1]?.entry.path; break;
      case 'ArrowRight':
        if (isOpenFolder) next = flatRows[at + 1]?.entry.path;
        else if (entry.type === 'directory') toggleDirectory(entry.path);
        break;
      case 'ArrowLeft':
        if (isOpenFolder) toggleDirectory(entry.path);
        else next = getParentDir(entry.path) || undefined;
        break;
      case 'F2': startRename(entry); break;
      default: return;
    }
    event.preventDefault();
    if (next !== undefined) setFocusPath(next);
  };

  const menuEntry = visibleContextMenu?.entry ?? null;
  const menuActions = menuEntry
    ? buildFileTreeMenuActions(menuEntry, {
        addToChatEnabled,
        canAddToChat: Boolean(onAddToChat),
        isCustomWorkspace: Boolean(workspaceInfo?.isCustomWorkspace),
        onRestore: () => { void restoreEntry(menuEntry.path); },
        onAddToChat: () => {
          const itemKind = menuEntry.type === 'directory' ? 'directory' : 'file';
          void Promise
            .resolve(onAddToChat?.(menuEntry.path, itemKind, workspaceAgentId))
            .catch((error: unknown) => {
              const fallbackMessage = itemKind === 'directory'
                ? 'Failed to add directory to chat'
                : 'Failed to add file to chat';
              const message = error instanceof Error ? error.message : fallbackMessage;
              console.error('[FileTreePanel] add-to-chat failed:', error);
              showToastForAgent(workspaceAgentId, { type: 'error', message }, 4500);
            });
        },
        onRename: () => startRename(menuEntry),
        onMove: () => setMoving({ agentId: workspaceAgentId, entry: menuEntry }),
        onTrash: () => { void moveToTrash(menuEntry); },
      })
    : [];

  // One row takes the focus of the Tab key: the selected one while it is drawn, else the first
  const tabStop = virtualRows.find((row) => row.entry.path === selectedPath)?.entry.path ?? virtualRows[0]?.entry.path;

  return (
    <div
      ref={panelRef}
      className="flex h-full min-h-0 w-full flex-col"
      onContextMenu={(e) => {
        // Right-click on empty panel area closes any open context menu.
        if (e.target === e.currentTarget) {
          e.preventDefault();
          setContextMenu(null);
        }
      }}
    >
      <div
        className="column-head gap-0 pl-[1.6rem] pr-[0.8rem]"
        data-drop={visibleDropTargetPath === '.' || undefined}
        onDragOver={handleRootDragOver}
        onDragLeave={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          if (visibleDropTargetPath === '.') setDropTargetPath(null);
        }}
        onDrop={handleRootDrop}
      >
        <h2 className="type-card min-w-0 flex-1 truncate leading-[1.5rem]">Files</h2>
        {!cannotListFiles && (
          <ToolButton
            ref={searchToggleRef}
            icon={Search}
            label="Search files"
            onClick={search.isOpen ? closeSearch : search.open}
            aria-expanded={search.isOpen}
          />
        )}
        <ToolButton
          icon={RefreshCw}
          label="Refresh files"
          onClick={() => {
            refresh(workspaceAgentId);
            searchAgain({ fresh: true });
          }}
        />
        <ToolButton icon={PanelLeft} label="Hide files" title="Hide files (Ctrl+B)" data-files-tool onClick={onHide} />
      </div>
      {workspaceInfo?.isCustomWorkspace && (
        <p className="type-mono shrink-0 truncate border-b border-border px-[1.6rem] py-[0.4rem]" title={workspaceInfo.rootPath}>
          {workspaceInfo.rootPath}
        </p>
      )}
      {movingEntry && (
        <div role="status" className="type-small flex shrink-0 flex-wrap items-baseline gap-x-[0.8rem] border-b border-border px-[1.6rem] py-[0.5333rem]">
          <span className="min-w-0 flex-[1_1_100%] break-words text-foreground">Pick a folder for {movingEntry.name}.</span>
          {canDropToTarget(movingEntry, '') && <WordButton tone="info" onClick={() => moveTo('')}>Top of the workspace</WordButton>}
          <WordButton onClick={() => setMoving(null)}>Cancel</WordButton>
        </div>
      )}

        {/* Tree content */}
        {error && entries.length > 0 && (
          <div role="alert" className="type-small flex flex-wrap items-baseline gap-x-[0.8rem] border-b border-border px-[1.6rem] py-[0.5333rem] text-red-text">
            Could not refresh. Showing the last file list.
            <WordButton onClick={() => refresh(workspaceAgentId)}>Retry</WordButton>
          </div>
        )}
        <FileSearch
          search={search}
          compact={isCompactLayout}
          selectedPath={selectedPath}
          hiddenEntriesShown={showHiddenWorkspaceEntries}
          onOpen={(entry) => { void openSearchResult(entry); }}
          onClose={closeSearch}
          onContextMenu={handleContextMenu}
          onOpenActions={openCompactActionsMenu}
          renamingPath={visibleRenameState?.path || null}
          renameValue={visibleRenameState?.value || ''}
          onRenameChange={handleRenameChange}
          onRenameCommit={() => { void commitRename(); }}
          onRenameCancel={cancelRename}
        >
          <div
            ref={treeScrollRef}
            className="file-scroll"
            role="tree"
            aria-label="Files"
            onKeyDown={handleTreeKeyDown}
            onScroll={(event) => setTreeScrollTop(event.currentTarget.scrollTop)}
          >
            {loading ? (
              <LoadingStatus label="Loading files" />
            ) : error && entries.length === 0 ? (
              <div role="alert" className="type-small px-[1.6rem] text-red-text">
                <p className="mb-[0.5333rem]">{error}</p>
                <WordButton onClick={() => refresh(workspaceAgentId)}>Retry</WordButton>
              </div>
            ) : entries.length === 0 && cannotListFiles ? (
              <GatewayUnavailable what="workspace files" />
            ) : entries.length === 0 ? (
              <p className="type-small px-[1.6rem]">Empty workspace</p>
            ) : (
              <div className="relative" style={{ height: virtualTreeHeight }}>
                {virtualRows.map((row) => (
                  <div
                    key={row.entry.path}
                    className="absolute left-0 right-0"
                    style={{
                      top: row.index * rowHeight,
                      height: rowHeight,
                    }}
                  >
                    <FileTreeNode
                      entry={row.entry}
                      depth={row.depth}
                      expandedPaths={expandedPaths}
                      selectedPath={selectedPath}
                      openPath={openPath}
                      pointedOut={row.entry.path === pointedOutPath}
                      tabStop={row.entry.path === tabStop}
                      loadingPaths={loadingPaths}
                      onToggleDir={toggleDirectory}
                      onOpenFile={onOpenFile}
                      onTouchLongPress={isCompactLayout ? undefined : openTouchContextMenu}
                      onSelect={selectEntry}
                      onContextMenu={handleContextMenu}
                      dragSourcePath={visibleDragSource?.path || null}
                      dropTargetPath={visibleDropTargetPath}
                      onDragStart={handleDragStart}
                      onDragEnd={handleDragEnd}
                      onDragOverDirectory={handleDragOverDirectory}
                      onDragLeaveDirectory={handleDragLeaveDirectory}
                      onDropDirectory={handleDropDirectory}
                      renamingPath={search.coversTree ? null : visibleRenameState?.path || null}
                      renameValue={visibleRenameState?.value || ''}
                      onRenameChange={handleRenameChange}
                      onRenameCommit={() => { void commitRename(); }}
                      onRenameCancel={cancelRename}
                      renderChildren={false}
                      compact={isCompactLayout}
                      onOpenActions={openCompactActionsMenu}
                      onMoveHere={movingEntry && row.entry.type === 'directory' && canDropToTarget(movingEntry, row.entry.path) ? moveTo : undefined}
                      livePath={livePath}
                    />
                  </div>
                ))}
              </div>
            )}
          </div>
        </FileSearch>

      {/* Context menu */}
      {visibleContextMenu && menuEntry && (
        <div
          ref={contextMenuRef}
          role="menu"
          aria-label={`Actions for ${menuEntry.name}`}
          className="menu surface-float fixed touch-manipulation select-none"
          style={{
            left: visibleContextMenu.x,
            top: visibleContextMenu.y,
            WebkitTouchCallout: 'none',
          }}
          onKeyDown={handleMenuKeyDown}
        >
          {menuActions.length > 0 ? (
            menuActions.map((action) => {
              const Icon = action.icon;
              return (
                <button
                  key={action.id}
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  className="menu-item w-full"
                  data-tone={action.destructive ? 'failed' : undefined}
                  onClick={() => {
                    setContextMenu(null);
                    action.onSelect();
                  }}
                >
                  <Icon aria-hidden="true" />
                  {action.label}
                </button>
              );
            })
          ) : (
            <p className="menu-label type-small">No actions</p>
          )}
        </div>
      )}

      {/* Toast */}
      {visibleToast && (
        <div className="file-toast toast surface-float type-text">
          <span role={visibleToast.type === 'error' ? 'alert' : 'status'} className={visibleToast.type === 'error' ? 'text-red-text' : 'text-heading'}>
            {visibleToast.message}
          </span>
          {visibleToast.type === 'undo' && <WordButton onClick={() => { void handleUndoToast(); }}>Undo</WordButton>}
          <button type="button" className="reach self-center text-muted-foreground hover:text-heading" onClick={dismissToast} aria-label="Dismiss">
            <X className="size-[0.9333rem]" aria-hidden="true" />
          </button>
        </div>
      )}

      {!isCompactLayout && onWidthChange && (
        <ColumnEdge
          label="Width of the files"
          width={width}
          least={FILES_LEAST}
          most={FILES_MOST}
          usual={FILES_WIDTH}
          textSize={textSize}
          onDrag={(next) => panelRef.current?.closest<HTMLElement>('.files-column')?.style.setProperty('--files-width', String(next))}
          onChange={onWidthChange}
          className="-right-[5px]"
        />
      )}

      {/* Permanent delete confirmation dialog */}
      {visibleDeleteConfirmation && (
        <ConfirmDialog
          open={true}
          title="Permanently delete"
          message={`Are you sure you want to permanently delete "${visibleDeleteConfirmation.entry.name}"? This action cannot be undone.`}
          confirmLabel="Delete permanently"
          cancelLabel="Cancel"
          variant="danger"
          onConfirm={() => { void confirmPermanentDelete(visibleDeleteConfirmation); }}
          onCancel={() => setDeleteConfirmation(null)}
        />
      )}
    </div>
  );
}
