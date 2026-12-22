/**
 * File browser API routes.
 *
 * Provides directory tree listing and file reading for the workspace
 * file browser UI. All paths are relative to the workspace root
 * (~/.openclaw/workspace/) and validated against traversal + exclusion rules.
 *
 * When the workspace is not locally accessible, falls back to gateway RPC
 * for top-level persona files. Mutation endpoints (rename, move, trash,
 * restore) return 501 for remote workspaces.
 *
 * GET  /api/files/paths — Bounded workspace paths for the command palette
 * GET  /api/files/search — Find files and folders by name in the whole workspace
 * GET  /api/files/tree  — List directory entries (lazy, depth-limited)
 * GET  /api/files/read  — Read a text file's content
 * PUT  /api/files/write — Write/update a text file
 * @module
 */

import { Hono, type Context } from 'hono';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import type { Dirent } from 'node:fs';
import { Readable } from 'node:stream';
import path from 'node:path';
import {
  getWorkspaceRoot,
  resolveWorkspacePathForRoot,
  isExcluded,
  isBinary,
  shouldIncludeDirent,
  MAX_FILE_SIZE,
} from '../lib/file-utils.js';
import { forgetWorkspaceNames, searchFileNames, searchWorkspaceFiles } from '../lib/file-search.js';
import { writeTextAtomicallyAllowCreate } from '../lib/files.js';
import { config } from '../lib/config.js';
import {
  FileOpError,
  moveEntry,
  renameEntry,
  restoreEntry,
  trashEntry,
} from '../lib/file-ops.js';
import { InvalidAgentIdError, resolveAgentWorkspace } from '../lib/agent-workspace.js';
import { invalidateWorkspaceDetectCache, isWorkspaceLocal } from '../lib/workspace-detect.js';
import { gatewayFilesList, gatewayFilesGet, gatewayFilesSet } from '../lib/gateway-rpc.js';
import { gatewayUnsupportedAction, gatewayUnsupportedRead, unsupportedRequirement } from '../lib/gateway-support.js';

const app = new Hono();

// Whatever a request here changes, also one that fails half way, the next search sees.
app.on(['POST', 'PUT'], '/api/files/*', async (_c, next) => {
  await next();
  forgetWorkspaceNames();
});

// ── Types ────────────────────────────────────────────────────────────

interface TreeEntry {
  name: string;
  path: string;
  type: 'file' | 'directory';
  size?: number;
  mtime?: number;
  binary?: boolean;
  children?: TreeEntry[] | null;
  // Directories whose own listing exceeded its page budget: set to true and
  // include `childrenNextCursor` so the caller can resume at
  // `?path=<this.path>&cursor=<childrenNextCursor>`.
  childrenTruncated?: boolean;
  childrenNextCursor?: string;
}

interface ScopedWorkspace {
  agentId: string;
  workspaceRoot: string;
  isCustomWorkspace: boolean;
}

interface DirectoryListing {
  entries: TreeEntry[];
  totalEntries: number;
  returnedEntries: number;
  limit: number;
  cursor: number;
  truncated: boolean;
  nextCursor?: string;
}

interface ListingBudget {
  remaining: number;
  truncated: boolean;
}

const DEFAULT_TREE_LIMIT = 1_000;
const MAX_TREE_LIMIT = 5_000;
const DEFAULT_MAX_TREE_RESPONSE_ENTRIES = 5_000;
const STAT_CONCURRENCY = 16;

function getMaxTreeResponseEntries(): number {
  return config.fileBrowserMaxTreeEntries > 0
    ? config.fileBrowserMaxTreeEntries
    : DEFAULT_MAX_TREE_RESPONSE_ENTRIES;
}

// ── Helpers ──────────────────────────────────────────────────────────

function resolveScopedWorkspace(agentId?: string): ScopedWorkspace {
  const customRoot = (config.fileBrowserRoot || '').trim();
  if (customRoot) {
    return {
      agentId: 'main',
      workspaceRoot: getWorkspaceRoot(),
      isCustomWorkspace: true,
    };
  }

  const workspace = resolveAgentWorkspace(agentId);
  return {
    agentId: workspace.agentId,
    workspaceRoot: workspace.workspaceRoot,
    isCustomWorkspace: false,
  };
}

function handleAgentWorkspaceError(c: Context, err: unknown) {
  if (err instanceof InvalidAgentIdError) {
    return c.json({ ok: false, error: err.message }, 400);
  }
  const message = err instanceof Error ? err.message : 'Invalid workspace request';
  return c.json({ ok: false, error: message }, 500);
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function parseTreeLimit(value: string | undefined): number {
  return Math.min(parsePositiveInt(value, DEFAULT_TREE_LIMIT), MAX_TREE_LIMIT);
}

function parseTreeCursor(value: string | undefined): number {
  return parsePositiveInt(value, 0);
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

async function listDirectoryPage(
  dirPath: string,
  basePath: string,
  depth: number,
  showHidden: boolean,
  options: {
    cursor: number;
    limit: number;
    budget: ListingBudget;
    // Per-child page size for recursive descents. Defaults to `limit`. The
    // shared budget still caps total response size; this field is the future
    // hook for differentiated per-child paging without changing call shape.
    childLimit?: number;
  },
): Promise<DirectoryListing> {
  let items;
  try {
    items = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return {
      entries: [],
      totalEntries: 0,
      returnedEntries: 0,
      limit: options.limit,
      cursor: options.cursor,
      truncated: false,
    };
  }

  const visibleItems = items
    .filter((item) => shouldIncludeDirent(item, basePath, showHidden))
    // Sort: directories first, then alphabetical (case-insensitive)
    .sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    });

  const totalEntries = visibleItems.length;
  const start = Math.min(options.cursor, totalEntries);
  const pageItems = visibleItems.slice(start, start + options.limit);
  const entries: TreeEntry[] = [];

  const directories = pageItems.filter((item) => item.isDirectory());
  const files = pageItems.filter((item) => item.isFile());
  const childLimit = options.childLimit ?? options.limit;

  // Track items consumed from `pageItems` so nextCursor reflects what was
  // actually included, not the slice length. If the shared budget exhausts
  // mid-loop, the cursor must point at the first unconsumed item so a
  // follow-up paginated request can reach it (issue #345).
  let dirsConsumed = 0;
  let filesConsumed = 0;

  for (const item of directories) {
    if (options.budget.remaining <= 0) {
      options.budget.truncated = true;
      break;
    }
    options.budget.remaining -= 1;
    const relativePath = basePath ? path.join(basePath, item.name) : item.name;
    const fullPath = path.join(dirPath, item.name);

    const childListing = depth > 1
      ? await listDirectoryPage(fullPath, relativePath, depth - 1, showHidden, {
          cursor: 0,
          limit: childLimit,
          budget: options.budget,
          childLimit,
        })
      : null;

    entries.push({
      name: item.name,
      path: relativePath,
      type: 'directory',
      children: childListing?.entries ?? null,
      ...(childListing?.truncated ? { childrenTruncated: true } : {}),
      ...(childListing?.nextCursor ? { childrenNextCursor: childListing.nextCursor } : {}),
    });
    dirsConsumed += 1;
  }

  // Only process files at this level if every selected directory was fully
  // consumed. If the dir loop broke on budget, skipping the files here keeps
  // `nextCursor` pointing at the first dropped sibling rather than past it.
  if (dirsConsumed === directories.length) {
    const allowedFileCount = Math.min(files.length, Math.max(0, options.budget.remaining));
    if (allowedFileCount < files.length) {
      options.budget.truncated = true;
    }
    options.budget.remaining -= allowedFileCount;

    const fileEntries = await mapWithConcurrency<Dirent, TreeEntry | null>(
      files.slice(0, allowedFileCount),
      STAT_CONCURRENCY,
      async (item) => {
        const relativePath = basePath ? path.join(basePath, item.name) : item.name;
        const fullPath = path.join(dirPath, item.name);
        try {
          const stat = await fs.stat(fullPath);
          return {
            name: item.name,
            path: relativePath,
            type: 'file' as const,
            size: stat.size,
            mtime: Math.floor(stat.mtimeMs),
            binary: isBinary(item.name) || undefined,
          };
        } catch {
          return null;
        }
      },
    );

    entries.push(...fileEntries.filter((entry): entry is TreeEntry => Boolean(entry)));
    filesConsumed = allowedFileCount;
  }

  const consumed = dirsConsumed + filesConsumed;
  const nextCursor = start + consumed < totalEntries ? String(start + consumed) : undefined;

  return {
    entries,
    totalEntries,
    returnedEntries: entries.length,
    limit: options.limit,
    cursor: start,
    truncated: Boolean(nextCursor) || options.budget.truncated,
    nextCursor,
  };
}

async function listDirectory(
  dirPath: string,
  basePath: string,
  depth: number,
  showHidden: boolean,
  cursor: number,
  limit: number,
): Promise<DirectoryListing> {
  return listDirectoryPage(dirPath, basePath, depth, showHidden, {
    cursor,
    limit,
    budget: {
      remaining: getMaxTreeResponseEntries(),
      truncated: false,
    },
  });
}

function handleFileOpError(c: Context, err: unknown) {
  if (err instanceof FileOpError) {
    return c.json({ ok: false, error: err.message, code: err.code }, err.status);
  }
  const message = err instanceof Error ? err.message : 'Operation failed';
  return c.json({ ok: false, error: message }, 500);
}

/** Convert gateway file list to TreeEntry format for the UI. */
function gatewayFilesToTree(
  files: Awaited<ReturnType<typeof gatewayFilesList>>,
  showHidden: boolean,
): TreeEntry[] {
  return files
    .filter((f) => !f.missing)
    .filter((f) => showHidden || !f.name.startsWith('.') || f.name === '.nerveignore' || f.name === '.trash')
    .map((f) => ({
      name: f.name,
      path: f.name,
      type: 'file' as const,
      size: f.size,
      mtime: f.updatedAtMs,
    }));
}

function normalizeWorkspaceLookupPath(input: string, workspaceRoots: string[] = []): string {
  const trimmed = input.trim();
  if (trimmed === '/workspace' || trimmed === '/workspace/') {
    return '.';
  }

  if (trimmed.startsWith('/workspace/')) {
    return trimmed.slice('/workspace/'.length);
  }

  const normalizedWorkspaceRoots = workspaceRoots
    .map((root) => getWorkspaceRoot(root).split(path.sep).join('/').replace(/\/+$/, ''))
    .filter((root, index, array) => Boolean(root) && array.indexOf(root) === index);

  for (const normalizedWorkspaceRoot of normalizedWorkspaceRoots) {
    if (trimmed === normalizedWorkspaceRoot || trimmed === `${normalizedWorkspaceRoot}/`) {
      return '.';
    }

    if (trimmed.startsWith(`${normalizedWorkspaceRoot}/`)) {
      return trimmed.slice(normalizedWorkspaceRoot.length + 1);
    }
  }

  return trimmed;
}

async function getWorkspaceLookupRoots(workspaceRoot: string): Promise<string[]> {
  const root = getWorkspaceRoot(workspaceRoot);
  const realRoot = await fs.realpath(root).catch(() => root);
  return realRoot === root ? [root] : [root, realRoot];
}

// The search term never leaves the browser. Walk names only, with a separate
// visit budget so a tree full of excluded entries cannot monopolize the server.
async function searchPaths(root: string, limit: number, signal: AbortSignal) {
  const paths: string[] = [];
  const pending = [''];
  const deadline = Date.now() + 600;
  let visited = 0;
  let truncated = false;
  for (let i = 0; i < pending.length; i++) {
    if (signal.aborted || Date.now() >= deadline) return { paths, truncated: true };
    const prefix = pending[i];
    try {
      const dir = prefix ? await resolveWorkspacePathForRoot(root, prefix) : root;
      if (!dir || (prefix && !(await fs.lstat(dir)).isDirectory())) {
        truncated = true;
        continue;
      }
      for await (const item of await fs.opendir(dir)) {
        if (signal.aborted || ++visited > 5000 || Date.now() >= deadline) return { paths, truncated: true };
        if (item.name.startsWith('.') || !shouldIncludeDirent(item, prefix, false)) continue;
        const relative = prefix ? prefix + '/' + item.name : item.name;
        if (relative.length > 1024) {
          truncated = true;
          continue;
        }
        if (item.isDirectory()) {
          if (pending.length < 256) pending.push(relative);
          else truncated = true;
        } else if (!isBinary(item.name)) {
          if (paths.length === limit) return { paths, truncated: true };
          paths.push(relative);
        }
      }
    } catch {
      if (!prefix) throw new Error('Workspace unavailable');
      truncated = true;
    }
  }
  return { paths, truncated };
}

app.get('/api/files/paths', async c => {
  c.header('Cache-Control', 'private, no-store');
  let workspace: ScopedWorkspace;
  try {
    workspace = resolveScopedWorkspace(c.req.query('agentId'));
  } catch (err) {
    return handleAgentWorkspaceError(c, err);
  }
  const limit = Math.min(1000, getMaxTreeResponseEntries());
  const root = workspace.workspaceRoot;
  try {
    if (await isWorkspaceLocal(root)) {
      const result = await searchPaths(root, limit, c.req.raw.signal);
      return c.json({ ok: true, scope: 'workspace', ...result });
    }
    const files = await gatewayFilesList(workspace.agentId);
    const paths = files.slice(0, 5000)
      .filter(({ name, missing }) => !missing && name && name.length <= 255 && !name.startsWith('.')
        && !name.includes('/') && !name.includes('\\') && !isExcluded(name) && !isBinary(name))
      .map(file => file.name);
    return c.json({
      ok: true, scope: 'top-level', paths: paths.slice(0, limit),
      truncated: files.length > 5000 || paths.length > limit,
    });
  } catch {
    return c.json({ ok: false, error: 'File names unavailable' }, 503);
  }
});

// ── GET /api/files/search ────────────────────────────────────────────

const MAX_SEARCH_TEXT_LENGTH = 1_000;

/**
 * A path pasted from a chat or a terminal is searched as a path from the workspace root, whichever way it was
 * written: absolute, from ~, as /workspace/... or ./, in quotes or backticks, or with a line number at its end.
 * The slash before it stays, so it still reads as a path.
 */
function toSearchText(pasted: string, workspaceRoots: string[]): string {
  const input = pasted
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/(\.\w+)(?::\d+){1,2}$/, '$1')
    .replace(/^\.\//, '/');
  const home = `${config.home}/`;
  const prefixes = workspaceRoots.flatMap((root) => (
    root.startsWith(home) ? [root, `~/${root.slice(home.length)}`] : [root]
  ));
  const prefix = [...prefixes, '/workspace'].find((candidate) => input.startsWith(`${candidate}/`));
  return prefix ? input.slice(prefix.length) : input;
}

app.get('/api/files/search', async (c) => {
  c.header('Cache-Control', 'private, no-store');
  const query = c.req.query('q')?.trim();
  if (!query) return c.json({ ok: false, error: 'Missing search text' }, 400);
  if (query.length > MAX_SEARCH_TEXT_LENGTH) return c.json({ ok: false, error: 'Search text is too long' }, 400);

  let workspace: ScopedWorkspace;
  try {
    workspace = resolveScopedWorkspace(c.req.query('agentId'));
  } catch (err) {
    return handleAgentWorkspaceError(c, err);
  }

  const root = workspace.workspaceRoot;
  const showHidden = c.req.query('showHidden') === 'true';
  try {
    const text = toSearchText(query, await getWorkspaceLookupRoots(root));
    if (await isWorkspaceLocal(root)) {
      if (c.req.query('fresh') === 'true') forgetWorkspaceNames();
      return c.json({ ok: true, scope: 'workspace', ...await searchWorkspaceFiles(root, text, showHidden) });
    }
    const names = gatewayFilesToTree(await gatewayFilesList(workspace.agentId), showHidden);
    return c.json({ ok: true, scope: 'top-level', ...searchFileNames(names, text), truncated: false });
  } catch {
    return c.json({ ok: false, error: 'File names unavailable' }, 503);
  }
});

// ── GET /api/files/tree ──────────────────────────────────────────────

app.get('/api/files/tree', async (c) => {
  let workspace: ScopedWorkspace;
  try {
    workspace = resolveScopedWorkspace(c.req.query('agentId'));
  } catch (err) {
    return handleAgentWorkspaceError(c, err);
  }

  const root = workspace.workspaceRoot;
  const subPath = c.req.query('path') || '';
  const depth = Math.min(Math.max(Number(c.req.query('depth')) || 1, 1), 5);
  const limit = parseTreeLimit(c.req.query('limit'));
  const cursor = parseTreeCursor(c.req.query('cursor'));
  const showHidden = c.req.query('showHidden') === 'true';

  // Check if workspace is local
  const isLocal = await isWorkspaceLocal(root);

  if (isLocal) {
    // Resolve the target directory
    let targetDir: string;
    if (subPath) {
      const resolved = await resolveWorkspacePathForRoot(root, subPath);
      if (!resolved) {
        return c.json({ ok: false, error: 'Invalid path' }, 400);
      }
      targetDir = resolved;

      // Ensure it's a directory
      try {
        const stat = await fs.stat(targetDir);
        if (!stat.isDirectory()) {
          return c.json({ ok: false, error: 'Not a directory' }, 400);
        }
      } catch {
        return c.json({ ok: false, error: 'Directory not found' }, 404);
      }
    } else {
      targetDir = root;
    }

    const listing = await listDirectory(targetDir, subPath, depth, showHidden, cursor, limit);

    return c.json({
      ok: true,
      root: subPath || '.',
      entries: listing.entries,
      totalEntries: listing.totalEntries,
      returnedEntries: listing.returnedEntries,
      limit: listing.limit,
      cursor: listing.cursor,
      truncated: listing.truncated,
      nextCursor: listing.nextCursor,
      workspaceInfo: {
        isCustomWorkspace: workspace.isCustomWorkspace,
        rootPath: root,
      },
    });
  }

  // Remote workspace — gateway fallback (top-level only)
  if (subPath) {
    // Gateway only supports top-level files
    return c.json({
      ok: true,
      root: subPath,
      entries: [],
      totalEntries: 0,
      returnedEntries: 0,
      limit,
      cursor,
      truncated: false,
      remoteWorkspace: true,
      workspaceInfo: {
        isCustomWorkspace: workspace.isCustomWorkspace,
        rootPath: root,
      },
    });
  }

  try {
    const remoteFiles = await gatewayFilesList(workspace.agentId);
    const entries = gatewayFilesToTree(remoteFiles, showHidden);
    const start = Math.min(cursor, entries.length);
    const pagedEntries = entries.slice(start, start + limit);
    const nextCursor =
      start + pagedEntries.length < entries.length ? String(start + pagedEntries.length) : undefined;
    return c.json({
      ok: true,
      root: '.',
      entries: pagedEntries,
      totalEntries: entries.length,
      returnedEntries: pagedEntries.length,
      limit,
      cursor: start,
      truncated: Boolean(nextCursor),
      ...(nextCursor ? { nextCursor } : {}),
      remoteWorkspace: true,
      workspaceInfo: {
        isCustomWorkspace: workspace.isCustomWorkspace,
        rootPath: root,
      },
    });
  } catch (err) {
    if (!unsupportedRequirement(err)) console.warn('[file-browser] Gateway tree fallback failed:', (err as Error).message);
    return c.json({
      ok: true,
      root: '.',
      entries: [],
      totalEntries: 0,
      returnedEntries: 0,
      limit,
      cursor: 0,
      truncated: false,
      remoteWorkspace: true,
      workspaceInfo: {
        isCustomWorkspace: workspace.isCustomWorkspace,
        rootPath: root,
      },
    });
  }
});

// ── GET /api/files/resolve ───────────────────────────────────────────

app.get('/api/files/resolve', async (c) => {
  const targetPath = c.req.query('path');
  const relativeTo = c.req.query('relativeTo');
  if (!targetPath) {
    return c.json({ ok: false, error: 'Missing path parameter' }, 400);
  }

  let workspace: ScopedWorkspace;
  try {
    workspace = resolveScopedWorkspace(c.req.query('agentId'));
  } catch (err) {
    return handleAgentWorkspaceError(c, err);
  }

  if (!(await isWorkspaceLocal(workspace.workspaceRoot))) {
    return c.json({ ok: false, error: 'Not supported for remote workspaces', code: 'REMOTE_WORKSPACE' }, 501);
  }

  const workspaceLookupRoots = await getWorkspaceLookupRoots(workspace.workspaceRoot);
  const rawTargetPath = targetPath.trim().replace(/\\/g, '/');
  const normalizedTargetPath = normalizeWorkspaceLookupPath(rawTargetPath, workspaceLookupRoots);
  const workspaceRelativePath = (() => {
    if (!relativeTo) return normalizedTargetPath;
    if (normalizedTargetPath === '.') return '.';
    if (normalizedTargetPath !== rawTargetPath) return normalizedTargetPath;
    if (rawTargetPath.startsWith('/')) return rawTargetPath.replace(/^\/+/, '');

    const normalizedRelativeTo = normalizeWorkspaceLookupPath(
      relativeTo.replace(/\\/g, '/'),
      workspaceLookupRoots,
    ).replace(/^\/+/, '');
    const relativeDir = path.posix.dirname(normalizedRelativeTo);
    return path.posix.normalize(path.posix.join(relativeDir === '.' ? '' : relativeDir, normalizedTargetPath));
  })();

  const resolved = await resolveWorkspacePathForRoot(
    workspace.workspaceRoot,
    workspaceRelativePath,
    { allowNonExistent: true },
  );
  if (!resolved) {
    return c.json({ ok: false, error: 'Invalid or excluded path' }, 403);
  }

  let stat;
  try {
    stat = await fs.stat(resolved);
  } catch {
    return c.json({ ok: false, error: 'Path not found' }, 404);
  }

  const relative = path.relative(workspace.workspaceRoot, resolved).split(path.sep).join('/');
  if (!relative || relative === '.') {
    return c.json({ ok: false, error: 'Path not found' }, 404);
  }

  return c.json({
    ok: true,
    path: relative,
    type: stat.isDirectory() ? 'directory' : 'file',
    binary: stat.isFile() ? isBinary(path.basename(resolved)) : false,
  });
});

// ── GET /api/files/read ──────────────────────────────────────────────

// Only a same-origin iframe may render the exact snapshot fetched by Canvas.
// Ordinary file reads remain JSON, including for HTML.
// Browsers send fetch metadata only to trustworthy origins (HTTPS, localhost), so a tailnet IP over
// plain HTTP gets none. Where it is sent it must name a same-origin frame, or the panel's HEAD check.
// Either way the CSP sandbox below gives the page an opaque origin without the app's cookies or API.
function previewFetchAllowed(c: Context) {
  const dest = c.req.header('Sec-Fetch-Dest');
  const site = c.req.header('Sec-Fetch-Site');
  if (site !== undefined && site !== 'same-origin') return false;
  return dest === undefined || dest === 'iframe' || (dest === 'empty' && c.req.method === 'HEAD');
}

function previewResponse(c: Context, content: string, digest: string) {
  if (Buffer.byteLength(content) > MAX_FILE_SIZE) return c.body(null, 413);
  if (createHash('sha256').update(content).digest('hex') !== digest) return c.body(null, 409);
  return new Response(content, { headers: {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=(), payment=(), usb=(), display-capture=(), fullscreen=()',
    'Content-Security-Policy': [
      'sandbox allow-scripts', "default-src 'none'", "script-src 'unsafe-inline'",
      "style-src 'unsafe-inline'", 'img-src data:', 'font-src data:', 'media-src data:',
      "connect-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'self'",
    ].join('; '),
  } });
}

app.get('/api/files/read', async (c) => {
  const preview = c.req.query('preview');
  if (preview !== undefined && (!/^[a-f0-9]{64}$/.test(preview) ||
      !/\.html?$/i.test(c.req.query('path') ?? '') || !previewFetchAllowed(c))) {
    return c.body(null, 403);
  }
  const filePath = c.req.query('path');
  if (!filePath) {
    return c.json({ ok: false, error: 'Missing path parameter' }, 400);
  }

  let workspace: ScopedWorkspace;
  try {
    workspace = resolveScopedWorkspace(c.req.query('agentId'));
  } catch (err) {
    return handleAgentWorkspaceError(c, err);
  }

  const isLocal = await isWorkspaceLocal(workspace.workspaceRoot);

  if (isLocal) {
    const resolved = await resolveWorkspacePathForRoot(workspace.workspaceRoot, filePath);
    if (!resolved) {
      // A valid path with nothing on disk is a missing file (404), so a tab that was open on it can say
      // "File was deleted". Only a path that is not allowed stays 403.
      const missing = await resolveWorkspacePathForRoot(workspace.workspaceRoot, filePath, { allowNonExistent: true });
      return missing
        ? c.json({ ok: false, error: 'File not found' }, 404)
        : c.json({ ok: false, error: 'Invalid or excluded path' }, 403);
    }

    // Check if binary
    if (isBinary(path.basename(resolved))) {
      return c.json({ ok: false, error: 'Binary file', binary: true }, 415);
    }

    // Stat the file
    let stat;
    try {
      stat = await fs.stat(resolved);
    } catch {
      return c.json({ ok: false, error: 'File not found' }, 404);
    }

    if (!stat.isFile()) {
      return c.json({ ok: false, error: 'Not a file' }, 400);
    }

    if (stat.size > MAX_FILE_SIZE) {
      return c.json({ ok: false, error: `File too large (${(stat.size / 1024).toFixed(0)}KB, max 1MB)` }, 413);
    }

    try {
      const content = await fs.readFile(resolved, 'utf-8');
      if (preview) return previewResponse(c, content, preview);
      return c.json({
        ok: true,
        content,
        size: stat.size,
        mtime: Math.floor(stat.mtimeMs),
      });
    } catch {
      return c.json({ ok: false, error: 'Failed to read file' }, 500);
    }
  }

  // Remote workspace fallback — only top-level files
  const basename = path.basename(filePath);
  if (filePath !== basename) {
    // Subdirectory path — not supported via gateway
    return c.json({ ok: false, error: 'File not found', remoteWorkspace: true }, 404);
  }

  if (isBinary(basename)) {
    return c.json({ ok: false, error: 'Binary file', binary: true }, 415);
  }

  let file;
  try {
    file = await gatewayFilesGet(workspace.agentId, basename);
  } catch (err) {
    const missing = unsupportedRequirement(err);
    if (missing) return gatewayUnsupportedRead(c, missing, { remoteWorkspace: true });
    return c.json({ ok: false, error: 'Could not read the gateway file. Try again.' }, 502);
  }
  if (file) {
    if (preview) return previewResponse(c, file.content, preview);
    return c.json({
      ok: true,
      content: file.content,
      size: file.size,
      mtime: file.updatedAtMs,
      remoteWorkspace: true,
    });
  }

  return c.json({ ok: false, error: 'File not found', remoteWorkspace: true }, 404);
});

// ── PUT /api/files/write ─────────────────────────────────────────────

app.put('/api/files/write', async (c) => {
  let body: { path?: string; content?: string; expectedMtime?: number | null; agentId?: string; source?: 'local' | 'gateway' };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Invalid JSON body' }, 400);
  }

  const { path: filePath, content, expectedMtime } = body;
  // The version the caller read, or null when there was no file. Without either nothing is compared.
  const compare = typeof expectedMtime === 'number' || expectedMtime === null;

  if (!filePath || typeof filePath !== 'string') {
    return c.json({ ok: false, error: 'Missing path' }, 400);
  }
  if (typeof content !== 'string') {
    return c.json({ ok: false, error: 'Missing or invalid content' }, 400);
  }
  if (Buffer.byteLength(content, 'utf8') > MAX_FILE_SIZE) {
    return c.json({ ok: false, error: 'Content too large (max 1MB)' }, 413);
  }

  let workspace: ScopedWorkspace;
  try {
    workspace = resolveScopedWorkspace(body.agentId ?? c.req.query('agentId'));
  } catch (err) {
    return handleAgentWorkspaceError(c, err);
  }

  // A tab keeps its original source even on Keep mine. Check locality again before
  // accepting it, including when a previously missing workspace has just appeared.
  if (body.source !== undefined && body.source !== 'local' && body.source !== 'gateway') {
    return c.json({ ok: false, error: 'Invalid workspace source' }, 400);
  }
  invalidateWorkspaceDetectCache(workspace.workspaceRoot);
  const localNow = await isWorkspaceLocal(workspace.workspaceRoot);
  // Older clients did not send a source. If the directory has disappeared
  // since their read, never redirect that local save to an unrelated gateway.
  const unknownSource = !body.source && !localNow && !config.workspaceRemote && typeof expectedMtime === 'number';
  if (unknownSource || (body.source && (body.source === 'local') !== localNow)) {
    return c.json({ ok: false, error: 'Workspace location changed. Copy your edits and reopen the file before saving.' }, 412);
  }
  // A new file has no source or prior mtime. Allow it to bootstrap a local workspace.
  const isLocal = localNow || (!body.source && !config.workspaceRemote);

  if (isLocal) {
    const resolved = await resolveWorkspacePathForRoot(workspace.workspaceRoot, filePath, { allowNonExistent: true });
    if (!resolved) {
      return c.json({ ok: false, error: 'Invalid or excluded path' }, 403);
    }

    if (isBinary(path.basename(resolved))) {
      return c.json({ ok: false, error: 'Cannot write binary files' }, 415);
    }

    // Conflict detection
    if (compare) {
      let currentMtime: number | null = null;
      try {
        currentMtime = Math.floor((await fs.stat(resolved)).mtimeMs);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          return c.json({ ok: false, error: 'Could not check the file before saving.' }, 500);
        }
      }
      // The caller loaded this file and it is gone now (deleted or moved away). Saving would quietly
      // recreate it, so ask first. A save that means to recreate it sends no expectedMtime, or null.
      if (currentMtime === null && expectedMtime !== null) {
        return c.json({ ok: false, error: 'File was deleted since you loaded it' }, 409);
      }
      if (currentMtime !== expectedMtime) {
        return c.json({
          ok: false,
          error: expectedMtime === null ? 'File was created since you looked for it' : 'File was modified since you loaded it',
          currentMtime,
        }, 409);
      }
    }

    // Ensure parent directory exists and write atomically
    try {
      await fs.mkdir(path.dirname(resolved), { recursive: true });
      await writeTextAtomicallyAllowCreate(resolved, content);
      invalidateWorkspaceDetectCache(workspace.workspaceRoot);
      const stat = await fs.stat(resolved);
      return c.json({
        ok: true,
        mtime: Math.floor(stat.mtimeMs),
      });
    } catch {
      return c.json({ ok: false, error: 'Failed to write file' }, 500);
    }
  }

  // Remote workspace fallback — only top-level files
  const basename = path.basename(filePath);
  if (filePath !== basename) {
    return c.json({
      ok: false,
      error: 'Not supported for remote workspaces',
      code: 'REMOTE_WORKSPACE',
    }, 501);
  }

  if (isBinary(basename)) {
    return c.json({ ok: false, error: 'Cannot write binary files' }, 415);
  }

  try {
    let expectedHash: string | undefined;
    if (compare) {
      const current = await gatewayFilesGet(workspace.agentId, basename);
      if ((current ? current.updatedAtMs : null) !== expectedMtime) {
        return c.json({ ok: false, error: 'Gateway file changed since you loaded it', currentMtime: current?.updatedAtMs }, 409);
      }
      expectedHash = current?.hash;
    }
    const written = await gatewayFilesSet(workspace.agentId, basename, content, expectedHash);
    const saved = await gatewayFilesGet(workspace.agentId, basename);
    // Hermes renders memory entries back to canonical Markdown. Accept it only
    // when the acknowledged version and the independent read agree exactly.
    const normalized = (basename === 'MEMORY.md' || basename === 'USER.md')
      && written?.name === basename && written.hash && written.hash === saved?.hash
      && written.content === saved.content;
    if (!saved || (saved.content !== content && !normalized)) {
      return c.json({ ok: false, error: 'Could not verify this save on the gateway. Your edits are still here.' }, 502);
    }
    return c.json({ ok: true, remoteWorkspace: true, mtime: saved.updatedAtMs,
      ...(saved.content !== content ? { content: saved.content } : {}),
    });
  } catch (err) {
    if (err instanceof Error && 'fileConflict' in err && err.fileConflict === true) {
      return c.json({ ok: false, error: 'Gateway file changed since you loaded it' }, 409);
    }
    const missing = unsupportedRequirement(err);
    if (missing) return gatewayUnsupportedAction(c, missing, { remoteWorkspace: true });
    console.error('[file-browser] Gateway write fallback failed:', (err as Error).message);
    return c.json({ ok: false, error: 'Failed to write file' }, 500);
  }
});

// ── Mutation endpoints — 501 for remote workspaces ───────────────────

async function requireLocalWorkspace(c: Context, workspace: ScopedWorkspace): Promise<Response | null> {
  if (!(await isWorkspaceLocal(workspace.workspaceRoot))) {
    return c.json({
      ok: false,
      error: 'Not supported for remote workspaces',
      code: 'REMOTE_WORKSPACE',
    }, 501);
  }
  return null;
}

// ── POST /api/files/rename ────────────────────────────────────────────

app.post('/api/files/rename', async (c) => {
  let body: { path?: string; newName?: string; agentId?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Invalid JSON body' }, 400);
  }

  if (!body.path || typeof body.path !== 'string') {
    return c.json({ ok: false, error: 'Missing path' }, 400);
  }
  if (!body.newName || typeof body.newName !== 'string') {
    return c.json({ ok: false, error: 'Missing newName' }, 400);
  }

  let workspace: ScopedWorkspace;
  try {
    workspace = resolveScopedWorkspace(body.agentId ?? c.req.query('agentId'));
  } catch (err) {
    return handleAgentWorkspaceError(c, err);
  }

  const remoteBlock = await requireLocalWorkspace(c, workspace);
  if (remoteBlock) return remoteBlock;

  const sourceAbs = await resolveWorkspacePathForRoot(workspace.workspaceRoot, body.path);
  if (!sourceAbs) {
    return c.json({ ok: false, error: 'Invalid or excluded path' }, 403);
  }

  try {
    const result = await renameEntry({
      workspaceRoot: workspace.workspaceRoot,
      sourceAbs,
      newName: body.newName,
    });
    return c.json({ ok: true, ...result });
  } catch (err) {
    return handleFileOpError(c, err);
  }
});

// ── POST /api/files/move ──────────────────────────────────────────────

app.post('/api/files/move', async (c) => {
  let body: { sourcePath?: string; targetDirPath?: string; agentId?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Invalid JSON body' }, 400);
  }

  if (!body.sourcePath || typeof body.sourcePath !== 'string') {
    return c.json({ ok: false, error: 'Missing sourcePath' }, 400);
  }
  if (typeof body.targetDirPath !== 'string') {
    return c.json({ ok: false, error: 'Missing targetDirPath' }, 400);
  }

  let workspace: ScopedWorkspace;
  try {
    workspace = resolveScopedWorkspace(body.agentId ?? c.req.query('agentId'));
  } catch (err) {
    return handleAgentWorkspaceError(c, err);
  }

  const remoteBlock = await requireLocalWorkspace(c, workspace);
  if (remoteBlock) return remoteBlock;

  const sourceAbs = await resolveWorkspacePathForRoot(workspace.workspaceRoot, body.sourcePath);
  if (!sourceAbs) {
    return c.json({ ok: false, error: 'Invalid or excluded path' }, 403);
  }

  const targetDirAbs = body.targetDirPath
    ? await resolveWorkspacePathForRoot(workspace.workspaceRoot, body.targetDirPath)
    : workspace.workspaceRoot;
  if (!targetDirAbs) {
    return c.json({ ok: false, error: 'Invalid or excluded path' }, 403);
  }

  try {
    const result = await moveEntry({
      workspaceRoot: workspace.workspaceRoot,
      sourceAbs,
      targetDirAbs,
    });
    return c.json({ ok: true, ...result });
  } catch (err) {
    return handleFileOpError(c, err);
  }
});

// ── POST /api/files/trash ─────────────────────────────────────────────

app.post('/api/files/trash', async (c) => {
  let body: { path?: string; agentId?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Invalid JSON body' }, 400);
  }

  if (!body.path || typeof body.path !== 'string') {
    return c.json({ ok: false, error: 'Missing path' }, 400);
  }

  let workspace: ScopedWorkspace;
  try {
    workspace = resolveScopedWorkspace(body.agentId ?? c.req.query('agentId'));
  } catch (err) {
    return handleAgentWorkspaceError(c, err);
  }

  const remoteBlock = await requireLocalWorkspace(c, workspace);
  if (remoteBlock) return remoteBlock;

  try {
    // Custom directory browser root uses permanent deletion (no trash)
    if (workspace.isCustomWorkspace) {
      const requestedPath = body.path.trim();
      if (requestedPath === '.' || requestedPath === './') {
        return c.json({ ok: false, error: 'Deleting workspace root is not allowed' }, 400);
      }

      const resolved = await resolveWorkspacePathForRoot(workspace.workspaceRoot, requestedPath);
      if (!resolved) {
        return c.json({ ok: false, error: 'Invalid or excluded path' }, 403);
      }

      const workspaceRootAbs = getWorkspaceRoot(workspace.workspaceRoot);
      const rootRealPath = await fs.realpath(workspaceRootAbs).catch(() => workspaceRootAbs);
      const targetRealPath = await fs.realpath(resolved).catch(() => resolved);
      if (
        resolved === workspace.workspaceRoot
        || resolved === workspaceRootAbs
        || resolved === rootRealPath
        || path.relative(rootRealPath, targetRealPath) === ''
      ) {
        return c.json({ ok: false, error: 'Deleting workspace root is not allowed' }, 400);
      }

      await fs.rm(resolved, { recursive: true, force: true });
      return c.json({ ok: true, from: body.path, to: '' });
    }

    const sourceAbs = await resolveWorkspacePathForRoot(workspace.workspaceRoot, body.path);
    if (!sourceAbs) {
      return c.json({ ok: false, error: 'Invalid or excluded path' }, 403);
    }

    const result = await trashEntry({
      workspaceRoot: workspace.workspaceRoot,
      sourceAbs,
    });
    return c.json({ ok: true, ...result });
  } catch (err) {
    return handleFileOpError(c, err);
  }
});

// ── POST /api/files/restore ───────────────────────────────────────────

app.post('/api/files/restore', async (c) => {
  let body: { path?: string; agentId?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Invalid JSON body' }, 400);
  }

  if (!body.path || typeof body.path !== 'string') {
    return c.json({ ok: false, error: 'Missing path' }, 400);
  }

  let workspace: ScopedWorkspace;
  try {
    workspace = resolveScopedWorkspace(body.agentId ?? c.req.query('agentId'));
  } catch (err) {
    return handleAgentWorkspaceError(c, err);
  }

  const remoteBlock = await requireLocalWorkspace(c, workspace);
  if (remoteBlock) return remoteBlock;

  const sourceAbs = await resolveWorkspacePathForRoot(workspace.workspaceRoot, body.path);
  if (!sourceAbs) {
    return c.json({ ok: false, error: 'Invalid or excluded path' }, 403);
  }

  try {
    const result = await restoreEntry({
      workspaceRoot: workspace.workspaceRoot,
      sourceAbs,
    });
    return c.json({ ok: true, ...result });
  } catch (err) {
    return handleFileOpError(c, err);
  }
});

// ── GET /api/files/raw ───────────────────────────────────────────────

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.svg', '.ico']);

const IMAGE_MAX_BYTES = 10_485_760;
const PDF_MAX_BYTES = 52_428_800;

/**
 * The file types the raw route serves, with each one's size cap. Video and
 * audio have none: players fetch them in byte ranges as they play and seek.
 */
const RAW_FILE_TYPES: Record<string, { mime: string; maxBytes?: number }> = {
  '.png': { mime: 'image/png', maxBytes: IMAGE_MAX_BYTES },
  '.jpg': { mime: 'image/jpeg', maxBytes: IMAGE_MAX_BYTES },
  '.jpeg': { mime: 'image/jpeg', maxBytes: IMAGE_MAX_BYTES },
  '.gif': { mime: 'image/gif', maxBytes: IMAGE_MAX_BYTES },
  '.webp': { mime: 'image/webp', maxBytes: IMAGE_MAX_BYTES },
  '.avif': { mime: 'image/avif', maxBytes: IMAGE_MAX_BYTES },
  '.svg': { mime: 'image/svg+xml', maxBytes: IMAGE_MAX_BYTES },
  '.ico': { mime: 'image/x-icon', maxBytes: IMAGE_MAX_BYTES },
  '.pdf': { mime: 'application/pdf', maxBytes: PDF_MAX_BYTES },
  '.mp4': { mime: 'video/mp4' },
  '.m4v': { mime: 'video/mp4' },
  '.mov': { mime: 'video/quicktime' },
  '.webm': { mime: 'video/webm' },
  '.ogv': { mime: 'video/ogg' },
  '.mkv': { mime: 'video/x-matroska' },
  '.mp3': { mime: 'audio/mpeg' },
  '.m4a': { mime: 'audio/mp4' },
  '.aac': { mime: 'audio/aac' },
  '.wav': { mime: 'audio/wav' },
  '.flac': { mime: 'audio/flac' },
  '.ogg': { mime: 'audio/ogg' },
  '.oga': { mime: 'audio/ogg' },
  '.opus': { mime: 'audio/ogg' },
  '.weba': { mime: 'audio/webm' },
};

/**
 * Policy for raw SVG responses. Previews load them through <img>, where the
 * policy changes nothing. An SVG opened directly is a document, and this keeps
 * it in a sandbox with no script, allowing only its inline styles and data:
 * images and fonts.
 */
const SVG_CSP = "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:";

/** Check if a file is a supported image. */
export function isImage(name: string): boolean {
  return IMAGE_EXTENSIONS.has(path.extname(name).toLowerCase());
}

app.get('/api/files/raw', async (c) => {
  const filePath = c.req.query('path');
  if (!filePath) {
    return c.json({ ok: false, error: 'Missing path parameter' }, 400);
  }

  let workspace: ScopedWorkspace;
  try {
    workspace = resolveScopedWorkspace(c.req.query('agentId'));
  } catch (err) {
    return handleAgentWorkspaceError(c, err);
  }

  // Raw/binary endpoints don't support gateway fallback
  if (!(await isWorkspaceLocal(workspace.workspaceRoot))) {
    return c.json({ ok: false, error: 'Binary files not available for remote workspaces', remoteWorkspace: true }, 404);
  }

  const resolved = await resolveWorkspacePathForRoot(workspace.workspaceRoot, filePath);
  if (!resolved) {
    // As for reads: a valid path with nothing on disk is a missing file (404), so an open image, PDF or clip
    // whose file is gone can say so. Only a path that is not allowed stays 403.
    const missing = await resolveWorkspacePathForRoot(workspace.workspaceRoot, filePath, { allowNonExistent: true });
    return missing
      ? c.json({ ok: false, error: 'File not found' }, 404)
      : c.json({ ok: false, error: 'Invalid or excluded path' }, 403);
  }

  const ext = path.extname(resolved).toLowerCase();
  const fileType = RAW_FILE_TYPES[ext];
  if (!fileType) {
    return c.json({ ok: false, error: 'Unsupported file type' }, 415);
  }
  const { mime, maxBytes } = fileType;

  try {
    const stat = await fs.stat(resolved);
    if (!stat.isFile()) {
      return c.json({ ok: false, error: 'Not a file' }, 400);
    }
    if (maxBytes !== undefined && stat.size > maxBytes) {
      return c.json({ ok: false, error: `File too large (max ${maxBytes / 1_048_576}MB)` }, 413);
    }

    // Serve a single byte range when asked: players seek with it, and Safari
    // will not play media without it. PDF viewers load pages with it too.
    let start = 0;
    let end = stat.size - 1;
    let statusCode = 200;
    let rangeHeader: string | undefined;

    const rangeHeaderValue = c.req.header('range');
    if (rangeHeaderValue) {
      // Match both explicit ranges (bytes=100-200) and suffix ranges (bytes=-500)
      const rangeMatch = rangeHeaderValue.match(/^bytes=(\d*)-(\d*)$/);
      if (rangeMatch) {
        const hasSuffix = rangeMatch[1] === '';
        let rangeStart: number;
        let rangeEnd: number;
        let isValid = false;

        if (hasSuffix) {
          // Suffix range: bytes=-500 means last 500 bytes
          const suffixLen = parseInt(rangeMatch[2], 10);
          rangeStart = Math.max(0, stat.size - suffixLen);
          rangeEnd = stat.size - 1;
          // An empty file has no last bytes to give
          isValid = suffixLen > 0 && stat.size > 0;
        } else {
          rangeStart = parseInt(rangeMatch[1], 10);
          // An end past the last byte means "to the end" (RFC 9110, section 14.1.2)
          rangeEnd = rangeMatch[2] ? Math.min(parseInt(rangeMatch[2], 10), stat.size - 1) : stat.size - 1;
          isValid = rangeStart >= 0 && rangeStart <= rangeEnd;
        }

        // Validate and apply range
        if (isValid) {
          start = rangeStart;
          end = rangeEnd;
          statusCode = 206;
          rangeHeader = `bytes ${start}-${end}/${stat.size}`;
        } else {
          // Invalid range
          return new Response('', {
            status: 416,
            headers: {
              'Content-Range': `bytes */${stat.size}`,
            },
          });
        }
      }
    }

    // Stream file with optional range support. An empty file has nothing to
    // stream, and createReadStream rejects its end of -1, so it gets no body.
    let webStream: ReturnType<typeof Readable.toWeb> | null = null;
    if (stat.size > 0) {
      const fileStream = fsSync.createReadStream(resolved, { start, end });
      fileStream.on('error', (err) => {
        // Players drop requests whenever they seek or have buffered enough; that is no failure
        if (err.name === 'AbortError') return;
        console.error('[file-browser] fileStream error:', {
          path: resolved,
          rangeStart: start,
          rangeEnd: end,
          error: err.message,
        });
      });
      // Convert Node.js stream to Web Stream using Node's built-in conversion
      webStream = Readable.toWeb(fileStream);
    }

    const responseHeaders: Record<string, string> = {
      'Content-Type': mime,
      'Content-Length': String(end - start + 1),
      'Cache-Control': 'no-cache',
      'Accept-Ranges': 'bytes',
    };

    if (ext === '.svg') {
      responseHeaders['Content-Security-Policy'] = SVG_CSP;
    }

    if (rangeHeader) {
      responseHeaders['Content-Range'] = rangeHeader;
    }

    return new Response(webStream, {
      status: statusCode,
      headers: responseHeaders,
    });
  } catch {
    return c.json({ ok: false, error: 'Failed to read file' }, 500);
  }
});

export default app;
