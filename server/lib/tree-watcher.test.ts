/**
 * The workspace tree watcher in `folders` mode (the one Linux uses), on a real file system: it reports changes
 * in folders made after it started, leaves out skipped folders entirely, drops deleted subtrees, and keeps the
 * event loop free while a big tree is created and deleted (the 2026-12-05 freeze).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultTreeWatchMode, watchTree, type TreeWatch, type TreeWatchOptions } from './tree-watcher.js';

let root: string;
let tree: TreeWatch | null = null;
let changes: string[];
let errors: Error[];

const skip = (name: string) => name === 'node_modules' || name.startsWith('.');

function start(options: Partial<TreeWatchOptions> = {}): TreeWatch {
  tree = watchTree(root, {
    mode: 'folders',
    skip,
    onChange: (rel) => changes.push(rel),
    onError: (err) => errors.push(err),
    ...options,
  });
  return tree;
}

/** Wait until `check` holds, or fail after `ms`. */
async function until(check: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Run a shell command in another process, so the test's own event loop stays free while it runs. */
function sh(command: string): Promise<void> {
  return new Promise((resolve, reject) => {
    spawn('sh', ['-c', command], { cwd: root, stdio: 'ignore' })
      .on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${command} exited ${code}`))));
  });
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tree-watch-')));
  changes = [];
  errors = [];
});

afterEach(() => {
  tree?.close();
  tree = null;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('watchTree in folders mode', () => {
  it('reports files created, written and deleted, at the root and in folders', async () => {
    fs.mkdirSync(path.join(root, 'notes'));
    start();
    await until(() => tree!.folderCount === 2);

    fs.writeFileSync(path.join(root, 'todo.md'), 'a');
    fs.writeFileSync(path.join(root, 'notes', 'plan.md'), 'a');
    await until(() => changes.includes('todo.md') && changes.includes('notes/plan.md'));

    changes = [];
    fs.rmSync(path.join(root, 'notes', 'plan.md'));
    await until(() => changes.includes('notes/plan.md'));
    expect(errors).toEqual([]);
  });

  it('watches folders made after it started, however deep', async () => {
    start();
    fs.mkdirSync(path.join(root, 'reports', '2026', 'q4'), { recursive: true });
    await until(() => tree!.folderCount === 4);

    fs.writeFileSync(path.join(root, 'reports', '2026', 'q4', 'summary.md'), 'a');
    await until(() => changes.includes('reports/2026/q4/summary.md'));
  });

  it('never watches or reports inside skipped folders', async () => {
    fs.mkdirSync(path.join(root, 'node_modules', 'pkg'), { recursive: true });
    fs.mkdirSync(path.join(root, '.git', 'objects'), { recursive: true });
    fs.mkdirSync(path.join(root, 'src'));
    start();
    await until(() => tree!.folderCount === 2);

    fs.writeFileSync(path.join(root, 'node_modules', 'pkg', 'index.js'), 'a');
    fs.writeFileSync(path.join(root, '.git', 'objects', 'ab'), 'a');
    fs.writeFileSync(path.join(root, '.env'), 'a');
    fs.writeFileSync(path.join(root, 'src', 'main.ts'), 'a');
    await until(() => changes.includes('src/main.ts'));
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(changes.filter((rel) => rel.includes('node_modules') || rel.startsWith('.'))).toEqual([]);
    expect(tree!.folderCount).toBe(2);
  });

  it('stops watching a deleted folder and everything under it', async () => {
    fs.mkdirSync(path.join(root, 'tmp', 'clone', 'a', 'b'), { recursive: true });
    start();
    await until(() => tree!.folderCount === 5);

    fs.rmSync(path.join(root, 'tmp', 'clone'), { recursive: true });
    await until(() => tree!.folderCount === 2);
    expect(changes).toContain('tmp/clone');
    expect(errors).toEqual([]);
  });

  it('watches at most maxFolders folders and says so once', async () => {
    for (const name of ['a', 'b', 'c', 'd']) fs.mkdirSync(path.join(root, name));
    start({ maxFolders: 3 });
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(tree!.folderCount).toBe(3);
    expect(errors.map((err) => err.message)).toEqual(['more than 3 folders, changes in the rest need a manual refresh']);
  });

  it('throws when the root itself cannot be watched', () => {
    expect(() => watchTree(path.join(root, 'missing'), { mode: 'folders', skip, onChange: () => {}, onError: () => {} })).toThrow();
  });

  it('reports nothing after it is closed', async () => {
    start();
    await until(() => tree!.folderCount === 1);
    tree!.close();
    expect(tree!.folderCount).toBe(0);

    fs.writeFileSync(path.join(root, 'late.md'), 'a');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(changes).toEqual([]);
  });

  // The 2026-12-05 incident: Node's recursive watcher on Linux held the event loop for minutes while a big
  // clone under a workspace was deleted. Measured on Node 24.22.3: deleting this 20,000-file tree held it
  // for 24 to 31 s through `fs.watch(root, { recursive: true })`, and for 15 ms through this watcher.
  // Linux only: that is where this mode runs (and CI), and macOS loses changes while many watches are added.
  it.runIf(process.platform === 'linux')('keeps the event loop free while a 20,000-file tree is created and deleted, and still reports a normal edit', async () => {
    fs.mkdirSync(path.join(root, 'notes'));
    start();
    await until(() => tree!.folderCount === 2);

    let worstDrift = 0;
    let last = Date.now();
    const probe = setInterval(() => {
      const now = Date.now();
      worstDrift = Math.max(worstDrift, now - last - 20);
      last = now;
    }, 20);
    try {
      await sh('for d in $(seq 0 199); do p=tmp/clone/pkg$((d % 20))/dir$d; mkdir -p $p; (cd $p && seq 1 100 | sed "s/^/f/" | xargs touch); done');
      await new Promise((resolve) => setTimeout(resolve, 1000));
      expect(tree!.folderCount).toBe(2 + 1 + 1 + 20 + 200);
      await sh('rm -rf tmp/clone');
      await until(() => tree!.folderCount === 3, 20_000);
      await new Promise((resolve) => setTimeout(resolve, 300));
    } finally {
      clearInterval(probe);
    }
    expect(worstDrift).toBeLessThan(500);

    changes = [];
    fs.writeFileSync(path.join(root, 'notes', 'plan.md'), 'still here');
    await until(() => changes.includes('notes/plan.md'));
    expect(errors).toEqual([]);
  }, 60_000);
});

describe('watchTree in native mode', () => {
  it.runIf(defaultTreeWatchMode() === 'native')('reports nested changes and leaves skipped segments out', async () => {
    fs.mkdirSync(path.join(root, 'notes'));
    fs.mkdirSync(path.join(root, 'node_modules'));
    start({ mode: 'native' });
    await new Promise((resolve) => setTimeout(resolve, 100));

    fs.writeFileSync(path.join(root, 'node_modules', 'x.js'), 'a');
    fs.writeFileSync(path.join(root, 'notes', 'plan.md'), 'a');
    await until(() => changes.includes('notes/plan.md'));
    expect(changes.some((rel) => rel.startsWith('node_modules'))).toBe(false);
  });

  it('is what macOS and Windows use, and folders everywhere else', () => {
    expect(defaultTreeWatchMode()).toBe(process.platform === 'darwin' || process.platform === 'win32' ? 'native' : 'folders');
  });
});
