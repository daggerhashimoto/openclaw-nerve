/**
 * PUT /api/workspace/:key with the version the caller read: nobody's text is written over quietly, on
 * this host or on the gateway, and a client that names no version saves as it always did.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const CHANGED = 'File was modified since you loaded it';
const DELETED = 'File was deleted since you loaded it';

interface Saved { ok: boolean; mtime?: number | null; error?: string; currentMtime?: number; remoteWorkspace?: boolean; content?: string }

describe('saving a workspace file over the version that was read', () => {
  let homeDir: string;
  let workspaceRoot: string;
  let soul: string;

  beforeEach(async () => {
    vi.resetModules();
    homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-save-test-'));
    workspaceRoot = path.join(homeDir, '.openclaw', 'workspace');
    soul = path.join(workspaceRoot, 'SOUL.md');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const mod of ['../lib/config.js', '../middleware/rate-limit.js', '../lib/gateway-rpc.js']) vi.doUnmock(mod);
    await fs.rm(homeDir, { recursive: true, force: true });
  });

  async function mount({ remote = false, gatewayFilesGet = vi.fn(), gatewayFilesSet = vi.fn() } = {}) {
    if (!remote) await fs.mkdir(workspaceRoot, { recursive: true });
    vi.doMock('../lib/config.js', () => ({
      config: {
        auth: false, port: 3000, host: '127.0.0.1', sslPort: 3443, home: homeDir,
        memoryPath: path.join(workspaceRoot, 'MEMORY.md'), memoryDir: path.join(workspaceRoot, 'memory'), workspaceRemote: remote,
      },
      SESSION_COOKIE_NAME: 'nerve_session_3000',
    }));
    vi.doMock('../middleware/rate-limit.js', () => ({
      rateLimitGeneral: vi.fn((_c: unknown, next: () => Promise<void>) => next()),
    }));
    vi.doMock('../lib/gateway-rpc.js', () => ({ gatewayFilesList: vi.fn(async () => []), gatewayFilesGet, gatewayFilesSet }));
    const app = new Hono();
    app.route('/', (await import('./workspace.js')).default);
    app.route('/', (await import('./file-browser.js')).default);
    return app;
  }

  async function save(app: Hono, content: string, expectedMtime?: number | null): Promise<{ status: number; body: Saved }> {
    const res = await app.request('/api/workspace/soul', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content, expectedMtime }),
    });
    return { status: res.status, body: await res.json() as Saved };
  }

  describe('on this host', () => {
    /** SOUL.md with a version of its own: two writes in the same millisecond would share one. */
    async function put(content: string, mtime: number): Promise<number> {
      await fs.writeFile(soul, content);
      await fs.utimes(soul, mtime / 1000, mtime / 1000);
      return mtime;
    }
    const mtimeOf = async (file: string) => Math.floor((await fs.stat(file)).mtimeMs);
    const V1 = 1_700_000_000_000;
    const V2 = 1_700_000_060_000;

    it('saves over the version that was read, and answers the new one', async () => {
      const app = await mount();
      await put('one', V1);
      const read = await (await app.request('/api/workspace/soul')).json() as Saved;
      expect(read.mtime).toBe(V1);

      const first = await save(app, 'two', read.mtime);
      expect(first).toEqual({ status: 200, body: { ok: true, mtime: await mtimeOf(soul) } });
      expect((await save(app, 'three', first.body.mtime)).status).toBe(200);
      expect(await fs.readFile(soul, 'utf8')).toBe('three');
    });

    it('keeps a version that somebody else wrote since', async () => {
      const app = await mount();
      await put('one', V1);
      await put('theirs', V2);
      expect(await save(app, 'mine', V1)).toEqual({ status: 409, body: { ok: false, error: CHANGED, currentMtime: V2 } });
      expect(await fs.readFile(soul, 'utf8')).toBe('theirs');
    });

    it('does not bring back a file that was deleted since', async () => {
      const app = await mount();
      expect(await save(app, 'mine', V1)).toEqual({ status: 409, body: { ok: false, error: DELETED } });
      await expect(fs.access(soul)).rejects.toThrow();
    });

    // null is what GET answers for a file that is not on this host yet
    it.each([0, null])('with %s makes a file where there was none, and keeps one made since', async (none) => {
      const app = await mount();
      expect(await save(app, 'mine', none)).toEqual({ status: 200, body: { ok: true, mtime: await mtimeOf(soul) } });

      await put('theirs', V1);
      expect(await save(app, 'mine again', none)).toEqual({ status: 409, body: { ok: false, error: CHANGED, currentMtime: V1 } });
      expect(await fs.readFile(soul, 'utf8')).toBe('theirs');
    });

    it('saves as before for an older client that names no version', async () => {
      const app = await mount();
      expect((await save(app, 'made')).status).toBe(200);
      await put('theirs', V1);
      expect(await save(app, 'mine')).toEqual({ status: 200, body: { ok: true, mtime: await mtimeOf(soul) } });
      expect(await fs.readFile(soul, 'utf8')).toBe('mine');
    });

    it.each([
      ['a changed file', V1],
      ['a new file', 0],
    ])('lets only one of two windows save at the same moment (%s)', async (_name, version) => {
      const app = await mount();
      if (version) await put('one', version);

      for (let round = 0; round < 20; round += 1) {
        const saves = await Promise.all([save(app, 'window A', version), save(app, 'window B', version)]);
        expect(saves.map(({ status }) => status).sort()).toEqual([200, 409]);
        expect(await fs.readFile(soul, 'utf8')).toBe(saves[0].status === 200 ? 'window A' : 'window B');
        if (version) await put('one', version);
        else await fs.rm(soul);
      }
    });

    it('lets only one save through when the other window saves the file from its tab', async () => {
      const app = await mount();
      for (let round = 0; round < 20; round += 1) {
        await put('one', V1);
        const [config, tab] = await Promise.all([
          save(app, 'from Config', V1),
          app.request('/api/files/write', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: 'SOUL.md', content: 'from the tab', expectedMtime: V1, source: 'local' }),
          }),
        ]);
        expect([config.status, tab.status].sort()).toEqual([200, 409]);
        expect(await fs.readFile(soul, 'utf8')).toBe(config.status === 200 ? 'from Config' : 'from the tab');
      }
    });

    it('saves nothing when the version cannot be checked', async () => {
      const app = await mount();
      // A link to itself fails for every user, root included
      await fs.symlink('SOUL.md', soul);
      expect(await save(app, 'mine', V1)).toEqual({ status: 500, body: { ok: false, error: 'Could not check the file before saving.' } });
    });

    it('goes on after a save that failed', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const app = await mount();
      await fs.symlink('SOUL.md', soul);
      expect(await save(app, 'mine')).toEqual({ status: 500, body: { ok: false, error: 'Failed to write file' } });
      await fs.rm(soul);
      expect((await save(app, 'mine', 0)).status).toBe(200);
    });
  });

  describe('on another machine', () => {
    const NAME = 'SOUL.md';
    type GatewayFile = { name: string; path: string; missing: boolean; size: number; updatedAtMs: number; content: string; hash: string };

    /** A gateway that keeps SOUL.md and refuses a write over another hash, as OpenClaw does. */
    function gateway(content: string | null, { acknowledgesTime = true } = {}) {
      let file: GatewayFile | null = null;
      let clock = 1000;
      const write = (text: string) => {
        clock += 1;
        file = { name: NAME, path: NAME, missing: false, size: text.length, updatedAtMs: clock, content: text, hash: `hash of ${text}` };
        return file;
      };
      if (content !== null) write(content);
      return {
        write,
        remove: () => { file = null; },
        content: () => file?.content ?? null,
        gatewayFilesGet: vi.fn(async (): Promise<GatewayFile | null> => file),
        gatewayFilesSet: vi.fn(async (_agent: string, _name: string, text: string, expectedHash?: string) => {
          if (expectedHash && expectedHash !== file?.hash) throw Object.assign(new Error('changed'), { fileConflict: true });
          const written = write(text);
          return acknowledgesTime ? written : { ...written, updatedAtMs: undefined };
        }),
      };
    }

    it('saves over the version that was read, names its hash, and answers the new version', async () => {
      const remote = gateway('one');
      const app = await mount({ remote: true, ...remote });
      const read = await (await app.request('/api/workspace/soul')).json() as Saved;
      expect(read.mtime).toBe(1001);

      expect(await save(app, 'two', read.mtime)).toEqual({ status: 200, body: { ok: true, remoteWorkspace: true, mtime: 1002 } });
      expect(remote.gatewayFilesSet).toHaveBeenCalledWith('main', NAME, 'two', 'hash of one');
      expect((await save(app, 'three', 1002)).status).toBe(200);
      expect(remote.content()).toBe('three');
      await expect(fs.access(workspaceRoot)).rejects.toThrow();
    });

    it('keeps a version that somebody else wrote since, and does not bring back a deleted file', async () => {
      const remote = gateway('one');
      const app = await mount({ remote: true, ...remote });
      remote.write('theirs');
      expect(await save(app, 'mine', 1001)).toEqual({ status: 409, body: { ok: false, error: CHANGED, currentMtime: 1002 } });
      remote.remove();
      expect(await save(app, 'mine', 1001)).toEqual({ status: 409, body: { ok: false, error: DELETED } });
      expect(remote.gatewayFilesSet).not.toHaveBeenCalled();
    });

    it.each([0, null])('with %s makes a file where there was none, and keeps one made since', async (none) => {
      const remote = gateway(null);
      const app = await mount({ remote: true, ...remote });
      expect(await save(app, 'mine', none)).toEqual({ status: 200, body: { ok: true, remoteWorkspace: true, mtime: 1001 } });
      expect(await save(app, 'mine again', none)).toEqual({ status: 409, body: { ok: false, error: CHANGED, currentMtime: 1001 } });
      expect(remote.content()).toBe('mine');
    });

    it('answers 409 when the file changes between the check and the save', async () => {
      const remote = gateway('one');
      const app = await mount({ remote: true, ...remote });
      const { gatewayFilesGet } = remote;
      const now = gatewayFilesGet.getMockImplementation()!;

      gatewayFilesGet.mockImplementationOnce(async () => {
        const read = await now();
        remote.write('theirs');
        return read;
      });
      expect(await save(app, 'mine', 1001)).toEqual({ status: 409, body: { ok: false, error: CHANGED, currentMtime: 1002 } });
      expect(remote.content()).toBe('theirs');

      gatewayFilesGet.mockImplementationOnce(async () => {
        const read = await now();
        remote.remove();
        return read;
      });
      expect(await save(app, 'mine', 1002)).toEqual({ status: 409, body: { ok: false, error: DELETED } });

      // The refusal stands when the new version cannot be asked for
      remote.write('theirs again');
      gatewayFilesGet
        .mockImplementationOnce(async () => ({ ...(await now())!, hash: 'hash of an older text' }))
        .mockRejectedValueOnce(new Error('timeout'));
      expect(await save(app, 'mine', 1003)).toEqual({ status: 409, body: { ok: false, error: CHANGED } });
    });

    it('saves as before for an older client that names no version', async () => {
      const remote = gateway('theirs');
      const app = await mount({ remote: true, ...remote });
      expect(await save(app, 'mine')).toEqual({ status: 200, body: { ok: true, remoteWorkspace: true, mtime: 1002 } });
      expect(remote.gatewayFilesGet).not.toHaveBeenCalled();
      expect(remote.gatewayFilesSet).toHaveBeenCalledWith('main', NAME, 'mine');
    });

    it('reads the new version when the gateway acknowledges a save without its time', async () => {
      const remote = gateway('one', { acknowledgesTime: false });
      const app = await mount({ remote: true, ...remote });
      expect((await save(app, 'two', 1001)).body).toEqual({ ok: true, remoteWorkspace: true, mtime: 1002 });

      // Somebody else wrote right after: their version is not the version of this text
      const set = remote.gatewayFilesSet.getMockImplementation()!;
      remote.gatewayFilesSet.mockImplementationOnce(async (...args) => {
        const written = await set(...args);
        remote.write('theirs');
        return written;
      });
      const saved = await save(app, 'three', 1002);
      expect(saved).toEqual({ status: 200, body: { ok: true, remoteWorkspace: true, mtime: null } });
      expect((await save(app, 'four', saved.body.mtime)).status).toBe(409);
      expect(remote.content()).toBe('theirs');
    });

    it('answers the text the gateway stored when it writes a file in its own form', async () => {
      const remote = gateway('one');
      const app = await mount({ remote: true, ...remote });
      remote.gatewayFilesSet.mockImplementationOnce(async () => remote.write('two, in its own form'));
      expect(await save(app, 'two', 1001)).toEqual({
        status: 200, body: { ok: true, remoteWorkspace: true, mtime: 1002, content: 'two, in its own form' },
      });
    });

    it('saves nothing, and says so, on a gateway that lacks a method', async () => {
      const absent = (method: string) => Object.assign(new Error(`unknown method: ${method}`), { gatewayUnsupported: method });
      const unsupported = (missing: string) => ({
        remoteWorkspace: true, ok: false, code: 'gateway_unsupported', error: 'Not available on this gateway.', missing,
      });

      const remote = gateway('one');
      const app = await mount({ remote: true, ...remote });
      remote.gatewayFilesGet.mockRejectedValueOnce(absent('agents.files.get'));
      expect(await save(app, 'mine', 1001)).toEqual({ status: 501, body: unsupported('agents.files.get') });
      expect(remote.gatewayFilesSet).not.toHaveBeenCalled();

      remote.gatewayFilesSet.mockRejectedValue(absent('agents.files.set'));
      expect(await save(app, 'mine', 1001)).toEqual({ status: 501, body: unsupported('agents.files.set') });
      expect(await save(app, 'mine')).toEqual({ status: 501, body: unsupported('agents.files.set') });
      expect(remote.content()).toBe('one');
    });

    it('saves nothing when the version cannot be read', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const remote = gateway('one');
      const app = await mount({ remote: true, ...remote });
      remote.gatewayFilesGet.mockRejectedValueOnce(new Error('timeout'));
      expect(await save(app, 'mine', 1001)).toEqual({ status: 500, body: { ok: false, error: 'Failed to write file' } });
      expect(remote.gatewayFilesSet).not.toHaveBeenCalled();
    });
  });
});
