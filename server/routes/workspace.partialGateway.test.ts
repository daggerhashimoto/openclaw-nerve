/**
 * Workspace files on a gateway that lists only some methods: a read that cannot happen answers 200
 * with the typed body, and a file read through the gateway says `readOnly` only when its save cannot
 * happen (the workspace is not on this host and the gateway lists no agents.files.set).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

describe('workspace routes on a partial gateway', () => {
  let homeDir: string;
  let workspaceRoot: string;

  beforeEach(async () => {
    vi.resetModules();
    homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-partial-test-'));
    workspaceRoot = path.join(homeDir, '.openclaw', 'workspace');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.doUnmock('../lib/gateway-rpc.js');
    await fs.rm(homeDir, { recursive: true, force: true });
  });

  async function mount(lacking: string[] | null, { localWorkspace = false } = {}) {
    if (localWorkspace) await fs.mkdir(workspaceRoot, { recursive: true });
    vi.doMock('../lib/config.js', () => ({
      config: {
        auth: false, port: 3000, host: '127.0.0.1', sslPort: 3443, home: homeDir,
        memoryPath: path.join(workspaceRoot, 'MEMORY.md'), memoryDir: path.join(workspaceRoot, 'memory'), workspaceRemote: false,
      },
      SESSION_COOKIE_NAME: 'nerve_session_3000',
    }));
    vi.doMock('../middleware/rate-limit.js', () => ({
      rateLimitGeneral: vi.fn((_c: unknown, next: () => Promise<void>) => next()),
    }));
    vi.doMock('../lib/gateway-rpc.js', () => ({
      gatewayFilesList: vi.fn(async () => []),
      gatewayFilesGet: vi.fn(async (_agent: string, name: string) => ({ name, path: name, missing: false, size: 4, updatedAtMs: 1, content: 'soul' })),
      gatewayFilesSet: vi.fn(async () => {}),
    }));
    const detect = await import('../lib/workspace-detect.js');
    detect.clearWorkspaceDetectCache();
    const support = await import('../lib/gateway-support.js');
    support.setGatewayMethodProbe(lacking ? { known: (m) => lacking.includes(m), afterConnect: async (m) => lacking.includes(m) } : null);
    const mod = await import('./workspace.js');
    const app = new Hono();
    app.route('/', mod.default);
    return app;
  }

  it('answers a read it cannot make with the typed body and 200', async () => {
    const app = await mount(['agents.files.get', 'agents.files.set']);
    const res = await app.request('/api/workspace/soul');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      remoteWorkspace: true, ok: false, code: 'gateway_unsupported', error: 'Not available on this gateway.', missing: 'agents.files.get',
    });
  });

  it('marks a file read through a gateway that takes no writes readOnly', async () => {
    const app = await mount(['agents.files.set']);
    const res = await app.request('/api/workspace/soul');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, content: 'soul', mtime: 1, remoteWorkspace: true, readOnly: true });
  });

  it('does not when the save goes to this host (a local workspace missing the file)', async () => {
    const app = await mount(['agents.files.set'], { localWorkspace: true });
    const res = await app.request('/api/workspace/soul');
    // No version either: the text is the gateway's, and this host has no such file yet
    expect(await res.json()).toEqual({ ok: true, content: 'soul', mtime: null, remoteWorkspace: true });
  });

  it('answers as before when nothing is known', async () => {
    const app = await mount(null);
    const res = await app.request('/api/workspace/soul');
    expect(await res.json()).toEqual({ ok: true, content: 'soul', mtime: 1, remoteWorkspace: true });
  });

  it('still offers to create a missing local file if the gateway cannot supply a template', async () => {
    const app = await mount(null, { localWorkspace: true });
    const { gatewayFilesGet } = await import('../lib/gateway-rpc.js');
    vi.mocked(gatewayFilesGet).mockRejectedValueOnce(new Error('Gateway unavailable'));
    const res = await app.request('/api/workspace/soul');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ ok: false, error: 'File not found' });
  });
});
