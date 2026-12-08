/** Tests for the workspace file watchers: discovery, the tree watch, memory watchers and what they broadcast. */
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { broadcast } from '../routes/events.js';

type WatchCallback = (eventType: string, filename: string | Buffer | null) => void;
type WatchRecord = {
  target: string;
  callback: WatchCallback;
  close: ReturnType<typeof vi.fn>;
  emitter: EventEmitter;
  /** On a workspace tree watch: the names it leaves out. */
  skip?: (name: string) => boolean;
};

const runtime = vi.hoisted(() => ({
  workspaceWatchRecursive: false,
  configPath: '/tmp/home/.openclaw/openclaw.json',
  existing: new Set<string>(),
  /** What readdirSync lists for a folder: a name ending in `/` is a sub-folder. Any other folder lists nothing. */
  listings: new Map<string, string[]>(),
  /** Paths that are files, so readdirSync fails on them. */
  files: new Set<string>(),
  watched: [] as WatchRecord[],
  listConfiguredAgentWorkspaces: vi.fn(() => [] as Array<{ agentId: string; workspaceRoot: string }>),
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const mock = {
    ...actual,
    existsSync: (target: actual.PathLike) => runtime.existing.has(String(target)),
    readdirSync: vi.fn((target: actual.PathLike) => {
      if (runtime.files.has(String(target))) {
        throw Object.assign(new Error(`ENOTDIR: not a directory, scandir '${String(target)}'`), { code: 'ENOTDIR' });
      }
      return (runtime.listings.get(String(target)) ?? []).map((name) => ({
        name: name.replace(/\/$/, ''),
        isFile: () => !name.endsWith('/'),
        isDirectory: () => name.endsWith('/'),
      }));
    }),
    watch: ((target: actual.PathLike, optionsOrListener: unknown, maybeListener?: unknown) => {
      const callback = (typeof optionsOrListener === 'function' ? optionsOrListener : maybeListener) as WatchCallback;
      const close = vi.fn();
      // A real FSWatcher is an EventEmitter: an `error` with no listener throws.
      const emitter = Object.assign(new EventEmitter(), { close });
      runtime.watched.push({ target: String(target), callback, close, emitter });
      return emitter as unknown as actual.FSWatcher;
    }) satisfies typeof actual.watch,
  };
  return { ...mock, default: mock };
});

vi.mock('../routes/events.js', () => ({
  broadcast: vi.fn(),
}));

// The workspace tree watch (tree-watcher, tested on a real file system on its own) as a single record whose
// callback takes a path relative to the workspace, the way its native mode does: skipped segments are left out.
vi.mock('./tree-watcher.js', () => ({
  watchTree: (root: string, options: { skip: (name: string) => boolean; onChange: (rel: string) => void; onError: (err: Error) => void }) => {
    const close = vi.fn();
    const emitter = Object.assign(new EventEmitter(), { close });
    emitter.on('error', (err: Error) => options.onError(err));
    const callback: WatchCallback = (_eventType, filename) => {
      const rel = filename?.toString().replace(/\\/g, '/');
      if (!rel || rel.split('/').some((segment) => segment && options.skip(segment))) return;
      options.onChange(rel);
    };
    runtime.watched.push({ target: root, callback, close, emitter, skip: options.skip });
    return { close, folderCount: 1 };
  },
}));

vi.mock('./config.js', () => ({
  config: {
    home: '/tmp/home',
    get workspaceWatchRecursive() { return runtime.workspaceWatchRecursive; },
    memoryPath: '/tmp/home/workspace/MEMORY.md',
    memoryDir: '/tmp/home/workspace/memory',
  },
}));

vi.mock('./agent-workspace.js', () => ({
  resolveAgentWorkspace: (agentId?: string) => {
    const normalized = !agentId || agentId === 'main' ? 'main' : agentId;
    const workspaceRoot = normalized === 'main'
      ? '/tmp/home/workspace'
      : path.join('/tmp/home', `workspace-${normalized}`);
    return {
      agentId: normalized,
      workspaceRoot,
      memoryPath: path.join(workspaceRoot, 'MEMORY.md'),
      memoryDir: path.join(workspaceRoot, 'memory'),
    };
  },
}));

vi.mock('./file-utils.js', () => ({
  isBinary: (name: string) => /\.(png|pdf|mp4|mp3)$/i.test(name),
  isExcluded: (name: string) => name === 'node_modules',
}));

vi.mock('./openclaw-config.js', () => ({
  listConfiguredAgentWorkspaces: (...args: unknown[]) => runtime.listConfiguredAgentWorkspaces(...args),
  resolveOpenClawConfigPath: () => runtime.configPath,
}));

vi.mock('./workspace-detect.js', () => ({
  isWorkspaceLocal: vi.fn(async () => true),
}));

let loadedModule: typeof import('./file-watcher.js') | null = null;

/** A fresh module; the one loaded before it is stopped first, so nothing it installed outlives its test. */
async function loadWatcherModule() {
  loadedModule?.stopFileWatcher();
  vi.resetModules();
  loadedModule = await import('./file-watcher.js');
  return loadedModule;
}

afterEach(async () => {
  const mod = await loadWatcherModule();
  mod.stopFileWatcher();
  runtime.watched = [];
  runtime.existing.clear();
  runtime.listings.clear();
  runtime.files.clear();
  runtime.workspaceWatchRecursive = false;
  runtime.listConfiguredAgentWorkspaces.mockReset();
  runtime.listConfiguredAgentWorkspaces.mockReturnValue([]);
  vi.clearAllMocks();
});

describe('startFileWatcher', () => {
  it('watches the custom config directory when OPENCLAW_CONFIG_PATH points outside ~/.openclaw', async () => {
    runtime.configPath = '/tmp/custom-configs/nerve-openclaw.json';
    runtime.existing = new Set(['/tmp/home/.openclaw', '/tmp/custom-configs']);

    const mod = await loadWatcherModule();
    await mod.startFileWatcher();

    expect(runtime.watched.map((entry) => entry.target).sort()).toEqual([
      '/tmp/custom-configs',
      '/tmp/home/.openclaw',
    ]);

    const initialCalls = runtime.listConfiguredAgentWorkspaces.mock.calls.length;
    runtime.watched.find((entry) => entry.target === '/tmp/custom-configs')
      ?.callback('rename', 'nerve-openclaw.json');

    expect(runtime.listConfiguredAgentWorkspaces.mock.calls.length).toBeGreaterThan(initialCalls);
  });

  it('refreshes when a custom config basename changes inside ~/.openclaw', async () => {
    runtime.configPath = '/tmp/home/.openclaw/custom-openclaw.json';
    runtime.existing = new Set(['/tmp/home/.openclaw']);

    const mod = await loadWatcherModule();
    await mod.startFileWatcher();

    expect(runtime.watched.map((entry) => entry.target)).toEqual(['/tmp/home/.openclaw']);

    const initialCalls = runtime.listConfiguredAgentWorkspaces.mock.calls.length;
    runtime.watched[0]?.callback('rename', 'custom-openclaw.json');

    expect(runtime.listConfiguredAgentWorkspaces.mock.calls.length).toBeGreaterThan(initialCalls);
  });

  it('still refreshes when legacy workspace-* directories change', async () => {
    runtime.configPath = '/tmp/custom-configs/nerve-openclaw.json';
    runtime.existing = new Set(['/tmp/home/.openclaw', '/tmp/custom-configs']);

    const mod = await loadWatcherModule();
    await mod.startFileWatcher();

    const initialCalls = runtime.listConfiguredAgentWorkspaces.mock.calls.length;
    runtime.watched.find((entry) => entry.target === '/tmp/home/.openclaw')
      ?.callback('rename', 'workspace-research');

    expect(runtime.listConfiguredAgentWorkspaces.mock.calls.length).toBeGreaterThan(initialCalls);
  });
});

describe('workspace tree watcher', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function startTreeWatcher(alsoExisting: string[] = []) {
    runtime.workspaceWatchRecursive = true;
    runtime.configPath = '/tmp/home/.openclaw/openclaw.json';
    runtime.existing = new Set(['/tmp/home/workspace', ...alsoExisting]);

    const mod = await loadWatcherModule();
    await mod.startFileWatcher();

    const tree = runtime.watched.find((entry) => entry.target === '/tmp/home/workspace');
    if (!tree) throw new Error('workspace tree was not watched');
    return tree;
  }

  it('announces new and regenerated images, PDFs, video and audio so the tree and open viewers update', async () => {
    const tree = await startTreeWatcher();

    for (const file of ['charts/q4.png', 'reports/summary.PDF', 'renders/demo.mp4', 'notes/standup.mp3']) {
      tree.callback('rename', file);
    }
    vi.advanceTimersByTime(500);
    // The first folder's change goes at once; the others, whose windows end with it, follow in the next chunk.
    expect(vi.mocked(broadcast).mock.calls).toEqual([['file.changed', { path: 'charts/q4.png', agentId: 'main' }]]);
    vi.advanceTimersByTime(50);

    expect(vi.mocked(broadcast).mock.calls).toEqual([
      ['file.changed', { path: 'charts/q4.png', agentId: 'main' }],
      ['file.changed', { path: 'reports/summary.PDF', agentId: 'main' }],
      ['file.changed', { path: 'renders/demo.mp4', agentId: 'main' }],
      ['file.changed', { path: 'notes/standup.mp3', agentId: 'main' }],
    ]);
  });

  it('still skips excluded folders, dot paths and the memory files their own watchers cover', async () => {
    const tree = await startTreeWatcher(['/tmp/home/workspace/MEMORY.md', '/tmp/home/workspace/memory']);

    tree.callback('change', 'node_modules/pkg/logo.png');
    tree.callback('change', '.cache/preview.png');
    tree.callback('change', 'MEMORY.md');
    tree.callback('change', 'memory/2026-12-02.md');
    vi.advanceTimersByTime(500);

    expect(broadcast).not.toHaveBeenCalled();
  });

  it('watches a MEMORY.md the agent writes after Nerve started, and sends that first change', async () => {
    const tree = await startTreeWatcher();
    expect(runtime.watched.some((entry) => entry.target === '/tmp/home/workspace/MEMORY.md')).toBe(false);

    runtime.existing.add('/tmp/home/workspace/MEMORY.md');
    tree.callback('rename', 'MEMORY.md');
    vi.advanceTimersByTime(500);

    expect(vi.mocked(broadcast).mock.calls).toEqual([
      ['memory.changed', { source: 'file', file: 'MEMORY.md', agentId: 'main' }],
      ['file.changed', { path: 'MEMORY.md', agentId: 'main' }],
    ]);
    const memoryFile = runtime.watched.find((entry) => entry.target === '/tmp/home/workspace/MEMORY.md');
    if (!memoryFile) throw new Error('MEMORY.md was not watched');

    // The next write is reported by both watchers and sent once.
    vi.mocked(broadcast).mockClear();
    memoryFile.callback('change', 'MEMORY.md');
    tree.callback('change', 'MEMORY.md');
    vi.advanceTimersByTime(500);
    expect(broadcast).toHaveBeenCalledTimes(2);
  });

  it('watches a memory/ folder the agent creates after Nerve started, and sends its first note', async () => {
    const tree = await startTreeWatcher();

    runtime.existing.add('/tmp/home/workspace/memory');
    runtime.listings.set('/tmp/home/workspace/memory', ['2026-12-06.md']);
    tree.callback('rename', 'memory');
    tree.callback('rename', 'memory/2026-12-06.md');
    vi.advanceTimersByTime(500);

    expect(vi.mocked(broadcast).mock.calls).toEqual([
      ['file.changed', { path: 'memory', agentId: 'main' }],
      ['memory.changed', { source: 'file', file: '2026-12-06.md', agentId: 'main' }],
      ['file.changed', { path: 'memory/2026-12-06.md', agentId: 'main' }],
    ]);
    const memoryDir = runtime.watched.find((entry) => entry.target === '/tmp/home/workspace/memory');
    if (!memoryDir) throw new Error('memory/ was not watched');

    vi.mocked(broadcast).mockClear();
    memoryDir.callback('change', '2026-12-06.md');
    tree.callback('change', 'memory/2026-12-06.md');
    vi.advanceTimersByTime(500);
    expect(broadcast).toHaveBeenCalledTimes(2);
  });

  it('sends the first note of a new memory/ folder when the tree reports only the folder, as on Linux', async () => {
    const tree = await startTreeWatcher();

    // `mkdir memory && write memory/2026-12-07.md`: the note is written before the folder is watched itself.
    runtime.existing.add('/tmp/home/workspace/memory');
    runtime.listings.set('/tmp/home/workspace/memory', ['2026-12-07.md', 'scratch.txt', 'archive/']);
    tree.callback('rename', 'memory');
    vi.advanceTimersByTime(500);

    expect(vi.mocked(broadcast).mock.calls).toEqual([
      ['file.changed', { path: 'memory', agentId: 'main' }],
      ['memory.changed', { source: 'file', file: '2026-12-07.md', agentId: 'main' }],
      ['file.changed', { path: 'memory/2026-12-07.md', agentId: 'main' }],
    ]);
    const memoryDir = runtime.watched.find((entry) => entry.target === '/tmp/home/workspace/memory');
    if (!memoryDir) throw new Error('memory/ was not watched');

    // The next write is reported by both watchers and sent once.
    vi.mocked(broadcast).mockClear();
    memoryDir.callback('change', '2026-12-07.md');
    tree.callback('change', 'memory/2026-12-07.md');
    vi.advanceTimersByTime(500);
    expect(broadcast).toHaveBeenCalledTimes(2);
  });

  it('does not watch a file named memory as the memory/ folder, and watches the folder that replaces it', async () => {
    const tree = await startTreeWatcher();

    runtime.existing.add('/tmp/home/workspace/memory');
    runtime.files.add('/tmp/home/workspace/memory');
    tree.callback('rename', 'memory');
    vi.advanceTimersByTime(500);

    expect(vi.mocked(broadcast).mock.calls).toEqual([['file.changed', { path: 'memory', agentId: 'main' }]]);
    const memoryWatches = () => runtime.watched.filter((entry) => entry.target === '/tmp/home/workspace/memory');
    expect(memoryWatches().every((entry) => entry.close.mock.calls.length > 0)).toBe(true);

    vi.mocked(broadcast).mockClear();
    runtime.files.delete('/tmp/home/workspace/memory');
    runtime.listings.set('/tmp/home/workspace/memory', ['2026-12-07.md']);
    tree.callback('rename', 'memory');
    vi.advanceTimersByTime(500);

    expect(broadcast).toHaveBeenCalledWith('memory.changed', { source: 'file', file: '2026-12-07.md', agentId: 'main' });
    expect(memoryWatches().filter((entry) => entry.close.mock.calls.length === 0)).toHaveLength(1);
  });

  it('does not resend the notes of a memory/ folder watched since startup', async () => {
    runtime.listings.set('/tmp/home/workspace/memory', ['2026-12-05.md', '2026-12-06.md']);
    const tree = await startTreeWatcher(['/tmp/home/workspace/memory']);
    vi.advanceTimersByTime(500);
    expect(broadcast).not.toHaveBeenCalled();

    tree.callback('change', 'memory');
    vi.advanceTimersByTime(500);
    expect(vi.mocked(broadcast).mock.calls).toEqual([['file.changed', { path: 'memory', agentId: 'main' }]]);
  });

  it('sends one event per path inside the debounce window', async () => {
    const tree = await startTreeWatcher();

    tree.callback('change', 'renders/demo.mp4');
    tree.callback('change', 'renders/demo.mp4');
    tree.callback('change', 'renders/other.mp4');
    vi.advanceTimersByTime(500);

    expect(vi.mocked(broadcast).mock.calls.map(([, data]) => (data as { path: string }).path))
      .toEqual(['renders/demo.mp4', 'renders/other.mp4']);
  });

  it('announces a path after the last write of a quick burst, not only after the first', async () => {
    const tree = await startTreeWatcher();

    tree.callback('change', 'notes/plan.md');
    vi.advanceTimersByTime(100);
    tree.callback('change', 'notes/plan.md');
    vi.advanceTimersByTime(100);
    tree.callback('change', 'notes/plan.md');
    expect(broadcast).not.toHaveBeenCalled();

    vi.advanceTimersByTime(300);
    expect(vi.mocked(broadcast).mock.calls).toEqual([
      ['file.changed', { path: 'notes/plan.md', agentId: 'main' }],
    ]);

    vi.advanceTimersByTime(5000);
    expect(broadcast).toHaveBeenCalledTimes(1);
  });

  it('keeps announcing a file that is written to all the time', async () => {
    const tree = await startTreeWatcher();

    for (let i = 0; i < 20; i++) {
      tree.callback('change', 'logs/progress.txt');
      vi.advanceTimersByTime(100);
    }

    expect(vi.mocked(broadcast).mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('announces a later change to the same path as a new event', async () => {
    const tree = await startTreeWatcher();

    tree.callback('change', 'notes/plan.md');
    vi.advanceTimersByTime(500);
    tree.callback('change', 'notes/plan.md');
    vi.advanceTimersByTime(500);

    expect(broadcast).toHaveBeenCalledTimes(2);
  });

  it('sends every path of a bulk change in one folder once, so an open file among them still reloads', async () => {
    const tree = await startTreeWatcher();

    for (let i = 0; i < 300; i++) {
      tree.callback('rename', `reports/batch/page_${i}.md`);
      tree.callback('change', `reports/batch/page_${i}.md`);
    }
    tree.callback('rename', 'reports/batch');
    tree.callback('rename', 'reports/today.md');
    vi.advanceTimersByTime(500);
    // A page's event stream queues 64 messages and is closed past that, so the paths go out a few at a time.
    expect(vi.mocked(broadcast).mock.calls.length).toBeGreaterThan(0);
    expect(vi.mocked(broadcast).mock.calls.length).toBeLessThanOrEqual(16);
    vi.advanceTimersByTime(100);
    expect(vi.mocked(broadcast).mock.calls.length).toBeLessThanOrEqual(48);
    vi.advanceTimersByTime(2000);

    const paths = vi.mocked(broadcast).mock.calls.map(([, data]) => (data as { path: string }).path);
    expect(paths).toHaveLength(302);
    const inBatch = paths.filter((p) => p.startsWith('reports/batch/'));
    expect(inBatch).toHaveLength(300);
    expect(new Set(inBatch).size).toBe(300);
    expect(paths).toContain('reports/batch/page_299.md');
    expect(paths).toContain('reports/batch');
    expect(paths).toContain('reports/today.md');
  });

  it('a bulk change does not overflow a page\'s bounded event stream', async () => {
    const { BoundedSSEWriter } = await import('./sse-backpressure.js');
    const onDisconnect = vi.fn();
    const written: string[] = [];
    // A page that takes each message a millisecond after it is written.
    const writer = new BoundedSSEWriter(
      { writeSSE: (message) => new Promise<void>((resolve) => setTimeout(() => { written.push(message.data); resolve(); }, 1)) },
      { label: 'test', onDisconnect, logger: { warn: vi.fn(), debug: vi.fn() } },
    );
    vi.mocked(broadcast).mockImplementation((event, data) => {
      writer.enqueue({ event, data: JSON.stringify(data) });
    });
    const tree = await startTreeWatcher();

    for (let i = 0; i < 300; i++) tree.callback('rename', `reports/batch/page_${i}.md`);
    await vi.advanceTimersByTimeAsync(3000);

    expect(onDisconnect).not.toHaveBeenCalled();
    expect(written).toHaveLength(300);
  });

  it('does not log each changed workspace path', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const tree = await startTreeWatcher();
      log.mockClear();

      tree.callback('rename', 'notes/plan.md');
      tree.callback('rename', 'notes/other.md');
      vi.advanceTimersByTime(500);

      expect(broadcast).toHaveBeenCalledTimes(2);
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it('sends nothing after the watcher is stopped', async () => {
    const mod = await loadWatcherModule();
    runtime.workspaceWatchRecursive = true;
    runtime.existing = new Set(['/tmp/home/workspace']);
    await mod.startFileWatcher();
    const tree = runtime.watched.find((entry) => entry.target === '/tmp/home/workspace');

    tree?.callback('change', 'notes/plan.md');
    mod.stopFileWatcher();
    vi.advanceTimersByTime(1000);

    expect(broadcast).not.toHaveBeenCalled();
  });
});

describe('watch errors', () => {
  function accessError(): NodeJS.ErrnoException {
    return Object.assign(new Error("EACCES: permission denied, scandir '/tmp/home/workspace/pgdata'"), {
      code: 'EACCES',
      syscall: 'scandir',
    });
  }

  it('keeps the workspace watcher running and logs once when a folder in it cannot be read', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      runtime.workspaceWatchRecursive = true;
      runtime.existing = new Set(['/tmp/home/workspace']);
      const mod = await loadWatcherModule();
      await mod.startFileWatcher();
      const tree = runtime.watched.find((entry) => entry.target === '/tmp/home/workspace');
      if (!tree) throw new Error('workspace tree was not watched');

      expect(() => {
        tree.emitter.emit('error', accessError());
        tree.emitter.emit('error', accessError());
      }).not.toThrow();
      expect(warn.mock.calls.filter(([message]) => String(message).includes('main'))).toHaveLength(1);
      expect(tree.close).not.toHaveBeenCalled();

      tree.callback('rename', 'notes/plan.md');
      vi.advanceTimersByTime(500);
      expect(broadcast).toHaveBeenCalledWith('file.changed', { path: 'notes/plan.md', agentId: 'main' });
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('drops a MEMORY.md or memory/ watcher that failed, so the next refresh watches them again', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      runtime.existing = new Set([
        '/tmp/home/.openclaw',
        '/tmp/home/workspace',
        '/tmp/home/workspace/MEMORY.md',
        '/tmp/home/workspace/memory',
      ]);
      const mod = await loadWatcherModule();
      await mod.startFileWatcher();
      const memoryFile = runtime.watched.find((entry) => entry.target === '/tmp/home/workspace/MEMORY.md');
      const memoryDir = runtime.watched.find((entry) => entry.target === '/tmp/home/workspace/memory');
      if (!memoryFile || !memoryDir) throw new Error('memory files were not watched');

      expect(() => {
        memoryFile.emitter.emit('error', accessError());
        memoryDir.emitter.emit('error', accessError());
      }).not.toThrow();

      runtime.watched.find((entry) => entry.target === '/tmp/home/.openclaw')
        ?.callback('rename', 'openclaw.json');

      const targets = runtime.watched.map((entry) => entry.target);
      expect(targets.filter((target) => target === '/tmp/home/workspace/MEMORY.md')).toHaveLength(2);
      expect(targets.filter((target) => target === '/tmp/home/workspace/memory')).toHaveLength(2);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('the workspace tree watch', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function startTreeWatch() {
    runtime.workspaceWatchRecursive = true;
    runtime.existing = new Set(['/tmp/home/workspace']);
    const mod = await loadWatcherModule();
    await mod.startFileWatcher();
    const tree = runtime.watched.find((entry) => entry.target === '/tmp/home/workspace');
    if (!tree) throw new Error('workspace tree was not watched');
    return { mod, tree };
  }

  it('leaves out what the file browser hides and dot paths, so their folders are never watched', async () => {
    const { tree } = await startTreeWatch();

    expect(tree.skip?.('node_modules')).toBe(true);
    expect(tree.skip?.('.git')).toBe(true);
    expect(tree.skip?.('.cache')).toBe(true);
    expect(tree.skip?.('tmp')).toBe(false);
    expect(tree.skip?.('notes')).toBe(false);
  });

  it('installs no process-wide error listener', async () => {
    const before = process.listeners('uncaughtException').length;
    await startTreeWatch();
    expect(process.listeners('uncaughtException')).toHaveLength(before);
  });

  it('stops a workspace watch that held the server up while it had changes, and watches again after the cooldown', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { tree } = await startTreeWatch();
      tree.callback('rename', 'tmp/clone/a.txt');
      // The loop was held: the next check runs 3 s late
      vi.setSystemTime(Date.now() + 3000);
      vi.advanceTimersByTime(500);

      expect(tree.close).toHaveBeenCalled();
      expect(warn.mock.calls.map(([message]) => String(message))).toEqual([
        '[file-watcher] main: watching the workspace held the server up for 3000 ms; stopped for 10 minutes, use manual refresh there meanwhile',
      ]);
      const trees = () => runtime.watched.filter((entry) => entry.target === '/tmp/home/workspace');
      // A refresh during the cooldown does not watch it again
      runtime.watched.find((entry) => entry.target === '/tmp/home/.openclaw')?.callback('rename', 'openclaw.json');
      expect(trees()).toHaveLength(1);

      vi.advanceTimersByTime(10 * 60_000);
      expect(trees()).toHaveLength(2);
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps a workspace watch that had no changes while the server was held up', async () => {
    const { tree } = await startTreeWatch();
    vi.setSystemTime(Date.now() + 3000);
    vi.advanceTimersByTime(500);
    expect(tree.close).not.toHaveBeenCalled();

    // Changes with the loop running on time are ordinary
    tree.callback('rename', 'notes/plan.md');
    vi.advanceTimersByTime(500);
    expect(tree.close).not.toHaveBeenCalled();
    expect(broadcast).toHaveBeenCalledWith('file.changed', { path: 'notes/plan.md', agentId: 'main' });
  });

  it('watches nothing of the tree when NERVE_WATCH_WORKSPACE_RECURSIVE is off', async () => {
    runtime.workspaceWatchRecursive = false;
    runtime.existing = new Set(['/tmp/home/workspace']);
    const mod = await loadWatcherModule();
    await mod.startFileWatcher();
    expect(runtime.watched.some((entry) => entry.target === '/tmp/home/workspace')).toBe(false);
  });
});

describe('memory watchers', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('announces a daily memory file after the last write of a burst', async () => {
    runtime.existing = new Set(['/tmp/home/workspace', '/tmp/home/workspace/memory']);

    const mod = await loadWatcherModule();
    await mod.startFileWatcher();

    const memoryDir = runtime.watched.find((entry) => entry.target === '/tmp/home/workspace/memory');
    if (!memoryDir) throw new Error('memory directory was not watched');

    memoryDir.callback('change', '2026-12-02.md');
    vi.advanceTimersByTime(200);
    memoryDir.callback('change', '2026-12-02.md');
    expect(broadcast).not.toHaveBeenCalled();

    vi.advanceTimersByTime(300);
    expect(vi.mocked(broadcast).mock.calls).toEqual([
      ['memory.changed', { source: 'file', file: '2026-12-02.md', agentId: 'main' }],
      ['file.changed', { path: 'memory/2026-12-02.md', agentId: 'main' }],
    ]);
  });

  it('re-attaches MEMORY.md watcher and announces changes after an atomic rename on Linux', async () => {
    runtime.existing = new Set(['/tmp/home/workspace', '/tmp/home/workspace/MEMORY.md']);

    const mod = await loadWatcherModule();
    await mod.startFileWatcher();

    const firstWatch = runtime.watched.find((entry) => entry.target === '/tmp/home/workspace/MEMORY.md');
    if (!firstWatch) throw new Error('MEMORY.md was not watched');

    // Simulate atomic rename replacing the file inode
    firstWatch.callback('rename', 'MEMORY.md');
    expect(firstWatch.close).toHaveBeenCalledTimes(1);

    // A fresh watcher must be attached to MEMORY.md
    const memoryWatches = runtime.watched.filter((entry) => entry.target === '/tmp/home/workspace/MEMORY.md');
    expect(memoryWatches).toHaveLength(2);

    vi.advanceTimersByTime(500);
    expect(broadcast).toHaveBeenCalledWith('memory.changed', { source: 'file', file: 'MEMORY.md', agentId: 'main' });

    // Subsequent writes on the re-attached watcher continue announcing changes
    vi.mocked(broadcast).mockClear();
    memoryWatches[1].callback('change', 'MEMORY.md');
    vi.advanceTimersByTime(500);
    expect(broadcast).toHaveBeenCalledWith('memory.changed', { source: 'file', file: 'MEMORY.md', agentId: 'main' });
  });
});
