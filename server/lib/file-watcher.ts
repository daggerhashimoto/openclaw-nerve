/**
 * File watcher for workspace files.
 *
 * Watches each known workspace's `MEMORY.md`, `memory/` directory, and
 * optionally the full workspace directory. Broadcasts SSE events so the UI can react:
 * - `memory.changed` — for backward compat (memory panel refresh)
 * - `file.changed` — for file browser (editor reload / AI lock)
 *
 * Per-source debouncing prevents duplicate events from a single save. The
 * event goes out at the end of the window, so a burst of writes to one path
 * always ends with an event that follows the last write. Workspace changes
 * are gathered per folder, so a bulk change (a clone, an install) sends a few
 * events per folder instead of one per file.
 * @module
 */

import path from 'node:path';
import { existsSync, readdirSync, watch, type Dirent, type FSWatcher } from 'node:fs';
import { broadcast } from '../routes/events.js';
import { config } from './config.js';
import { resolveAgentWorkspace, type AgentWorkspace } from './agent-workspace.js';
import { isExcluded } from './file-utils.js';
import { watchTree, type TreeWatch } from './tree-watcher.js';
import { listConfiguredAgentWorkspaces, resolveOpenClawConfigPath } from './openclaw-config.js';
import { isWorkspaceLocal } from './workspace-detect.js';

const rootDirWatchers = new Map<string, FSWatcher>();
const memoryWatchers = new Map<string, FSWatcher>();
const memoryDirWatchers = new Map<string, FSWatcher>();
const workspaceWatchers = new Map<string, TreeWatch>();

// Per-source debounce to avoid multiple events for single save
// (separate timers so MEMORY.md changes don't suppress daily file changes).
// The first change of a burst starts a window; later changes inside it join
// the same send, which goes out when the window ends. The window is not reset
// by later changes, so a file appended to all the time still updates every
// DEBOUNCE_MS instead of waiting for the writes to stop.
const pendingBySource = new Map<string, NodeJS.Timeout>();
const DEBOUNCE_MS = 500;
const WORKSPACE_PREFIX = 'workspace-';

// Workspace paths changed in one folder during one window, sent together when it ends: each path once, however
// often it was written. Every path is sent, because an open tab and the Config tab reload only on their own path.
const pendingWorkspacePaths = new Map<string, Set<string>>();

// A page's event stream queues 64 messages and is closed when that overflows (see sse-backpressure), so a
// bulk change is not broadcast in one go: its paths go out WORKSPACE_SEND_CHUNK at a time with a pause between
// chunks, across all folders and agents, and a path queued twice is sent once.
const WORKSPACE_SEND_CHUNK = 16;
const WORKSPACE_SEND_PAUSE_MS = 50;
const outgoingWorkspaceChanges = new Map<string, { agentId: string; filePath: string }>();
let outgoingWorkspaceTimer: NodeJS.Timeout | null = null;

// A safety valve. While workspace trees are watched, the event loop is checked every STALL_CHECK_MS. When a check
// runs STALL_MS late and a workspace's watch had changes in that time, that watch is the likely cause: it is
// stopped, logged, and tried again after STALL_COOLDOWN_MS. Its file browser falls back to manual refresh meanwhile.
const STALL_CHECK_MS = 500;
const STALL_MS = 2000;
const STALL_COOLDOWN_MS = 10 * 60_000;
const treeChangesSinceCheck = new Map<string, number>();
const stalledUntil = new Map<string, number>();
const stallRetryTimers = new Map<string, NodeJS.Timeout>();
let stallCheckTimer: NodeJS.Timeout | null = null;
let lastStallCheckAt = 0;

function startStallCheck(): void {
  if (stallCheckTimer) return;
  lastStallCheckAt = Date.now();
  stallCheckTimer = setInterval(checkForStall, STALL_CHECK_MS);
  stallCheckTimer.unref?.();
}

function stopStallCheck(): void {
  if (stallCheckTimer) clearInterval(stallCheckTimer);
  stallCheckTimer = null;
  treeChangesSinceCheck.clear();
  for (const timer of stallRetryTimers.values()) clearTimeout(timer);
  stallRetryTimers.clear();
  stalledUntil.clear();
}

function checkForStall(): void {
  const now = Date.now();
  const late = now - lastStallCheckAt - STALL_CHECK_MS;
  lastStallCheckAt = now;
  if (late >= STALL_MS) {
    for (const [agentId, changes] of treeChangesSinceCheck) {
      const watcher = workspaceWatchers.get(agentId);
      if (!watcher || changes === 0) continue;
      watcher.close();
      workspaceWatchers.delete(agentId);
      stalledUntil.set(agentId, now + STALL_COOLDOWN_MS);
      console.warn(
        `[file-watcher] ${agentId}: watching the workspace held the server up for ${late} ms; stopped for `
        + `${STALL_COOLDOWN_MS / 60_000} minutes, use manual refresh there meanwhile`,
      );
      const retry = setTimeout(() => {
        stallRetryTimers.delete(agentId);
        stalledUntil.delete(agentId);
        refreshWorkspaceWatchers();
      }, STALL_COOLDOWN_MS);
      retry.unref?.();
      stallRetryTimers.set(agentId, retry);
    }
  }
  treeChangesSinceCheck.clear();
  if (workspaceWatchers.size === 0 && stallRetryTimers.size === 0 && stallCheckTimer) {
    clearInterval(stallCheckTimer);
    stallCheckTimer = null;
  }
}

function broadcastSoon(source: string, send: () => void): void {
  if (pendingBySource.has(source)) return;
  pendingBySource.set(source, setTimeout(() => {
    pendingBySource.delete(source);
    send();
  }, DEBOUNCE_MS));
}

function clearPendingBroadcasts(): void {
  for (const timer of pendingBySource.values()) clearTimeout(timer);
  pendingBySource.clear();
  pendingWorkspacePaths.clear();
  if (outgoingWorkspaceTimer) clearTimeout(outgoingWorkspaceTimer);
  outgoingWorkspaceTimer = null;
  outgoingWorkspaceChanges.clear();
}

function sendWorkspaceChangeChunk(): void {
  let sent = 0;
  for (const [key, change] of outgoingWorkspaceChanges) {
    if (sent >= WORKSPACE_SEND_CHUNK) break;
    outgoingWorkspaceChanges.delete(key);
    broadcastWorkspaceFileChanged(change.agentId, change.filePath);
    sent += 1;
  }
  // The pause holds even when nothing is left, so what arrives during it waits its turn.
  outgoingWorkspaceTimer = setTimeout(() => {
    outgoingWorkspaceTimer = null;
    if (outgoingWorkspaceChanges.size > 0) sendWorkspaceChangeChunk();
  }, WORKSPACE_SEND_PAUSE_MS);
}

/** Queues a folder's changed paths; the first chunk goes at once unless a pause is running. */
function sendWorkspaceFilesChangedPaced(agentId: string, filePaths: Iterable<string>): void {
  for (const filePath of filePaths) {
    outgoingWorkspaceChanges.set(getScopedSourceKey(agentId, filePath), { agentId, filePath });
  }
  if (!outgoingWorkspaceTimer && outgoingWorkspaceChanges.size > 0) sendWorkspaceChangeChunk();
}

function queueWorkspaceFileChanged(agentId: string, filePath: string): void {
  const folder = filePath.includes('/') ? filePath.slice(0, filePath.lastIndexOf('/')) : '';
  const source = getScopedSourceKey(agentId, `workspace-folder:${folder}`);
  let paths = pendingWorkspacePaths.get(source);
  if (!paths) {
    paths = new Set();
    pendingWorkspacePaths.set(source, paths);
  }
  paths.add(filePath);

  broadcastSoon(source, () => {
    const batch = pendingWorkspacePaths.get(source);
    pendingWorkspacePaths.delete(source);
    sendWorkspaceFilesChangedPaced(agentId, batch ?? []);
  });
}

function getWatchFilename(filename: string | Buffer | null): string | null {
  if (typeof filename === 'string') return filename;
  if (filename) return filename.toString();
  return null;
}

function getScopedSourceKey(agentId: string, source: string): string {
  return `${agentId}:${source}`;
}

function broadcastWorkspaceFileChanged(agentId: string, filePath: string): void {
  broadcast('file.changed', {
    path: filePath,
    agentId,
  });
}

function broadcastWorkspaceMemoryChanged(agentId: string, file: string): void {
  broadcast('memory.changed', {
    source: 'file',
    file,
    agentId,
  });
}

function announceMemoryFileChanged(agentId: string): void {
  broadcastSoon(getScopedSourceKey(agentId, 'MEMORY.md'), () => {
    console.log(`[file-watcher] ${agentId}: MEMORY.md changed`);
    broadcastWorkspaceMemoryChanged(agentId, 'MEMORY.md');
    broadcastWorkspaceFileChanged(agentId, 'MEMORY.md');
  });
}

function announceDailyMemoryChanged(agentId: string, file: string): void {
  broadcastSoon(getScopedSourceKey(agentId, `daily:${file}`), () => {
    console.log(`[file-watcher] ${agentId}: ${file} changed`);
    broadcastWorkspaceMemoryChanged(agentId, file);
    broadcastWorkspaceFileChanged(agentId, `memory/${file}`);
  });
}

function discoverWorkspaces(): AgentWorkspace[] {
  const workspaces = new Map<string, AgentWorkspace>();
  const mainWorkspace = resolveAgentWorkspace('main');
  workspaces.set(mainWorkspace.agentId, mainWorkspace);

  for (const configured of listConfiguredAgentWorkspaces()) {
    if (configured.agentId === 'main') continue;
    workspaces.set(configured.agentId, {
      agentId: configured.agentId,
      workspaceRoot: configured.workspaceRoot,
      memoryPath: path.join(configured.workspaceRoot, 'MEMORY.md'),
      memoryDir: path.join(configured.workspaceRoot, 'memory'),
    });
  }

  const openclawDir = path.join(config.home, '.openclaw');
  if (!existsSync(openclawDir)) {
    return [...workspaces.values()];
  }

  for (const entry of readdirSync(openclawDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(WORKSPACE_PREFIX)) continue;

    const rawAgentId = entry.name.slice(WORKSPACE_PREFIX.length);
    if (!rawAgentId) continue;

    try {
      const workspace = resolveAgentWorkspace(rawAgentId);
      workspaces.set(workspace.agentId, workspace);
    } catch {
      // Ignore directories that are not valid agent workspaces.
    }
  }

  return [...workspaces.values()];
}

function closeWatchers(watchers: Map<string, { close(): void }>, agentIds?: Set<string>): void {
  for (const [agentId, watcher] of watchers.entries()) {
    if (agentIds && agentIds.has(agentId)) continue;
    watcher.close();
    watchers.delete(agentId);
  }
}

/**
 * A MEMORY.md or memory/ watch that failed has stopped for good (the file went away, or can no longer be read),
 * so it is dropped and the next refresh can watch the path again. Without an `error` listener the failure
 * would end the server.
 */
function dropWatcherOnError(watchers: Map<string, FSWatcher>, agentId: string, watcher: FSWatcher, label: string) {
  watcher.on('error', (err) => {
    console.warn(`[file-watcher] Stopped watching ${agentId}: ${label}:`, err.message);
    if (watchers.get(agentId) !== watcher) return;
    watchers.delete(agentId);
    watcher.close();
  });
}

function watchWorkspaceMemoryFile(workspace: AgentWorkspace): void {
  if (memoryWatchers.has(workspace.agentId) || !existsSync(workspace.memoryPath)) return;

  try {
    const watcher = watch(workspace.memoryPath, (eventType) => {
      if (eventType === 'change') {
        announceMemoryFileChanged(workspace.agentId);
        return;
      }
      if (eventType === 'rename') {
        // Atomic writes (write temp + rename) replace the inode on Linux, leaving the
        // old watcher stuck on the unlinked inode. Close it and re-attach if the file exists.
        if (memoryWatchers.get(workspace.agentId) === watcher) {
          memoryWatchers.delete(workspace.agentId);
        }
        watcher.close();
        if (existsSync(workspace.memoryPath)) {
          announceMemoryFileChanged(workspace.agentId);
          watchWorkspaceMemoryFile(workspace);
        }
      }
    });

    memoryWatchers.set(workspace.agentId, watcher);
    dropWatcherOnError(memoryWatchers, workspace.agentId, watcher, 'MEMORY.md');
    console.log(`[file-watcher] Watching ${workspace.agentId}: MEMORY.md`);
  } catch (err) {
    console.error(`[file-watcher] Failed to watch ${workspace.agentId}: MEMORY.md:`, (err as Error).message);
  }
}

function watchWorkspaceMemoryDir(workspace: AgentWorkspace): void {
  if (memoryDirWatchers.has(workspace.agentId) || !existsSync(workspace.memoryDir)) return;

  try {
    const watcher = watch(workspace.memoryDir, (_eventType, filename) => {
      const file = getWatchFilename(filename);
      if (!file?.endsWith('.md')) return;
      announceDailyMemoryChanged(workspace.agentId, file);
    });

    memoryDirWatchers.set(workspace.agentId, watcher);
    dropWatcherOnError(memoryDirWatchers, workspace.agentId, watcher, 'memory/');
    console.log(`[file-watcher] Watching ${workspace.agentId}: memory/ directory`);
  } catch (err) {
    console.error(`[file-watcher] Failed to watch ${workspace.agentId}: memory/:`, (err as Error).message);
  }
}

/**
 * A memory/ folder the agent made after Nerve started. On Linux the workspace tree reports the folder but not a
 * note written into it straight away, before the folder is watched itself, so the folder is watched from now on
 * and each note already in it is sent, under the same key its watcher uses so the next change is not sent twice.
 * The notes are listed after the watch is in place, so one written in between is not missed.
 */
function watchNewMemoryDir(workspace: AgentWorkspace): void {
  watchWorkspaceMemoryDir(workspace);
  const watcher = memoryDirWatchers.get(workspace.agentId);
  if (!watcher) return;

  let entries: Dirent[];
  try {
    entries = readdirSync(workspace.memoryDir, { withFileTypes: true });
  } catch {
    // A file named memory, or a folder that went again: it is not watched, so a memory/ made later still is
    memoryDirWatchers.delete(workspace.agentId);
    watcher.close();
    return;
  }
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith('.md')) announceDailyMemoryChanged(workspace.agentId, entry.name);
  }
}

/** A folder or file the workspace watch leaves out: what the file browser hides, and dot paths. */
function isSkippedInWorkspace(name: string): boolean {
  return isExcluded(name) || name.startsWith('.');
}

function watchWorkspaceTree(workspace: AgentWorkspace): void {
  if (!config.workspaceWatchRecursive) return;
  if (workspaceWatchers.has(workspace.agentId) || !existsSync(workspace.workspaceRoot)) return;
  if ((stalledUntil.get(workspace.agentId) ?? 0) > Date.now()) return;

  // A folder in the workspace the watch cannot read (another owner, mode 700, a Docker volume), the system's
  // limit on watches, or the folder cap: the rest of the workspace stays watched, and the first one is logged.
  let watchErrorLogged = false;
  try {
    const watcher = watchTree(workspace.workspaceRoot, {
      skip: isSkippedInWorkspace,
      onError: (err) => {
        if (watchErrorLogged) return;
        watchErrorLogged = true;
        console.warn(
          `[file-watcher] ${workspace.agentId}: part of the workspace cannot be watched, use manual refresh there:`,
          err.message,
        );
      },
      onChange: (normalized) => {
        treeChangesSinceCheck.set(workspace.agentId, (treeChangesSinceCheck.get(workspace.agentId) ?? 0) + 1);

        // MEMORY.md and memory/*.md have watchers of their own. One the agent wrote after Nerve started (a new
        // install has neither until the first memory) has none yet: it is watched from now on, and this change,
        // which that watcher never saw, is sent under the same key, so the next one is not sent twice.
        if (normalized === 'MEMORY.md') {
          if (!memoryWatchers.has(workspace.agentId)) {
            watchWorkspaceMemoryFile(workspace);
            announceMemoryFileChanged(workspace.agentId);
          }
          return;
        }
        if (normalized.startsWith('memory/')) {
          const file = normalized.slice('memory/'.length);
          if (!memoryDirWatchers.has(workspace.agentId) && file.endsWith('.md') && !file.includes('/')) {
            watchWorkspaceMemoryDir(workspace);
            announceDailyMemoryChanged(workspace.agentId, file);
          }
          return;
        }
        queueWorkspaceFileChanged(workspace.agentId, normalized);
        if (normalized === 'memory' && !memoryDirWatchers.has(workspace.agentId)) watchNewMemoryDir(workspace);
      },
    });

    workspaceWatchers.set(workspace.agentId, watcher);
    startStallCheck();
    console.log(`[file-watcher] Watching ${workspace.agentId}: workspace directory (${watcher.folderCount} folders)`);
  } catch (err) {
    console.warn(`[file-watcher] Recursive workspace watch failed for ${workspace.agentId}:`, (err as Error).message);
    console.warn('[file-watcher] File browser still works, use manual refresh for non-memory file updates.');
  }
}

function refreshWorkspaceWatchers(): void {
  const workspaces = discoverWorkspaces();
  const activeAgentIds = new Set(workspaces.map((workspace) => workspace.agentId));

  closeWatchers(memoryWatchers, activeAgentIds);
  closeWatchers(memoryDirWatchers, activeAgentIds);
  closeWatchers(workspaceWatchers, activeAgentIds);

  for (const workspace of workspaces) {
    watchWorkspaceMemoryFile(workspace);
    watchWorkspaceMemoryDir(workspace);
    watchWorkspaceTree(workspace);
  }
}

function startRootWorkspaceWatcher(): void {
  const openclawDir = path.join(config.home, '.openclaw');
  if (rootDirWatchers.size > 0) return;

  try {
    const configPath = resolveOpenClawConfigPath();
    const configDir = path.dirname(configPath);
    const configBasename = path.basename(configPath);
    const watchTargets = new Set<string>();

    if (existsSync(openclawDir)) watchTargets.add(openclawDir);
    if (existsSync(configDir)) watchTargets.add(configDir);

    for (const watchTarget of watchTargets) {
      const watcher = watch(watchTarget, (_eventType, filename) => {
        const file = getWatchFilename(filename);
        if (!file) return;

        const isConfigUpdate = watchTarget === configDir && file === configBasename;
        const isWorkspaceDiscovery = watchTarget === openclawDir && (
          file === 'workspace' ||
          file.startsWith(WORKSPACE_PREFIX)
        );

        if (isConfigUpdate || isWorkspaceDiscovery) {
          refreshWorkspaceWatchers();
        }
      });

      rootDirWatchers.set(watchTarget, watcher);
      dropWatcherOnError(rootDirWatchers, watchTarget, watcher, watchTarget);
    }
  } catch (err) {
    console.warn('[file-watcher] Failed to watch workspace root for new agent workspaces:', (err as Error).message);
  }
}

/**
 * Start watching workspace files for changes.
 * Call this during server startup.
 *
 * When the workspace is remote (NERVE_WORKSPACE_REMOTE=true or workspace
 * directory is not locally accessible), skips all file watchers since
 * there's nothing local to watch.
 */
export async function startFileWatcher(): Promise<void> {
  stopFileWatcher();

  // Check if the main workspace is local before setting up watchers
  const mainWorkspace = resolveAgentWorkspace('main');
  const isLocal = await isWorkspaceLocal(mainWorkspace.workspaceRoot);

  if (!isLocal) {
    console.log('[file-watcher] Workspace is remote — file watching disabled');
    return;
  }

  refreshWorkspaceWatchers();
  startRootWorkspaceWatcher();

  if (!config.workspaceWatchRecursive) {
    console.log('[file-watcher] Workspace recursive watch disabled via NERVE_WATCH_WORKSPACE_RECURSIVE=false. SSE file.changed events outside memory/ are off.');
  }
}

/**
 * Stop watching files.
 * Call this during graceful shutdown.
 */
export function stopFileWatcher(): void {
  stopStallCheck();
  clearPendingBroadcasts();
  closeWatchers(rootDirWatchers);
  closeWatchers(memoryWatchers);
  closeWatchers(memoryDirWatchers);
  closeWatchers(workspaceWatchers);
}
