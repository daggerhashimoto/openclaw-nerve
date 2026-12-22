/** Tests for the file browser routes (tree, read, write, raw). */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

describe('file-browser routes', () => {
  let homeDir: string;
  let tmpDir: string;
  let researchWorkspace: string;
  let remoteHomeDir: string;
  let remoteWorkspace: string;

  beforeEach(async () => {
    vi.resetModules();
    homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fbrowser-test-'));
    tmpDir = path.join(homeDir, '.openclaw', 'workspace');
    researchWorkspace = path.join(homeDir, '.openclaw', 'workspace-research');
    remoteHomeDir = path.join(homeDir, 'remote-nonexistent');
    remoteWorkspace = path.join(remoteHomeDir, '.openclaw', 'workspace');
    await fs.mkdir(tmpDir, { recursive: true });
    // Create a MEMORY.md in the tmpDir so getWorkspaceRoot returns tmpDir
    await fs.writeFile(path.join(tmpDir, 'MEMORY.md'), '# Memories\n');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(homeDir, { recursive: true, force: true });
  });

  async function buildApp(opts?: {
    fileBrowserRoot?: string;
    remote?: boolean;
    forcedRemote?: boolean;
    gatewayFilesListResult?: Array<{ name: string; missing?: boolean; size?: number; updatedAtMs?: number }>;
    fileBrowserMaxTreeEntries?: number;
  }) {
    vi.resetModules();
    vi.doUnmock('../lib/gateway-rpc.js');

    const useRemote = opts?.remote ?? false;
    const configuredHomeDir = useRemote ? remoteHomeDir : homeDir;
    const configuredWorkspace = useRemote ? remoteWorkspace : tmpDir;

    vi.doMock('../lib/config.js', () => ({
      config: {
        auth: false,
        port: 3000,
        host: '127.0.0.1',
        sslPort: 3443,
        home: configuredHomeDir,
        memoryPath: path.join(configuredWorkspace, 'MEMORY.md'),
        memoryDir: path.join(configuredWorkspace, 'memory'),
        fileBrowserRoot: opts?.fileBrowserRoot ?? '',
        fileBrowserMaxTreeEntries: opts?.fileBrowserMaxTreeEntries ?? 5_000,
        workspaceRemote: opts?.forcedRemote ?? false,
      },
      SESSION_COOKIE_NAME: 'nerve_session_3000',
    }));

    if (useRemote) {
      vi.doMock('../lib/gateway-rpc.js', () => ({
        gatewayFilesList: vi.fn().mockResolvedValue(opts?.gatewayFilesListResult ?? []),
        gatewayFilesGet: vi.fn(),
        gatewayFilesSet: vi.fn(),
      }));

      const detectMod = await import('../lib/workspace-detect.js');
      detectMod.clearWorkspaceDetectCache();
    }

    const mod = await import('./file-browser.js');
    const app = new Hono();
    app.route('/', mod.default);
    return app;
  }

  describe('GET /api/files/paths', () => {
    it('restricts nested names to the agent and never reads file contents', async () => {
      for (const folder of ['one/two', '.private', 'node_modules', '.trash']) {
        await fs.mkdir(path.join(researchWorkspace, folder), { recursive: true });
        await fs.writeFile(path.join(researchWorkspace, folder, 'notes.txt'), 'never served');
      }
      for (const name of ['photo.png', '.env', 'debug.log', '.nerveignore']) {
        await fs.writeFile(path.join(researchWorkspace, name), 'private');
      }
      await fs.symlink(tmpDir, path.join(researchWorkspace, 'link'));
      const app = await buildApp();
      const read = vi.spyOn(fs, 'readFile');
      const response = await app.request('/api/files/paths?agentId=research&showHidden=true');
      expect(response.headers.get('Cache-Control')).toContain('no-store');
      expect(await response.json()).toEqual({
        ok: true, scope: 'workspace', paths: ['one/two/notes.txt'], truncated: false,
      });
      expect(read).not.toHaveBeenCalled();
      expect((await app.request('/api/files/paths?agentId=../invalid')).status).toBe(400);
    });

    it('reports partial results at the tree budget', async () => {
      await fs.writeFile(path.join(tmpDir, 'other.txt'), '');
      const app = await buildApp({ fileBrowserMaxTreeEntries: 1 });
      const result = await (await app.request('/api/files/paths')).json() as { paths: string[]; truncated: boolean };
      expect(result.paths).toHaveLength(1);
      expect(result.truncated).toBe(true);
    });

    it('labels remote coverage and ignores missing, hidden and non-top-level names', async () => {
      const app = await buildApp({ remote: true, gatewayFilesListResult: [
        { name: 'SOUL.md' }, { name: 'AGENTS.md', missing: true }, { name: '.secret' },
        { name: 'a/b.txt' }, { name: 'debug.log' }, { name: 'a.png' },
      ] });
      expect(await (await app.request('/api/files/paths')).json()).toEqual({
        ok: true, scope: 'top-level', paths: ['SOUL.md'], truncated: false,
      });
      const gateway = await import('../lib/gateway-rpc.js');
      expect(gateway.gatewayFilesGet).not.toHaveBeenCalled();
      vi.mocked(gateway.gatewayFilesList).mockRejectedValueOnce(new Error('private details'));
      const denied = await app.request('/api/files/paths');
      expect(denied.status).toBe(503);
      expect(await denied.text()).not.toContain('private details');
    });
  });

  describe('GET /api/files/search', () => {
    type Answer = { ok: boolean; scope: string; total: number; truncated: boolean; results: Array<{ path: string }> };

    async function search(app: Hono, query: string): Promise<string[]> {
      const response = await app.request(`/api/files/search?${query}`);
      expect(response.status).toBe(200);
      return ((await response.json()) as Answer).results.map((result) => result.path);
    }

    it('finds names anywhere in the agent\'s workspace and never reads file contents', async () => {
      await fs.mkdir(path.join(researchWorkspace, 'one/two'), { recursive: true });
      for (const name of ['one/two/notes.txt', 'one/notes.png', '.notes', '.env', 'debug.log']) {
        await fs.writeFile(path.join(researchWorkspace, name), 'never served');
      }
      await fs.writeFile(path.join(tmpDir, 'main-notes.md'), 'another agent');
      const app = await buildApp();
      const read = vi.spyOn(fs, 'readFile');
      const response = await app.request('/api/files/search?agentId=research&q=NOTES');
      expect(response.headers.get('Cache-Control')).toContain('no-store');
      expect(await response.json()).toEqual({
        ok: true,
        scope: 'workspace',
        total: 2,
        truncated: false,
        results: [
          { path: 'one/notes.png', type: 'file', binary: true, matches: [[4, 9]] },
          { path: 'one/two/notes.txt', type: 'file', matches: [[8, 13]] },
        ],
      });
      expect(read).not.toHaveBeenCalled();
      expect(await search(app, 'agentId=research&q=notes&showHidden=true')).toEqual(['one/notes.png', 'one/two/notes.txt', '.notes']);
      expect(await search(app, 'q=notes')).toEqual(['main-notes.md']);
    });

    it('needs a search text of a sane length and a valid agent', async () => {
      const app = await buildApp();
      expect((await app.request('/api/files/search')).status).toBe(400);
      expect((await app.request('/api/files/search?q=%20%20')).status).toBe(400);
      expect((await app.request(`/api/files/search?q=${'a'.repeat(1_000)}`)).status).toBe(200);
      expect((await app.request(`/api/files/search?q=${'a'.repeat(1_001)}`)).status).toBe(400);
      expect((await app.request('/api/files/search?q=a&agentId=../invalid')).status).toBe(400);
    });

    it('finds a path pasted from a chat or a terminal', async () => {
      await fs.mkdir(path.join(tmpDir, 'My Docs/api'), { recursive: true });
      await fs.writeFile(path.join(tmpDir, 'My Docs/api/files.md'), '');
      const app = await buildApp();
      for (const pasted of [
        `${tmpDir}/My Docs/api/files.md`, '~/.openclaw/workspace/My Docs/api/files.md', '/workspace/My Docs/api/files.md',
        'My Docs/api/files.md', './My Docs/api/files.md', '  /workspace/My Docs/api/files.md  ',
        '`My Docs/api/files.md`', '"/workspace/My Docs/api/files.md"', 'api/files.md:12', "'api/files.md:12:5'",
      ]) {
        expect(await search(app, `q=${encodeURIComponent(pasted)}`), pasted).toEqual(['My Docs/api/files.md']);
      }
      expect(await search(app, `q=${encodeURIComponent('/home/someone/else/files.md')}`)).toEqual([]);
      expect(await search(app, `q=${encodeURIComponent('/workspace')}`)).toEqual([]);
    });

    it('sees every change made through Nerve at once, and other changes on a fresh search', async () => {
      await fs.writeFile(path.join(tmpDir, 'plan.md'), '');
      await fs.mkdir(path.join(tmpDir, 'archive'));
      const app = await buildApp();
      const change = async (method: string, endpoint: string, body: Record<string, unknown>) => {
        const response = await app.request(`/api/files/${endpoint}`, {
          method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
        expect(response.status).toBe(200);
        return await response.json() as { to: string };
      };
      expect(await search(app, 'q=plan')).toEqual(['plan.md']);
      await change('PUT', 'write', { path: 'plan-2.md', content: 'new' });
      expect(await search(app, 'q=plan')).toEqual(['plan.md', 'plan-2.md']);
      await change('POST', 'rename', { path: 'plan-2.md', newName: 'plan-b.md' });
      expect(await search(app, 'q=plan')).toEqual(['plan.md', 'plan-b.md']);
      await change('POST', 'move', { sourcePath: 'plan-b.md', targetDirPath: 'archive' });
      expect(await search(app, 'q=plan')).toEqual(['plan.md', 'archive/plan-b.md']);
      const trashed = await change('POST', 'trash', { path: 'plan.md' });
      expect(await search(app, 'q=plan')).toEqual(['archive/plan-b.md']);
      await change('POST', 'restore', { path: trashed.to });
      expect(await search(app, 'q=plan')).toEqual(['plan.md', 'archive/plan-b.md']);

      await fs.writeFile(path.join(tmpDir, 'plan-c.md'), 'written by an agent');
      expect(await search(app, 'q=plan')).toEqual(['plan.md', 'archive/plan-b.md']);
      expect(await search(app, 'q=plan&fresh=true')).toEqual(['plan.md', 'plan-c.md', 'archive/plan-b.md']);

      // A change that fails may have been made in part, so it counts too.
      await fs.rm(path.join(tmpDir, 'plan-c.md'));
      const failed = await app.request('/api/files/rename', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: 'gone.md', newName: 'x.md' }),
      });
      expect(failed.ok).toBe(false);
      expect(await search(app, 'q=plan')).toEqual(['plan.md', 'archive/plan-b.md']);
    });

    it('sees a permanent delete in a custom root', async () => {
      await fs.writeFile(path.join(tmpDir, 'plan.md'), '');
      const app = await buildApp({ fileBrowserRoot: tmpDir });
      expect(await search(app, 'q=plan')).toEqual(['plan.md']);
      await app.request('/api/files/trash', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: 'plan.md' }),
      });
      expect(await search(app, 'q=plan')).toEqual([]);
    });

    it('searches the names the gateway lists for a remote workspace', async () => {
      const app = await buildApp({ remote: true, gatewayFilesListResult: [
        { name: 'SOUL.md' }, { name: 'SOUL-old.md', missing: true }, { name: '.soul' }, { name: 'AGENTS.md' },
      ] });
      expect(await (await app.request('/api/files/search?q=soul')).json()).toEqual({
        ok: true, scope: 'top-level', total: 1, truncated: false, results: [{ path: 'SOUL.md', type: 'file', matches: [[0, 4]] }],
      });
      expect(await search(app, 'q=soul&showHidden=true')).toEqual(['SOUL.md', '.soul']);
      expect(await search(app, `q=${encodeURIComponent('/workspace/SOUL.md')}`)).toEqual(['SOUL.md']);
      const gateway = await import('../lib/gateway-rpc.js');
      expect(gateway.gatewayFilesGet).not.toHaveBeenCalled();
      vi.mocked(gateway.gatewayFilesList).mockRejectedValueOnce(new Error('private details'));
      const denied = await app.request('/api/files/search?q=soul');
      expect(denied.status).toBe(503);
      expect(await denied.text()).not.toContain('private details');
    });
  });

  describe('GET /api/files/tree', () => {
    it('lists directory entries at root', async () => {
      await fs.writeFile(path.join(tmpDir, 'test.md'), '# Test');
      await fs.mkdir(path.join(tmpDir, 'subdir'));

      const app = await buildApp();
      const res = await app.request('/api/files/tree');
      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean; entries: Array<{ name: string; type: string }> };
      expect(json.ok).toBe(true);
      expect(json.entries.length).toBeGreaterThanOrEqual(1);

      const names = json.entries.map(e => e.name);
      expect(names).toContain('test.md');
      expect(names).toContain('subdir');
    });

    it('returns 400 for non-existent subdirectory', async () => {
      // resolveWorkspacePath returns null for non-existent paths, so route returns 400
      const app = await buildApp();
      const res = await app.request('/api/files/tree?path=nonexistent');
      expect(res.status).toBe(400);
    });

    it('rejects path traversal attempts', async () => {
      const app = await buildApp();
      const res = await app.request('/api/files/tree?path=../../etc');
      expect(res.status).toBe(400);
    });

    it('excludes node_modules and .git', async () => {
      await fs.mkdir(path.join(tmpDir, 'node_modules'));
      await fs.mkdir(path.join(tmpDir, '.git'));
      await fs.writeFile(path.join(tmpDir, 'visible.md'), 'hi');

      const app = await buildApp();
      const res = await app.request('/api/files/tree');
      const json = (await res.json()) as { ok: boolean; entries: Array<{ name: string }> };
      const names = json.entries.map(e => e.name);
      expect(names).not.toContain('node_modules');
      expect(names).not.toContain('.git');
    });

    it('hides hidden workspace entries by default', async () => {
      await fs.writeFile(path.join(tmpDir, '.hidden.md'), 'secret');
      await fs.writeFile(path.join(tmpDir, 'visible.md'), 'hello');

      const app = await buildApp();
      const res = await app.request('/api/files/tree');
      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean; entries: Array<{ name: string }> };
      const names = json.entries.map(e => e.name);

      expect(names).toContain('visible.md');
      expect(names).not.toContain('.hidden.md');
    });

    it('includes hidden workspace entries when showHidden=true', async () => {
      await fs.writeFile(path.join(tmpDir, '.hidden.md'), 'secret');
      await fs.mkdir(path.join(tmpDir, '.plans'));

      const app = await buildApp();
      const res = await app.request('/api/files/tree?showHidden=true');
      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean; entries: Array<{ name: string }> };
      const names = json.entries.map(e => e.name);

      expect(names).toContain('.hidden.md');
      expect(names).toContain('.plans');
    });

    it('caps tree responses and reports pagination metadata', async () => {
      for (let index = 0; index < 12; index += 1) {
        await fs.writeFile(path.join(tmpDir, `file-${String(index).padStart(2, '0')}.txt`), 'x');
      }

      const app = await buildApp();
      const firstPage = await app.request('/api/files/tree?limit=5');
      expect(firstPage.status).toBe(200);
      const firstJson = (await firstPage.json()) as {
        ok: boolean;
        entries: Array<{ name: string }>;
        totalEntries: number;
        returnedEntries: number;
        limit: number;
        cursor: number;
        truncated: boolean;
        nextCursor?: string;
      };

      expect(firstJson.ok).toBe(true);
      expect(firstJson.entries).toHaveLength(5);
      expect(firstJson.returnedEntries).toBe(5);
      expect(firstJson.totalEntries).toBeGreaterThan(5);
      expect(firstJson.limit).toBe(5);
      expect(firstJson.cursor).toBe(0);
      expect(firstJson.truncated).toBe(true);
      expect(firstJson.nextCursor).toBe('5');

      const secondPage = await app.request(`/api/files/tree?limit=5&cursor=${firstJson.nextCursor}`);
      expect(secondPage.status).toBe(200);
      const secondJson = (await secondPage.json()) as {
        entries: Array<{ name: string }>;
        cursor: number;
      };

      expect(secondJson.cursor).toBe(5);
      expect(secondJson.entries.map((entry) => entry.name)).not.toEqual(
        firstJson.entries.map((entry) => entry.name),
      );
    });

    type PageResponse = {
      ok: boolean;
      entries: Array<{
        name: string;
        type: 'file' | 'directory';
        children?: Array<{ name: string }> | null;
        childrenTruncated?: boolean;
        childrenNextCursor?: string;
      }>;
      totalEntries: number;
      returnedEntries: number;
      limit: number;
      cursor: number;
      truncated: boolean;
      nextCursor?: string;
    };

    it('keeps siblings reachable when recursion exhausts the response budget (issue #345)', async () => {
      // Bug: a deep subtree exhausting the shared budget would drop later
      // top-level siblings AND advance nextCursor past them, so a follow-up
      // paginated request could not reach them.
      //
      // Setup: 3 sibling dirs at the root. dir-a's subtree alone (1 + 6 files)
      // exceeds the budget. We force the regression path by sizing the budget
      // so it is provably impossible to fit MEMORY.md + dir-a + dir-a's
      // children + dir-b + dir-c on the first page.
      await fs.mkdir(path.join(tmpDir, 'dir-a'));
      await fs.mkdir(path.join(tmpDir, 'dir-b'));
      await fs.mkdir(path.join(tmpDir, 'dir-c'));
      for (let i = 0; i < 6; i += 1) {
        await fs.writeFile(path.join(tmpDir, 'dir-a', `a-${i}.txt`), 'x');
      }
      await fs.writeFile(path.join(tmpDir, 'dir-b', 'b-1.txt'), 'x');
      await fs.writeFile(path.join(tmpDir, 'dir-c', 'c-1.txt'), 'x');

      // Budget = 3. With dirs-first sort the budget pays for dir-a (1) and
      // then dir-a's recursive descent into its 6 files exhausts it well
      // before dir-b is reached. dir-b and dir-c must remain reachable via
      // nextCursor.
      const app = await buildApp({ fileBrowserMaxTreeEntries: 3 });

      const firstRes = await app.request('/api/files/tree?depth=2&limit=10');
      expect(firstRes.status).toBe(200);
      const firstJson = (await firstRes.json()) as PageResponse;

      const firstNames = firstJson.entries.map((e) => e.name);
      // Precondition: the budget really did force at least one sibling drop.
      // If this fails, the fixture sizing no longer exercises the regression
      // and the test would otherwise silently pass.
      const missingSiblings = ['dir-a', 'dir-b', 'dir-c'].filter(
        (n) => !firstNames.includes(n),
      );
      expect(missingSiblings.length).toBeGreaterThan(0);

      expect(firstJson.truncated).toBe(true);
      expect(firstJson.nextCursor).toBeDefined();

      const secondRes = await app.request(
        `/api/files/tree?depth=2&limit=10&cursor=${firstJson.nextCursor}`,
      );
      expect(secondRes.status).toBe(200);
      const secondJson = (await secondRes.json()) as PageResponse;
      const allReachedNames = new Set([
        ...firstNames,
        ...secondJson.entries.map((e) => e.name),
      ]);
      expect(allReachedNames.has('dir-a')).toBe(true);
      expect(allReachedNames.has('dir-b')).toBe(true);
      expect(allReachedNames.has('dir-c')).toBe(true);
    });

    it('budget exhausts at the leaf file list — unreached files are reachable on next page', async () => {
      for (let i = 0; i < 8; i += 1) {
        await fs.writeFile(path.join(tmpDir, `leaf-${String(i).padStart(2, '0')}.txt`), 'x');
      }

      // Budget = 3. The single top-level dir has MEMORY.md + 8 files (9 entries).
      const app = await buildApp({ fileBrowserMaxTreeEntries: 3 });

      const firstRes = await app.request('/api/files/tree?limit=50');
      expect(firstRes.status).toBe(200);
      const firstJson = (await firstRes.json()) as PageResponse;
      expect(firstJson.entries.length).toBeLessThan(firstJson.totalEntries);
      expect(firstJson.truncated).toBe(true);
      expect(firstJson.nextCursor).toBeDefined();

      const secondRes = await app.request(
        `/api/files/tree?limit=50&cursor=${firstJson.nextCursor}`,
      );
      expect(secondRes.status).toBe(200);
      const secondJson = (await secondRes.json()) as PageResponse;
      const firstNames = firstJson.entries.map((e) => e.name);
      const secondNames = secondJson.entries.map((e) => e.name);
      // First page's entries and the next page's entries together cover everything,
      // with no overlap (the bug was that nextCursor jumped past dropped entries).
      expect(secondNames).not.toEqual(firstNames);
      const intersection = firstNames.filter((n) => secondNames.includes(n));
      expect(intersection).toEqual([]);
    });

    it('paginates exactly at the directory/file boundary', async () => {
      await fs.mkdir(path.join(tmpDir, 'dir-1'));
      await fs.mkdir(path.join(tmpDir, 'dir-2'));
      await fs.writeFile(path.join(tmpDir, 'file-a.txt'), 'x');
      await fs.writeFile(path.join(tmpDir, 'file-b.txt'), 'x');
      // Remove MEMORY.md so the sort order at the root is deterministic
      // across platforms (case-insensitive locale comparison places uppercase
      // 'M' before lowercase 'f' on macOS but not on every libc — we don't
      // need that interaction here).
      await fs.rm(path.join(tmpDir, 'MEMORY.md'));

      const app = await buildApp();

      // After sort: [dir-1, dir-2, file-a.txt, file-b.txt] (dirs first, then
      // files alphabetical). limit=2 returns exactly the two dirs;
      // nextCursor must point at the first file.
      const firstRes = await app.request('/api/files/tree?limit=2');
      const firstJson = (await firstRes.json()) as PageResponse;
      expect(firstJson.entries.map((e) => e.name)).toEqual(['dir-1', 'dir-2']);
      expect(firstJson.nextCursor).toBe('2');

      const secondRes = await app.request('/api/files/tree?limit=2&cursor=2');
      const secondJson = (await secondRes.json()) as PageResponse;
      expect(secondJson.entries.map((e) => e.name)).toEqual(['file-a.txt', 'file-b.txt']);
    });

    it('surfaces childrenTruncated and childrenNextCursor on a directory whose recursive listing overflowed', async () => {
      await fs.mkdir(path.join(tmpDir, 'bigchild'));
      for (let i = 0; i < 8; i += 1) {
        await fs.writeFile(path.join(tmpDir, 'bigchild', `bc-${String(i).padStart(2, '0')}.txt`), 'x');
      }

      // Budget covers MEMORY.md (1) + bigchild itself (1) + 3 of its files = 5.
      const app = await buildApp({ fileBrowserMaxTreeEntries: 5 });

      const res = await app.request('/api/files/tree?depth=2&limit=50');
      expect(res.status).toBe(200);
      const json = (await res.json()) as PageResponse;
      const bigchild = json.entries.find((e) => e.name === 'bigchild');
      expect(bigchild).toBeDefined();
      expect(bigchild?.childrenTruncated).toBe(true);
      expect(bigchild?.childrenNextCursor).toBeDefined();

      // The next page of bigchild's contents should be reachable.
      const childRes = await app.request(
        `/api/files/tree?path=bigchild&limit=50&cursor=${bigchild?.childrenNextCursor}`,
      );
      expect(childRes.status).toBe(200);
      const childJson = (await childRes.json()) as PageResponse;
      expect(childJson.entries.length).toBeGreaterThan(0);
    });

    it('omits childrenTruncated and childrenNextCursor when the child listing fits', async () => {
      await fs.mkdir(path.join(tmpDir, 'smallchild'));
      await fs.writeFile(path.join(tmpDir, 'smallchild', 'one.txt'), 'x');
      await fs.writeFile(path.join(tmpDir, 'smallchild', 'two.txt'), 'x');

      const app = await buildApp();
      const res = await app.request('/api/files/tree?depth=2&limit=50');
      const json = (await res.json()) as PageResponse;
      const child = json.entries.find((e) => e.name === 'smallchild');
      expect(child).toBeDefined();
      expect(child).not.toHaveProperty('childrenTruncated');
      expect(child).not.toHaveProperty('childrenNextCursor');
    });

    it('does not set childrenTruncated when depth=1 (no recursion)', async () => {
      await fs.mkdir(path.join(tmpDir, 'shallow'));
      await fs.writeFile(path.join(tmpDir, 'shallow', 'leaf.txt'), 'x');

      const app = await buildApp();
      const res = await app.request('/api/files/tree?depth=1&limit=50');
      const json = (await res.json()) as PageResponse;
      const child = json.entries.find((e) => e.name === 'shallow');
      expect(child).toBeDefined();
      expect(child?.children).toBeNull();
      expect(child).not.toHaveProperty('childrenTruncated');
      expect(child).not.toHaveProperty('childrenNextCursor');
    });

    it('returns no nextCursor for an empty directory', async () => {
      await fs.mkdir(path.join(tmpDir, 'empty'));
      const app = await buildApp();
      const res = await app.request('/api/files/tree?path=empty');
      expect(res.status).toBe(200);
      const json = (await res.json()) as PageResponse;
      expect(json.returnedEntries).toBe(0);
      expect(json.truncated).toBe(false);
      expect(json.nextCursor).toBeUndefined();
    });

    it('includes hidden workspace entries when showHidden=true via remote gateway fallback', async () => {
      const app = await buildApp({
        remote: true,
        gatewayFilesListResult: [
          { name: '.hidden.md', missing: false, size: 6, updatedAtMs: 1000 },
          { name: '.plans', missing: false, size: 0, updatedAtMs: 1001 },
          { name: 'visible.md', missing: false, size: 5, updatedAtMs: 1002 },
        ],
      });

      const res = await app.request('/api/files/tree?showHidden=true');
      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean; entries: Array<{ name: string }>; remoteWorkspace?: boolean };
      const names = json.entries.map((e) => e.name);

      expect(json.ok).toBe(true);
      expect(json.remoteWorkspace).toBe(true);
      expect(names).toContain('.hidden.md');
      expect(names).toContain('.plans');
      expect(names).toContain('visible.md');
    });
  });

  describe('GET /api/files/resolve', () => {
    it('classifies workspace files as openable targets', async () => {
      await fs.writeFile(path.join(tmpDir, 'docs-note.md'), '# hi');
      const app = await buildApp();

      const res = await app.request('/api/files/resolve?path=docs-note.md');
      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean; path: string; type: string; binary: boolean };
      expect(json).toEqual({ ok: true, path: 'docs-note.md', type: 'file', binary: false });
    });

    it('classifies workspace directories as revealable targets', async () => {
      await fs.mkdir(path.join(tmpDir, 'docs'), { recursive: true });
      const app = await buildApp();

      const res = await app.request('/api/files/resolve?path=docs');
      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean; path: string; type: string; binary: boolean };
      expect(json).toEqual({ ok: true, path: 'docs', type: 'directory', binary: false });
    });

    it('resolves current-document-relative file links safely within the workspace', async () => {
      await fs.mkdir(path.join(tmpDir, 'docs', 'guide'), { recursive: true });
      await fs.writeFile(path.join(tmpDir, 'docs', 'guide', 'advanced.md'), '# Advanced');
      const app = await buildApp();

      const res = await app.request('/api/files/resolve?path=advanced.md&relativeTo=docs/guide/index.md');
      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean; path: string; type: string; binary: boolean };
      expect(json).toEqual({ ok: true, path: 'docs/guide/advanced.md', type: 'file', binary: false });
    });

    it('supports workspace-root links from markdown docs via a leading slash', async () => {
      await fs.mkdir(path.join(tmpDir, 'docs'), { recursive: true });
      await fs.writeFile(path.join(tmpDir, 'docs', 'todo.md'), '# Todo');
      const app = await buildApp();

      const res = await app.request('/api/files/resolve?path=/docs/todo.md&relativeTo=notes/index.md');
      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean; path: string; type: string; binary: boolean };
      expect(json).toEqual({ ok: true, path: 'docs/todo.md', type: 'file', binary: false });
    });

    it('resolves workspace-root-document relative links even when relativeTo is slash-prefixed', async () => {
      await fs.mkdir(path.join(tmpDir, 'projects', 'demo'), { recursive: true });
      await fs.writeFile(path.join(tmpDir, 'projects', 'demo', 'notes.md'), '# Notes');
      const app = await buildApp();

      const res = await app.request('/api/files/resolve?path=./projects/demo/notes.md&relativeTo=/README.md');
      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean; path: string; type: string; binary: boolean };
      expect(json).toEqual({ ok: true, path: 'projects/demo/notes.md', type: 'file', binary: false });
    });

    it('returns 404 for safe missing targets inside the workspace root', async () => {
      const app = await buildApp();
      const res = await app.request('/api/files/resolve?path=missing-note.md');
      expect(res.status).toBe(404);
    });

    it('accepts /workspace-prefixed paths by normalizing to workspace-relative', async () => {
      await fs.mkdir(path.join(tmpDir, 'src'));
      await fs.writeFile(path.join(tmpDir, 'src', 'main.ts'), 'export {};');
      const app = await buildApp();

      const res = await app.request('/api/files/resolve?path=%2Fworkspace%2Fsrc%2Fmain.ts');
      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean; path: string; type: string; binary: boolean };
      expect(json).toEqual({ ok: true, path: 'src/main.ts', type: 'file', binary: false });
    });

    it('keeps /workspace-prefixed links rooted even when relativeTo is provided', async () => {
      await fs.mkdir(path.join(tmpDir, 'src'));
      await fs.mkdir(path.join(tmpDir, 'notes'));
      await fs.writeFile(path.join(tmpDir, 'src', 'main.ts'), 'export {};');
      const app = await buildApp();

      const res = await app.request('/api/files/resolve?path=%2Fworkspace%2Fsrc%2Fmain.ts&relativeTo=notes/index.md');
      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean; path: string; type: string; binary: boolean };
      expect(json).toEqual({ ok: true, path: 'src/main.ts', type: 'file', binary: false });
    });

    it('accepts absolute host paths rooted at the real workspace by normalizing them to workspace-relative', async () => {
      await fs.mkdir(path.join(tmpDir, 'src'));
      await fs.writeFile(path.join(tmpDir, 'src', 'main.ts'), 'export {};');
      const app = await buildApp();
      const absoluteTarget = path.join(tmpDir, 'src', 'main.ts').split(path.sep).join('/');

      const res = await app.request(`/api/files/resolve?path=${encodeURIComponent(absoluteTarget)}`);
      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean; path: string; type: string; binary: boolean };
      expect(json).toEqual({ ok: true, path: 'src/main.ts', type: 'file', binary: false });
    });

    it('accepts symlink-expanded absolute host paths for the same workspace root', async () => {
      await fs.mkdir(path.join(tmpDir, 'src'));
      await fs.writeFile(path.join(tmpDir, 'src', 'main.ts'), 'export {};');
      const app = await buildApp();
      const realTarget = (await fs.realpath(path.join(tmpDir, 'src', 'main.ts'))).split(path.sep).join('/');

      const res = await app.request(`/api/files/resolve?path=${encodeURIComponent(realTarget)}`);
      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean; path: string; type: string; binary: boolean };
      expect(json).toEqual({ ok: true, path: 'src/main.ts', type: 'file', binary: false });
    });

    it('keeps absolute host workspace paths rooted even when relativeTo is provided', async () => {
      await fs.mkdir(path.join(tmpDir, 'src'));
      await fs.mkdir(path.join(tmpDir, 'notes'));
      await fs.writeFile(path.join(tmpDir, 'src', 'main.ts'), 'export {};');
      const app = await buildApp();
      const absoluteTarget = path.join(tmpDir, 'src', 'main.ts').split(path.sep).join('/');

      const res = await app.request(`/api/files/resolve?path=${encodeURIComponent(absoluteTarget)}&relativeTo=notes/index.md`);
      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean; path: string; type: string; binary: boolean };
      expect(json).toEqual({ ok: true, path: 'src/main.ts', type: 'file', binary: false });
    });

    it('treats the absolute workspace root itself as a non-openable root target', async () => {
      const app = await buildApp();
      const absoluteRoot = tmpDir.split(path.sep).join('/');

      const res = await app.request(`/api/files/resolve?path=${encodeURIComponent(absoluteRoot)}`);
      expect(res.status).toBe(404);
    });

    it('returns 403 for invalid or excluded targets', async () => {
      const app = await buildApp();
      const res = await app.request('/api/files/resolve?path=../../etc');
      expect(res.status).toBe(403);
    });

    it('returns 403 when a current-document-relative link escapes the workspace', async () => {
      const app = await buildApp();
      const res = await app.request('/api/files/resolve?path=../../../etc/passwd&relativeTo=docs/guide/index.md');
      expect(res.status).toBe(403);
    });
  });

  describe('GET /api/files/read', () => {
    it('renders only the pinned HTML in a sandboxed same-origin frame', async () => {
      const app = await buildApp();
      const html = '<script>document.title="Hello"</script>';
      await fs.writeFile(path.join(tmpDir, 'test.html'), html);
      const digest = (await import('node:crypto')).createHash('sha256').update(html).digest('hex');
      const url = '/api/files/read?path=test.html&preview=' + digest;
      const headers = { 'Sec-Fetch-Dest': 'iframe', 'Sec-Fetch-Site': 'same-origin' };
      // Plain HTTP on a tailnet IP: the browser sends no fetch metadata, and the CSP sandbox still applies.
      const bare = await app.request(url);
      expect(bare.status).toBe(200);
      expect(bare.headers.get('content-security-policy')).toContain('sandbox allow-scripts');
      for (const wrong of [{ 'Sec-Fetch-Site': 'cross-site' }, { 'Sec-Fetch-Site': 'same-site' }, { 'Sec-Fetch-Dest': 'document' },
        { 'Sec-Fetch-Dest': 'empty' }, { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': undefined }]) {
        const sent = Object.fromEntries(Object.entries({ ...headers, ...wrong }).filter(([, value]) => value !== undefined)) as Record<string, string>;
        expect((await app.request(url, { headers: sent })).status).toBe(403);
      }
      expect((await app.request(url.replace('test.html', 'MEMORY.md'), { headers })).status).toBe(403);
      expect((await app.request(url.replace('test.html', '../test.html'), { headers })).status).toBe(403);
      const res = await app.request(url, { headers });
      expect(await res.text()).toBe(html);
      expect(res.headers.get('content-security-policy')).toContain("sandbox allow-scripts; default-src 'none'");
      expect(res.headers.get('content-security-policy')).not.toContain('allow-same-origin');
      expect((await app.request(url, { method: 'HEAD', headers: { ...headers, 'Sec-Fetch-Dest': 'empty' } })).status).toBe(200);
      await fs.writeFile(path.join(tmpDir, 'test.html'), 'changed');
      expect((await app.request(url, { headers })).status).toBe(409);
    });

    it('returns 400 when path is missing', async () => {
      const app = await buildApp();
      const res = await app.request('/api/files/read');
      expect(res.status).toBe(400);
    });

    it('reads a text file', async () => {
      await fs.writeFile(path.join(tmpDir, 'readme.md'), '# Hello World');
      const app = await buildApp();
      const res = await app.request('/api/files/read?path=readme.md');
      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean; content: string };
      expect(json.ok).toBe(true);
      expect(json.content).toBe('# Hello World');
    });

    it('returns 404 for a file that does not exist, so an open tab can say it was deleted', async () => {
      const app = await buildApp();
      const res = await app.request('/api/files/read?path=nope.md');
      expect(res.status).toBe(404);
      expect(((await res.json()) as { error: string }).error).toBe('File not found');
    });

    it('returns 404 for a file whose folder is gone too', async () => {
      const app = await buildApp();
      const res = await app.request('/api/files/read?path=gone/deep/nope.md');
      expect(res.status).toBe(404);
    });

    it('still returns 403 for an excluded path that does not exist', async () => {
      const app = await buildApp();
      const res = await app.request('/api/files/read?path=node_modules/nope.md');
      expect(res.status).toBe(403);
    });

    it('returns 415 for binary files', async () => {
      await fs.writeFile(path.join(tmpDir, 'image.png'), Buffer.from([0x89, 0x50]));
      const app = await buildApp();
      const res = await app.request('/api/files/read?path=image.png');
      expect(res.status).toBe(415);
    });

    it('rejects path traversal', async () => {
      const app = await buildApp();
      const res = await app.request('/api/files/read?path=../../../etc/passwd');
      expect(res.status).toBe(403);
    });
  });

  describe('PUT /api/files/write', () => {
    it('checks the revision at write time and verifies normalized Hermes memory', async () => {
      const app = await buildApp({ remote: true });
      const rpc = await import('../lib/gateway-rpc.js');
      const file = { name: 'MEMORY.md', path: 'MEMORY.md', content: '## General\n- One\n', missing: false, hash: 'a'.repeat(64), updatedAtMs: 10, size: 17 };
      const saved = { ...file, content: '## General\n- One\n- Two\n', hash: 'b'.repeat(64), updatedAtMs: 11 };
      const content = '## General\n- One\n\n- Two\n';
      const write = () => app.request('/api/files/write', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: file.name, source: 'gateway', content, expectedMtime: 10 }),
      });
      vi.mocked(rpc.gatewayFilesGet).mockResolvedValueOnce(file).mockResolvedValueOnce(saved).mockResolvedValue(file);
      vi.mocked(rpc.gatewayFilesSet).mockResolvedValueOnce(saved)
        .mockRejectedValueOnce(Object.assign(new Error('changed'), { fileConflict: true }))
        .mockResolvedValueOnce(saved);
      expect(await (await write()).json()).toMatchObject({ ok: true, content: saved.content, mtime: 11 });
      expect(rpc.gatewayFilesSet).toHaveBeenCalledWith('main', file.name, content, file.hash);
      expect((await write()).status).toBe(409);
      expect((await write()).status).toBe(502);
    });

    it.each([false, true])('saves to the gateway and checks its mtime, including Keep mine (forced=%s)', async forcedRemote => {
      const app = await buildApp({ remote: true, forcedRemote });
      const rpc = await import('../lib/gateway-rpc.js');
      let file = { name: 'SOUL.md', path: 'SOUL.md', content: 'gateway', missing: false, updatedAtMs: 23, size: 7 };
      vi.mocked(rpc.gatewayFilesGet).mockImplementation(async () => file);
      vi.mocked(rpc.gatewayFilesSet).mockImplementation(async (_id, _name, content) => {
        file = { ...file, content, updatedAtMs: file.updatedAtMs + 1 };
        return file;
      });
      const read = async () => (await app.request('/api/files/read?path=SOUL.md')).json();
      const write = (content: string, expectedMtime?: number | null) => app.request('/api/files/write', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'SOUL.md', content, expectedMtime, source: 'gateway', agentId: 'main' }),
      });
      expect(await read()).toMatchObject({ remoteWorkspace: true, mtime: 23 });
      expect((await write('a new file', null)).status).toBe(409);
      expect((await write('one', 23)).status).toBe(200);
      expect((await write('stale', 23)).status).toBe(409);
      expect((await write('mine')).status).toBe(200);
      expect(await read()).toMatchObject({ remoteWorkspace: true, content: 'mine', mtime: 25 });
      expect(rpc.gatewayFilesSet).toHaveBeenCalledTimes(2);
      await expect(fs.access(remoteWorkspace)).rejects.toThrow();
    });

    it('does not redirect an older client’s save to a gateway when the local workspace disappears', async () => {
      const app = await buildApp({ remote: true });
      const rpc = await import('../lib/gateway-rpc.js');
      const res = await app.request('/api/files/write', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'SOUL.md', content: 'mine', expectedMtime: 23 }),
      });
      expect(res.status).toBe(412);
      expect(rpc.gatewayFilesSet).not.toHaveBeenCalled();
      await expect(fs.access(remoteWorkspace)).rejects.toThrow();
    });

    it('refuses a change in source even on overwrite', async () => {
      const app = await buildApp({ remote: true });
      const rpc = await import('../lib/gateway-rpc.js');
      await fs.mkdir(remoteWorkspace, { recursive: true });
      const res = await app.request('/api/files/write', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'SOUL.md', content: 'mine', source: 'gateway' }),
      });
      expect(res.status).toBe(412);
      expect(rpc.gatewayFilesSet).not.toHaveBeenCalled();
      await expect(fs.access(path.join(remoteWorkspace, 'SOUL.md'))).rejects.toThrow();
    });

    it('writes a new file', async () => {
      const app = await buildApp();
      const res = await app.request('/api/files/write', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'new-file.md', content: '# New File' }),
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean; mtime: number };
      expect(json.ok).toBe(true);
      expect(json.mtime).toBeGreaterThan(0);

      // Verify file was written
      const content = await fs.readFile(path.join(tmpDir, 'new-file.md'), 'utf-8');
      expect(content).toBe('# New File');
    });

    it('returns 400 when path is missing', async () => {
      const app = await buildApp();
      const res = await app.request('/api/files/write', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'hello' }),
      });
      expect(res.status).toBe(400);
    });

    it('returns 400 when content is missing', async () => {
      const app = await buildApp();
      const res = await app.request('/api/files/write', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'test.md' }),
      });
      expect(res.status).toBe(400);
    });

    it('rejects path traversal on write', async () => {
      const app = await buildApp();
      const res = await app.request('/api/files/write', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: '../../etc/passwd', content: 'hacked' }),
      });
      expect(res.status).toBe(403);
    });

    it('rejects binary file writes', async () => {
      const app = await buildApp();
      const res = await app.request('/api/files/write', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'image.png', content: 'not really an image' }),
      });
      expect(res.status).toBe(415);
    });

    it('detects conflict via expectedMtime', async () => {
      const filePath = path.join(tmpDir, 'conflict.md');
      await fs.writeFile(filePath, 'original');

      const app = await buildApp();
      // Write with a stale mtime
      const res = await app.request('/api/files/write', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'conflict.md', content: 'updated', expectedMtime: 1 }),
      });
      expect(res.status).toBe(409);
    });

    it('makes a file the caller found missing, and not over one that was made since', async () => {
      const app = await buildApp();
      const create = (content: string) => app.request('/api/files/write', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'SOUL.md', content, expectedMtime: null }),
      });

      expect((await create('first')).status).toBe(200);
      const second = await create('second');
      expect(second.status).toBe(409);
      expect(await second.json()).toMatchObject({ ok: false, error: 'File was created since you looked for it' });
      expect(await fs.readFile(path.join(tmpDir, 'SOUL.md'), 'utf-8')).toBe('first');
    });

    it('answers 409 instead of recreating a file that was deleted since it was loaded', async () => {
      const filePath = path.join(tmpDir, 'deleted.md');
      await fs.writeFile(filePath, 'original');
      const { mtimeMs } = await fs.stat(filePath);
      await fs.rm(filePath);

      const app = await buildApp();
      const res = await app.request('/api/files/write', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'deleted.md', content: 'edited', expectedMtime: Math.floor(mtimeMs) }),
      });

      expect(res.status).toBe(409);
      await expect(fs.access(filePath)).rejects.toThrow();
    });

    it('still writes a file that is gone when the caller sends no expectedMtime (keep mine)', async () => {
      const app = await buildApp();
      const res = await app.request('/api/files/write', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'kept.md', content: 'mine' }),
      });

      expect(res.status).toBe(200);
      await expect(fs.readFile(path.join(tmpDir, 'kept.md'), 'utf-8')).resolves.toBe('mine');
    });
  });

  describe('POST /api/files/rename', () => {
    it('renames a file in place', async () => {
      await fs.writeFile(path.join(tmpDir, 'old.md'), 'hello');
      const app = await buildApp();

      const res = await app.request('/api/files/rename', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'old.md', newName: 'new.md' }),
      });

      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean; from: string; to: string };
      expect(json.ok).toBe(true);
      expect(json.from).toBe('old.md');
      expect(json.to).toBe('new.md');

      await expect(fs.readFile(path.join(tmpDir, 'new.md'), 'utf-8')).resolves.toBe('hello');
    });

    it('returns 409 on name conflict', async () => {
      await fs.writeFile(path.join(tmpDir, 'a.md'), 'a');
      await fs.writeFile(path.join(tmpDir, 'b.md'), 'b');
      const app = await buildApp();

      const res = await app.request('/api/files/rename', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'a.md', newName: 'b.md' }),
      });

      expect(res.status).toBe(409);
    });

    it('blocks renaming a root file to reserved .trash', async () => {
      await fs.writeFile(path.join(tmpDir, 'note.md'), 'x');
      const app = await buildApp();

      const res = await app.request('/api/files/rename', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'note.md', newName: '.trash' }),
      });

      expect(res.status).toBe(422);
    });

    it('rejects rename with control characters in name', async () => {
      await fs.writeFile(path.join(tmpDir, 'note.md'), 'x');
      const app = await buildApp();

      const res = await app.request('/api/files/rename', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'note.md', newName: 'bad\u0000name.md' }),
      });

      expect(res.status).toBe(400);
    });

    it('allows a case-only rename of the same file', async () => {
      await fs.writeFile(path.join(tmpDir, 'readme.md'), 'case');
      const app = await buildApp();

      const res = await app.request('/api/files/rename', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'readme.md', newName: 'README.md' }),
      });

      expect(res.status).toBe(200);
      expect(await fs.readdir(tmpDir)).toContain('README.md');
      await expect(fs.readFile(path.join(tmpDir, 'README.md'), 'utf-8')).resolves.toBe('case');
    });
  });

  describe('POST /api/files/move', () => {
    it('moves a file into a directory', async () => {
      await fs.mkdir(path.join(tmpDir, 'docs'));
      await fs.writeFile(path.join(tmpDir, 'note.md'), 'hello');
      const app = await buildApp();

      const res = await app.request('/api/files/move', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourcePath: 'note.md', targetDirPath: 'docs' }),
      });

      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean; from: string; to: string };
      expect(json.ok).toBe(true);
      expect(json.to).toBe('docs/note.md');

      await expect(fs.readFile(path.join(tmpDir, 'docs', 'note.md'), 'utf-8')).resolves.toBe('hello');
    });

    it('blocks moving a folder into its own descendant', async () => {
      await fs.mkdir(path.join(tmpDir, 'a'));
      await fs.mkdir(path.join(tmpDir, 'a', 'b'), { recursive: true });
      const app = await buildApp();

      const res = await app.request('/api/files/move', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourcePath: 'a', targetDirPath: 'a/b' }),
      });

      expect(res.status).toBe(422);
    });

    it('blocks moving directly into .trash via generic move API', async () => {
      await fs.mkdir(path.join(tmpDir, '.trash'), { recursive: true });
      await fs.writeFile(path.join(tmpDir, 'note.md'), 'x');
      const app = await buildApp();

      const res = await app.request('/api/files/move', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourcePath: 'note.md', targetDirPath: '.trash' }),
      });

      expect(res.status).toBe(422);
      const json = (await res.json()) as { code?: string };
      expect(json.code).toBe('use_trash_api');
    });
  });

  describe('POST /api/files/trash + /api/files/restore', () => {
    it('moves file to .trash and restores it back', async () => {
      await fs.mkdir(path.join(tmpDir, 'docs'));
      await fs.writeFile(path.join(tmpDir, 'docs', 'spec.md'), 'spec');
      const app = await buildApp();

      const trashRes = await app.request('/api/files/trash', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'docs/spec.md' }),
      });

      expect(trashRes.status).toBe(200);
      const trashJson = (await trashRes.json()) as { ok: boolean; from: string; to: string };
      expect(trashJson.ok).toBe(true);
      expect(trashJson.from).toBe('docs/spec.md');
      expect(trashJson.to.startsWith('.trash/')).toBe(true);

      // .trash should be visible, but internal index should remain hidden
      const treeRes = await app.request('/api/files/tree?path=.trash&depth=1');
      expect(treeRes.status).toBe(200);
      const treeJson = (await treeRes.json()) as { ok: boolean; entries: Array<{ name: string }> };
      const names = treeJson.entries.map((e) => e.name);
      expect(names).not.toContain('.index.json');

      const restoreRes = await app.request('/api/files/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: trashJson.to }),
      });

      expect(restoreRes.status).toBe(200);
      const restoreJson = (await restoreRes.json()) as { ok: boolean; to: string };
      expect(restoreJson.ok).toBe(true);
      expect(restoreJson.to).toBe('docs/spec.md');

      await expect(fs.readFile(path.join(tmpDir, 'docs', 'spec.md'), 'utf-8')).resolves.toBe('spec');
    });

    it('restore returns 409 when original path is occupied', async () => {
      await fs.mkdir(path.join(tmpDir, 'docs'));
      await fs.writeFile(path.join(tmpDir, 'docs', 'spec.md'), 'original');
      const app = await buildApp();

      const trashRes = await app.request('/api/files/trash', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'docs/spec.md' }),
      });
      const trashJson = (await trashRes.json()) as { to: string };

      // Re-create original path to force conflict
      await fs.writeFile(path.join(tmpDir, 'docs', 'spec.md'), 'replacement');

      const restoreRes = await app.request('/api/files/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: trashJson.to }),
      });

      expect(restoreRes.status).toBe(409);
    });

    it('uses normal trash behavior when FILE_BROWSER_ROOT is not set', async () => {
      await fs.writeFile(path.join(tmpDir, 'test.txt'), 'test content');

      const app = await buildApp();
      const res = await app.request('/api/files/trash', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'test.txt' }),
      });

      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean; from: string; to: string; undoTtlMs?: number };
      expect(json.ok).toBe(true);
      expect(json.from).toBe('test.txt');
      expect(json.to.startsWith('.trash/')).toBe(true);
      expect(json.undoTtlMs).toBeGreaterThan(0);

      // Verify file is moved to trash, not deleted
      const originalPath = path.join(tmpDir, 'test.txt');
      await expect(fs.readFile(originalPath, 'utf-8')).rejects.toThrow();

      const trashPath = path.join(tmpDir, json.to);
      await expect(fs.readFile(trashPath, 'utf-8')).resolves.toBe('test content');
    });
  });

  describe('agent-scoped workspaces', () => {
    it('lists only files from the requested agent workspace', async () => {
      await fs.mkdir(researchWorkspace, { recursive: true });
      await fs.writeFile(path.join(tmpDir, 'main-only.md'), 'main');
      await fs.writeFile(path.join(researchWorkspace, 'research-only.md'), 'research');

      const app = await buildApp();
      const res = await app.request('/api/files/tree?agentId=research');

      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean; entries: Array<{ name: string }> };
      const names = json.entries.map((entry) => entry.name);
      expect(names).toContain('research-only.md');
      expect(names).not.toContain('main-only.md');
    });

    it('reads files from the requested agent workspace', async () => {
      await fs.mkdir(researchWorkspace, { recursive: true });
      await fs.writeFile(path.join(tmpDir, 'notes.md'), 'main notes');
      await fs.writeFile(path.join(researchWorkspace, 'notes.md'), 'research notes');

      const app = await buildApp();
      const res = await app.request('/api/files/read?agentId=research&path=notes.md');

      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean; content: string };
      expect(json.ok).toBe(true);
      expect(json.content).toBe('research notes');
    });

    it('reads files from the workspace of an agent whose id has an underscore', async () => {
      const underscoreWorkspace = path.join(homeDir, '.openclaw', 'workspace-code_reviewer');
      await fs.mkdir(underscoreWorkspace, { recursive: true });
      await fs.writeFile(path.join(underscoreWorkspace, 'notes.md'), 'reviewer notes');

      const app = await buildApp();
      const res = await app.request('/api/files/read?agentId=code_reviewer&path=notes.md');

      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean; content: string };
      expect(json.ok).toBe(true);
      expect(json.content).toBe('reviewer notes');
    });

    it('still refuses an agent id that could leave the workspace folder', async () => {
      const app = await buildApp();
      for (const agentId of ['../x', 'a/b']) {
        const res = await app.request(`/api/files/tree?agentId=${encodeURIComponent(agentId)}`);
        expect(res.status).toBe(400);
      }
    });

    it('serves raw assets from the requested agent workspace', async () => {
      await fs.mkdir(researchWorkspace, { recursive: true });
      const mainBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]);
      const researchBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]);
      await fs.writeFile(path.join(tmpDir, 'photo.png'), mainBytes);
      await fs.writeFile(path.join(researchWorkspace, 'photo.png'), researchBytes);

      const app = await buildApp();
      const res = await app.request('/api/files/raw?agentId=research&path=photo.png');

      expect(res.status).toBe(200);
      expect(Buffer.from(await res.arrayBuffer())).toEqual(researchBytes);
    });

    it('writes files into the requested agent workspace', async () => {
      await fs.mkdir(researchWorkspace, { recursive: true });
      await fs.writeFile(path.join(tmpDir, 'notes.md'), 'main notes');

      const app = await buildApp();
      const res = await app.request('/api/files/write', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: 'research', path: 'notes.md', content: 'research notes' }),
      });

      expect(res.status).toBe(200);
      await expect(fs.readFile(path.join(researchWorkspace, 'notes.md'), 'utf-8')).resolves.toBe('research notes');
      await expect(fs.readFile(path.join(tmpDir, 'notes.md'), 'utf-8')).resolves.toBe('main notes');
    });

    it('bootstraps the first write into a fresh agent workspace', async () => {
      const app = await buildApp();
      const res = await app.request('/api/files/write', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: 'research', path: 'notes.md', content: 'research notes' }),
      });

      expect(res.status).toBe(200);
      await expect(fs.readFile(path.join(researchWorkspace, 'notes.md'), 'utf-8')).resolves.toBe('research notes');
      await expect(fs.access(path.join(tmpDir, 'notes.md'))).rejects.toThrow();
    });

    it('keeps rename, move, trash, and restore scoped to the requested agent workspace', async () => {
      await fs.mkdir(researchWorkspace, { recursive: true });
      await fs.mkdir(path.join(tmpDir, 'archive'), { recursive: true });
      await fs.mkdir(path.join(researchWorkspace, 'archive'), { recursive: true });
      await fs.writeFile(path.join(tmpDir, 'draft.md'), 'main draft');
      await fs.writeFile(path.join(researchWorkspace, 'draft.md'), 'research draft');

      const app = await buildApp();

      const renameRes = await app.request('/api/files/rename', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: 'research', path: 'draft.md', newName: 'renamed.md' }),
      });
      expect(renameRes.status).toBe(200);
      await expect(fs.readFile(path.join(researchWorkspace, 'renamed.md'), 'utf-8')).resolves.toBe('research draft');
      await expect(fs.readFile(path.join(tmpDir, 'draft.md'), 'utf-8')).resolves.toBe('main draft');

      const moveRes = await app.request('/api/files/move', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: 'research', sourcePath: 'renamed.md', targetDirPath: 'archive' }),
      });
      expect(moveRes.status).toBe(200);
      await expect(fs.readFile(path.join(researchWorkspace, 'archive', 'renamed.md'), 'utf-8')).resolves.toBe('research draft');
      await expect(fs.access(path.join(tmpDir, 'archive', 'renamed.md'))).rejects.toThrow();

      const trashRes = await app.request('/api/files/trash', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: 'research', path: 'archive/renamed.md' }),
      });
      expect(trashRes.status).toBe(200);
      const trashJson = (await trashRes.json()) as { ok: boolean; to: string };
      expect(trashJson.ok).toBe(true);
      expect(trashJson.to.startsWith('.trash/')).toBe(true);
      await expect(fs.readFile(path.join(tmpDir, 'draft.md'), 'utf-8')).resolves.toBe('main draft');

      const restoreRes = await app.request('/api/files/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: 'research', path: trashJson.to }),
      });
      expect(restoreRes.status).toBe(200);
      await expect(fs.readFile(path.join(researchWorkspace, 'archive', 'renamed.md'), 'utf-8')).resolves.toBe('research draft');
      await expect(fs.readFile(path.join(tmpDir, 'draft.md'), 'utf-8')).resolves.toBe('main draft');
    });
  });

  describe('workspace info in tree response', () => {
    it('includes workspace info when FILE_BROWSER_ROOT is not set', async () => {
      await fs.writeFile(path.join(tmpDir, 'test.md'), '# Test');

      const app = await buildApp();
      const res = await app.request('/api/files/tree');
      expect(res.status).toBe(200);

      const json = (await res.json()) as {
        ok: boolean;
        entries: Array<{ name: string; type: string }>;
        workspaceInfo?: { isCustomWorkspace: boolean; rootPath: string };
      };

      expect(json.ok).toBe(true);
      expect(json.workspaceInfo).toBeDefined();
      expect(json.workspaceInfo!.isCustomWorkspace).toBe(false);
      expect(json.workspaceInfo!.rootPath).toBe(tmpDir);
    });

    it('includes workspace info when FILE_BROWSER_ROOT is set', async () => {
      const customRoot = path.join(tmpDir, 'custom-workspace');
      await fs.mkdir(customRoot);
      await fs.writeFile(path.join(customRoot, 'test.md'), '# Test');

      const app = await buildApp({ fileBrowserRoot: customRoot });
      const res = await app.request('/api/files/tree');
      expect(res.status).toBe(200);
      
      const json = (await res.json()) as { 
        ok: boolean; 
        entries: Array<{ name: string; type: string }>;
        workspaceInfo?: { isCustomWorkspace: boolean; rootPath: string };
      };
      
      expect(json.ok).toBe(true);
      expect(json.workspaceInfo).toBeDefined();
      expect(json.workspaceInfo).toEqual({
        isCustomWorkspace: true,
        rootPath: customRoot,
      });
    });
  });

  describe('POST /api/files/trash with FILE_BROWSER_ROOT', () => {
    it('permanently deletes when FILE_BROWSER_ROOT is set', async () => {
      const customRoot = path.join(tmpDir, 'custom-workspace');
      await fs.mkdir(customRoot);
      await fs.writeFile(path.join(customRoot, 'test.txt'), 'test content');

      const app = await buildApp({ fileBrowserRoot: customRoot });
      const res = await app.request('/api/files/trash', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'test.txt' }),
      });

      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean; from: string; to: string; undoTtlMs?: number };
      expect(json.ok).toBe(true);
      expect(json.from).toBe('test.txt');
      expect(json.to).toBe('');
      expect(json.undoTtlMs).toBeUndefined();

      // Verify file was actually deleted from filesystem
      const originalPath = path.join(customRoot, 'test.txt');
      await expect(fs.readFile(originalPath, 'utf-8')).rejects.toThrow();
    });

    it('permanently deletes directories when FILE_BROWSER_ROOT is set', async () => {
      const customRoot = path.join(tmpDir, 'custom-workspace');
      await fs.mkdir(customRoot);
      const testDir = path.join(customRoot, 'test-dir');
      await fs.mkdir(testDir);
      await fs.writeFile(path.join(testDir, 'file.txt'), 'content');

      const app = await buildApp({ fileBrowserRoot: customRoot });
      const res = await app.request('/api/files/trash', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'test-dir' }),
      });

      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean; from: string; to: string; undoTtlMs?: number };
      expect(json.ok).toBe(true);
      expect(json.from).toBe('test-dir');
      expect(json.to).toBe('');
      expect(json.undoTtlMs).toBeUndefined();

      // Verify directory was actually deleted from filesystem
      const originalDir = path.join(customRoot, 'test-dir');
      await expect(fs.access(originalDir)).rejects.toThrow();
    });

    it('prevents deletion of workspace root with "." path', async () => {
      const customRoot = path.join(tmpDir, 'custom-workspace');
      await fs.mkdir(customRoot);

      const app = await buildApp({ fileBrowserRoot: customRoot });
      const res = await app.request('/api/files/trash', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: '.' }),
      });

      expect(res.status).toBe(400);
      const json = (await res.json()) as { ok: boolean; error: string };
      expect(json.ok).toBe(false);
      expect(json.error).toBe('Deleting workspace root is not allowed');
    });

    it('prevents deletion of workspace root with "./" path', async () => {
      const customRoot = path.join(tmpDir, 'custom-workspace');
      await fs.mkdir(customRoot);

      const app = await buildApp({ fileBrowserRoot: customRoot });
      const res = await app.request('/api/files/trash', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: './' }),
      });

      expect(res.status).toBe(400);
      const json = (await res.json()) as { ok: boolean; error: string };
      expect(json.ok).toBe(false);
      expect(json.error).toBe('Deleting workspace root is not allowed');
    });

    it.each(['./.', 'sub/..', 'sub/../.'])('never deletes a symlinked workspace root via %s', async (requestedPath) => {
      const realRoot = path.join(tmpDir, 'real-workspace');
      await fs.mkdir(path.join(realRoot, 'sub'), { recursive: true });
      await fs.writeFile(path.join(realRoot, 'keep.txt'), 'keep');
      const linkedRoot = path.join(tmpDir, 'linked-workspace');
      await fs.symlink(realRoot, linkedRoot);

      const app = await buildApp({ fileBrowserRoot: linkedRoot });
      const res = await app.request('/api/files/trash', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: requestedPath }),
      });

      expect(res.status).toBe(400);
      await expect(fs.readFile(path.join(realRoot, 'keep.txt'), 'utf-8')).resolves.toBe('keep');
    });
  });

  describe('PUT /api/files/write size and atomicity', () => {
    it('rejects content over 1MB by UTF-8 bytes, not UTF-16 length', async () => {
      const app = await buildApp();
      const content = '\u6f22'.repeat(400_000);
      expect(content.length).toBeLessThan(1_048_576);
      const res = await app.request('/api/files/write', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'cjk.md', content }),
      });
      expect(res.status).toBe(413);
      await expect(fs.access(path.join(tmpDir, 'cjk.md'))).rejects.toThrow();
    });

    it('writes through a temp file and leaves no temp files behind', async () => {
      await fs.writeFile(path.join(tmpDir, 'atomic.md'), 'before');
      const app = await buildApp();
      const res = await app.request('/api/files/write', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'atomic.md', content: 'after' }),
      });
      expect(res.status).toBe(200);
      await expect(fs.readFile(path.join(tmpDir, 'atomic.md'), 'utf-8')).resolves.toBe('after');
      expect((await fs.readdir(tmpDir)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    });
  });

  describe('GET /api/files/raw', () => {
    it('returns 400 when path is missing', async () => {
      const app = await buildApp();
      const res = await app.request('/api/files/raw');
      expect(res.status).toBe(400);
    });

    it('returns 404 for a file that is gone, so an open viewer can say so', async () => {
      const app = await buildApp();
      const res = await app.request('/api/files/raw?path=renders/gone.png');
      expect(res.status).toBe(404);
      expect(((await res.json()) as { error: string }).error).toBe('File not found');
    });

    it('still returns 403 for an excluded raw path that does not exist', async () => {
      const app = await buildApp();
      const res = await app.request('/api/files/raw?path=node_modules/nope.png');
      expect(res.status).toBe(403);
    });

    it('returns 415 for unsupported file types', async () => {
      await fs.writeFile(path.join(tmpDir, 'file.txt'), 'hello');
      const app = await buildApp();
      const res = await app.request('/api/files/raw?path=file.txt');
      expect(res.status).toBe(415);
    });

    it('serves image files with correct MIME type', async () => {
      await fs.writeFile(path.join(tmpDir, 'photo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const app = await buildApp();
      const res = await app.request('/api/files/raw?path=photo.png');
      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toBe('image/png');
    });

    /** The route mounted behind the global security headers, as in server/app.ts. */
    async function buildAppWithSecurityHeaders() {
      const routes = await buildApp();
      const { securityHeaders } = await import('../middleware/security-headers.js');
      const app = new Hono();
      app.use('*', securityHeaders);
      app.route('/', routes);
      return app;
    }

    it('serves SVG inline with a sandboxed Content-Security-Policy', async () => {
      await fs.writeFile(path.join(tmpDir, 'diagram.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
      const app = await buildAppWithSecurityHeaders();
      const res = await app.request('/api/files/raw?path=diagram.svg');
      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toBe('image/svg+xml');
      expect(res.headers.get('Content-Disposition')).toBeNull();
      const csp = res.headers.get('Content-Security-Policy');
      expect(csp).toContain('sandbox');
      expect(csp).toContain("default-src 'none'");
      expect(csp).not.toContain('script-src');
    });

    it('leaves other image types on the global Content-Security-Policy', async () => {
      await fs.writeFile(path.join(tmpDir, 'photo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const app = await buildAppWithSecurityHeaders();
      const res = await app.request('/api/files/raw?path=photo.png');
      expect(res.status).toBe(200);
      const csp = res.headers.get('Content-Security-Policy');
      expect(csp).toContain("default-src 'self'");
      expect(csp).not.toContain('sandbox');
    });

    it('does not add a route Content-Security-Policy to non-SVG raw files', async () => {
      await fs.writeFile(path.join(tmpDir, 'photo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      await fs.writeFile(path.join(tmpDir, 'doc.pdf'), '%PDF-1.4\n');
      const app = await buildApp();
      for (const file of ['photo.png', 'doc.pdf']) {
        const res = await app.request(`/api/files/raw?path=${file}`);
        expect(res.status).toBe(200);
        expect(res.headers.get('Content-Security-Policy')).toBeNull();
      }
    });

    it('serves video and audio with their media types and byte ranges', async () => {
      const app = await buildApp();
      const cases = [
        ['clip.mp4', 'video/mp4'],
        ['clip.webm', 'video/webm'],
        ['clip.mov', 'video/quicktime'],
        ['song.mp3', 'audio/mpeg'],
        ['memo.m4a', 'audio/mp4'],
        ['take.wav', 'audio/wav'],
      ] as const;
      for (const [file, mime] of cases) {
        await fs.writeFile(path.join(tmpDir, file), Buffer.from([1, 2, 3, 4]));
        const res = await app.request(`/api/files/raw?path=${file}`);
        expect(res.status).toBe(200);
        expect(res.headers.get('Content-Type')).toBe(mime);
        expect(res.headers.get('Accept-Ranges')).toBe('bytes');
        await res.body?.cancel();
      }
    });

    it('answers a seek with 206 and only the bytes asked for', async () => {
      await fs.writeFile(path.join(tmpDir, 'clip.mp4'), Buffer.from([10, 11, 12, 13, 14, 15]));
      const app = await buildApp();
      const res = await app.request('/api/files/raw?path=clip.mp4', { headers: { Range: 'bytes=2-4' } });
      expect(res.status).toBe(206);
      expect(res.headers.get('Content-Range')).toBe('bytes 2-4/6');
      expect(res.headers.get('Content-Length')).toBe('3');
      expect(Buffer.from(await res.arrayBuffer())).toEqual(Buffer.from([12, 13, 14]));
    });

    it('reads a range that ends past the file as running to the last byte', async () => {
      await fs.writeFile(path.join(tmpDir, 'song.mp3'), Buffer.from([1, 2, 3, 4]));
      const app = await buildApp();
      const res = await app.request('/api/files/raw?path=song.mp3', { headers: { Range: 'bytes=1-999' } });
      expect(res.status).toBe(206);
      expect(res.headers.get('Content-Range')).toBe('bytes 1-3/4');
      expect(Buffer.from(await res.arrayBuffer())).toEqual(Buffer.from([2, 3, 4]));
    });

    it('refuses a range that starts past the file', async () => {
      await fs.writeFile(path.join(tmpDir, 'song.mp3'), Buffer.from([1, 2, 3, 4]));
      const app = await buildApp();
      const res = await app.request('/api/files/raw?path=song.mp3', { headers: { Range: 'bytes=4-' } });
      expect(res.status).toBe(416);
      expect(res.headers.get('Content-Range')).toBe('bytes */4');
    });

    it('serves an empty media file as an empty body and refuses ranges on it', async () => {
      await fs.writeFile(path.join(tmpDir, 'silent.mp3'), '');
      const app = await buildApp();

      const whole = await app.request('/api/files/raw?path=silent.mp3');
      expect(whole.status).toBe(200);
      expect(whole.headers.get('Content-Length')).toBe('0');
      expect((await whole.arrayBuffer()).byteLength).toBe(0);

      for (const range of ['bytes=-1', 'bytes=0-']) {
        const res = await app.request('/api/files/raw?path=silent.mp3', { headers: { Range: range } });
        expect(res.status).toBe(416);
        expect(res.headers.get('Content-Range')).toBe('bytes */0');
      }
    });

    it('streams media larger than the image cap, which still holds for images', async () => {
      const elevenMb = 11 * 1_048_576;
      for (const file of ['long.mp4', 'huge.png']) {
        await fs.writeFile(path.join(tmpDir, file), '');
        await fs.truncate(path.join(tmpDir, file), elevenMb);
      }
      const app = await buildApp();

      const video = await app.request('/api/files/raw?path=long.mp4', { headers: { Range: 'bytes=0-1' } });
      expect(video.status).toBe(206);
      expect(video.headers.get('Content-Range')).toBe(`bytes 0-1/${elevenMb}`);
      await video.body?.cancel();

      const image = await app.request('/api/files/raw?path=huge.png');
      expect(image.status).toBe(413);
    });
  });
});
