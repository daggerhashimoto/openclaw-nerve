/**
 * Watching a workspace tree for changes, without walking into the folders nobody looks at.
 *
 * Node's `fs.watch(root, { recursive: true })` is native on macOS and Windows. On Linux it is
 * JavaScript: it watches every folder and tracks every file under the root, excluded or not, and
 * on each delete event it scans its own bookkeeping, so deleting a big tree costs time in the square
 * of its size on the main thread. Deleting a 20,000-file tree held the event loop for 31 seconds on
 * Node 24, and a 669 MB clone under an agent workspace froze production Nerve for 8 minutes.
 *
 * So on Linux the tree is watched one folder at a time (`folders` mode):
 * - each folder gets a non-recursive `fs.watch`, and a folder whose name `skip` matches (and
 *   everything under it) is never watched or scanned;
 * - the folders are kept in an index of parent to children, so a deleted subtree is dropped in time
 *   in its own size;
 * - a change in a folder schedules one short re-scan of it (`SCAN_DELAY_MS`), which watches the
 *   sub-folders that appeared and drops the ones that went;
 * - at most `maxFolders` folders are watched; past that, deeper changes need a manual refresh.
 *
 * Elsewhere (`native` mode) the platform's recursive watch is used, with `skip` applied to every
 * segment of a changed path. `folders` mode is for Linux, where inotify watches are live as soon as
 * they are made. On macOS libuv rebuilds one shared FSEvents stream each time a watch is added, and
 * changes made meanwhile can be lost, so a folder made during a burst of new folders may go unwatched.
 * @module
 */

import path from 'node:path';
import { promises as fsp, watch, type Dirent, type FSWatcher } from 'node:fs';

export type TreeWatchMode = 'native' | 'folders';

export interface TreeWatchOptions {
  /** A file or folder name to leave out: a folder it matches is not watched, and nothing under it is reported. */
  skip: (name: string) => boolean;
  /** A path under the root changed (created, written, renamed, deleted), relative and with `/` separators. */
  onChange: (relativePath: string) => void;
  /** Part of the tree cannot be watched (unreadable, the system's watch limit, the folder cap). The rest stays watched. */
  onError: (err: Error) => void;
  /** The most folders watched in `folders` mode. */
  maxFolders?: number;
  /** How to watch; by default `native` on macOS and Windows and `folders` elsewhere. */
  mode?: TreeWatchMode;
}

export interface TreeWatch {
  close(): void;
  /** How many folders are watched (1 in `native` mode). */
  readonly folderCount: number;
}

export const DEFAULT_MAX_FOLDERS = 4000;
/** How long a folder's re-scan waits after a change in it, so a burst of changes is one scan. */
export const SCAN_DELAY_MS = 100;

export function defaultTreeWatchMode(): TreeWatchMode {
  return process.platform === 'darwin' || process.platform === 'win32' ? 'native' : 'folders';
}

/** Watch `root` and everything under it that `skip` leaves in. Throws when the root itself cannot be watched. */
export function watchTree(root: string, options: TreeWatchOptions): TreeWatch {
  return (options.mode ?? defaultTreeWatchMode()) === 'native'
    ? watchNative(root, options)
    : new FolderTree(root, options);
}

function watchNative(root: string, options: TreeWatchOptions): TreeWatch {
  const watcher = watch(root, { recursive: true }, (_event, filename) => {
    const name = filename?.toString();
    if (!name) return;
    const relativePath = name.replace(/\\/g, '/');
    if (relativePath.split('/').some((segment) => segment && options.skip(segment))) return;
    options.onChange(relativePath);
  });
  watcher.on('error', (err) => options.onError(err));
  return { close: () => watcher.close(), folderCount: 1 };
}

function errnoCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
}

/** A folder that went away while it was being watched or scanned: not an error, just gone. */
function isGone(err: unknown): boolean {
  const code = errnoCode(err);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function parentOf(rel: string): string {
  const at = rel.lastIndexOf('/');
  return at < 0 ? '' : rel.slice(0, at);
}

class FolderTree implements TreeWatch {
  private readonly root: string;
  private readonly options: TreeWatchOptions;
  private readonly watchers = new Map<string, FSWatcher>();
  private readonly children = new Map<string, Set<string>>();
  private readonly scans = new Map<string, NodeJS.Timeout>();
  private readonly maxFolders: number;
  private closed = false;
  private capReported = false;

  constructor(root: string, options: TreeWatchOptions) {
    this.root = root;
    this.options = options;
    this.maxFolders = options.maxFolders ?? DEFAULT_MAX_FOLDERS;
    // The root is watched now, so a root that cannot be watched throws to the caller
    this.watchFolder('', true);
  }

  get folderCount(): number {
    return this.watchers.size;
  }

  close(): void {
    this.closed = true;
    for (const timer of this.scans.values()) clearTimeout(timer);
    this.scans.clear();
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
    this.children.clear();
  }

  private absolute(rel: string): string {
    return rel ? path.join(this.root, ...rel.split('/')) : this.root;
  }

  private watchFolder(rel: string, isRoot = false): void {
    if (this.closed || this.watchers.has(rel)) return;
    if (this.watchers.size >= this.maxFolders) {
      if (!this.capReported) {
        this.capReported = true;
        this.options.onError(new Error(`more than ${this.maxFolders} folders, changes in the rest need a manual refresh`));
      }
      return;
    }
    let watcher: FSWatcher;
    try {
      watcher = watch(this.absolute(rel), (event, filename) => this.onEvent(rel, event, filename));
    } catch (err) {
      if (isRoot) throw err;
      if (!isGone(err)) this.options.onError(err as Error);
      return;
    }
    watcher.on('error', (err) => {
      // The folder went away or can no longer be read: it, and what is under it, is no longer watched
      this.dropFolder(rel);
      if (!isGone(err)) this.options.onError(err);
    });
    this.watchers.set(rel, watcher);
    this.children.set(rel, new Set());
    if (rel) this.children.get(parentOf(rel))?.add(rel);
    void this.scan(rel);
  }

  /** Stop watching a folder and every folder under it: time in the size of that subtree. */
  private dropFolder(rel: string): void {
    const watcher = this.watchers.get(rel);
    if (!watcher) return;
    for (const child of this.children.get(rel) ?? []) this.dropFolder(child);
    watcher.close();
    this.watchers.delete(rel);
    this.children.delete(rel);
    if (rel) this.children.get(parentOf(rel))?.delete(rel);
    const timer = this.scans.get(rel);
    if (timer) clearTimeout(timer);
    this.scans.delete(rel);
  }

  private onEvent(rel: string, event: string, filename: string | Buffer | null): void {
    if (this.closed || !this.watchers.has(rel)) return;
    const name = filename?.toString();
    if (!name) {
      this.scheduleScan(rel);
      return;
    }
    if (this.options.skip(name)) return;
    const changed = rel ? `${rel}/${name}` : name;
    // A folder appearing or going is a rename in its parent; a write to a file is a change in place
    if (event === 'rename' || this.watchers.has(changed)) this.scheduleScan(rel);
    this.options.onChange(changed);
  }

  private scheduleScan(rel: string): void {
    if (this.scans.has(rel)) return;
    this.scans.set(rel, setTimeout(() => {
      this.scans.delete(rel);
      void this.scan(rel);
    }, SCAN_DELAY_MS));
  }

  /** Watch the sub-folders of `rel` that are not watched yet, and drop the watched ones that are gone. */
  private async scan(rel: string): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await fsp.readdir(this.absolute(rel), { withFileTypes: true });
    } catch (err) {
      if (this.closed) return;
      if (isGone(err)) this.dropFolder(rel);
      else if (rel) this.options.onError(err as Error);
      return;
    }
    if (this.closed || !this.watchers.has(rel)) return;
    const present = new Set<string>();
    for (const entry of entries) {
      // Only real folders: a symlink to a folder is not followed, as the file browser does not follow it either
      if (!entry.isDirectory() || this.options.skip(entry.name)) continue;
      present.add(rel ? `${rel}/${entry.name}` : entry.name);
    }
    for (const child of [...(this.children.get(rel) ?? [])]) {
      if (!present.has(child)) this.dropFolder(child);
    }
    for (const child of present) {
      if (!this.watchers.has(child)) this.watchFolder(child);
    }
  }
}
