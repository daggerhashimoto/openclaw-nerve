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
import { existsSync, readdirSync, watch, type FSWatcher } from 'node:fs';
import { broadcast } from '../routes/events.js';
import { config } from './config.js';
import { resolveAgentWorkspace, type AgentWorkspace } from './agent-workspace.js';
import { isExcluded } from './file-utils.js';
import { listConfiguredAgentWorkspaces, resolveOpenClawConfigPath } from './openclaw-config.js';
import { isWorkspaceLocal } from './workspace-detect.js';

const rootDirWatchers = new Map<string, FSWatcher>();
const memoryWatchers = new Map<string, FSWatcher>();
const memoryDirWatchers = new Map<string, FSWatcher>();
const workspaceWatchers = new Map<string, FSWatcher>();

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

// Node's own recursive watcher, the one Linux uses, throws some watch failures from inside its callbacks (a folder
// that is already unreadable when it appears, the system's limit on watches), where no `error` listener can catch
// them, so they would end the server. While a recursive workspace watch runs there, a process-level listener keeps
// the server up for exactly those, logging each distinct one once. Any other error ends the server as it does with
// no listener: the error and its stack on stderr, exit code 1.
let recursiveWatchGuardInstalled = false;
const loggedRecursiveWatchErrors = new Set<string>();

/** True only for a failed system call thrown from inside Node's internal recursive watcher. */
export function isRecursiveWatchInternalError(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error
    && typeof (err as NodeJS.ErrnoException).syscall === 'string'
    && typeof err.stack === 'string'
    && err.stack.includes('node:internal/fs/recursive_watch');
}

function surviveRecursiveWatchError(err: unknown): void {
  if (isRecursiveWatchInternalError(err)) {
    if (loggedRecursiveWatchErrors.has(err.message)) return;
    loggedRecursiveWatchErrors.add(err.message);
    console.warn('[file-watcher] part of a workspace cannot be watched, use manual refresh there:', err.message);
    return;
  }
  console.error(err);
  process.exit(1);
}

/** Installed once, with the first recursive workspace watch, where Node runs its own JS recursive watcher. */
function installRecursiveWatchGuard(): void {
  if (recursiveWatchGuardInstalled || process.platform === 'darwin' || process.platform === 'win32') return;
  recursiveWatchGuardInstalled = true;
  process.on('uncaughtException', surviveRecursiveWatchError);
}

function removeRecursiveWatchGuard(): void {
  if (!recursiveWatchGuardInstalled) return;
  recursiveWatchGuardInstalled = false;
  process.off('uncaughtException', surviveRecursiveWatchError);
  loggedRecursiveWatchErrors.clear();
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

function closeWatchers(watchers: Map<string, FSWatcher>, agentIds?: Set<string>): void {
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
      if (eventType !== 'change') return;
      announceMemoryFileChanged(workspace.agentId);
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

function watchWorkspaceTree(workspace: AgentWorkspace): void {
  if (!config.workspaceWatchRecursive) return;
  if (workspaceWatchers.has(workspace.agentId) || !existsSync(workspace.workspaceRoot)) return;

  try {
    const watcher = watch(workspace.workspaceRoot, { recursive: true }, (_eventType, filename) => {
      const file = getWatchFilename(filename);
      if (!file) return;

      const normalized = file.replace(/\\/g, '/');
      const segments = normalized.split('/');
      if (segments.some(seg => seg && (isExcluded(seg) || seg.startsWith('.')))) return;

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
    });

    workspaceWatchers.set(workspace.agentId, watcher);
    installRecursiveWatchGuard();
    // A folder in the workspace the watch cannot read (another owner, mode 700, a Docker volume) or the
    // system's limit on watches: on Linux the rest of the workspace stays watched, so the watcher is kept
    // and the error logged once. Without an `error` listener the failure would end the server. Node 24
    // throws the same failures from inside its watcher instead when a folder is already unreadable as it
    // appears; the process-level guard above keeps the server up for those.
    let watchErrorLogged = false;
    watcher.on('error', (err) => {
      if (watchErrorLogged) return;
      watchErrorLogged = true;
      console.warn(
        `[file-watcher] ${workspace.agentId}: part of the workspace cannot be watched, use manual refresh there:`,
        err.message,
      );
    });
    console.log(`[file-watcher] Watching ${workspace.agentId}: workspace directory (recursive)`);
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
  removeRecursiveWatchGuard();
  clearPendingBroadcasts();
  closeWatchers(rootDirWatchers);
  closeWatchers(memoryWatchers);
  closeWatchers(memoryDirWatchers);
  closeWatchers(workspaceWatchers);
}
