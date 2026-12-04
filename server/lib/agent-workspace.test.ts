import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

describe('agent-workspace', () => {
  let homeDir: string;
  let memoryPath: string;

  beforeEach(async () => {
    vi.resetModules();
    homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-workspace-test-'));
    memoryPath = path.join(homeDir, '.openclaw', 'workspace', 'MEMORY.md');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(homeDir, { recursive: true, force: true });
  });

  async function loadModule() {
    vi.doMock('./config.js', () => ({
      config: {
        home: homeDir,
        memoryPath,
      },
    }));

    return import('./agent-workspace.js');
  }

  it('resolves main to the default workspace root', async () => {
    const { resolveAgentWorkspace } = await loadModule();

    expect(resolveAgentWorkspace()).toEqual({
      agentId: 'main',
      workspaceRoot: path.dirname(memoryPath),
      memoryPath,
      memoryDir: path.join(path.dirname(memoryPath), 'memory'),
    });

    expect(resolveAgentWorkspace('   ')).toEqual({
      agentId: 'main',
      workspaceRoot: path.dirname(memoryPath),
      memoryPath,
      memoryDir: path.join(path.dirname(memoryPath), 'memory'),
    });
  });

  it('falls back to a per-agent workspace for non-main agents', async () => {
    const { resolveAgentWorkspace } = await loadModule();

    expect(resolveAgentWorkspace('research')).toEqual({
      agentId: 'research',
      workspaceRoot: path.join(homeDir, '.openclaw', 'workspace-research'),
      memoryPath: path.join(homeDir, '.openclaw', 'workspace-research', 'MEMORY.md'),
      memoryDir: path.join(homeDir, '.openclaw', 'workspace-research', 'memory'),
    });
  });

  it('prefers explicitly configured agent workspaces from openclaw.json', async () => {
    const configDir = path.join(homeDir, '.openclaw');
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(path.join(configDir, 'openclaw.json'), JSON.stringify({
      agents: {
        defaults: { workspace: '/managed/workspaces' },
        list: [
          { id: 'research', workspace: '/vaults/research' },
        ],
      },
    }, null, 2));

    const { resolveAgentWorkspace } = await loadModule();

    expect(resolveAgentWorkspace('research')).toEqual({
      agentId: 'research',
      workspaceRoot: '/vaults/research',
      memoryPath: '/vaults/research/MEMORY.md',
      memoryDir: '/vaults/research/memory',
    });
  });

  it('reads agent workspaces from agents.entries, the roster OpenClaw writes now', async () => {
    const configDir = path.join(homeDir, '.openclaw');
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(path.join(configDir, 'openclaw.json'), JSON.stringify({
      agents: {
        defaults: { workspace: '/managed/workspaces' },
        ownership: 'explicit',
        entries: {
          research: { name: 'Research', workspace: '/vaults/research' },
        },
      },
    }, null, 2));

    const { resolveAgentWorkspace } = await loadModule();

    expect(resolveAgentWorkspace('research')).toEqual({
      agentId: 'research',
      workspaceRoot: '/vaults/research',
      memoryPath: '/vaults/research/MEMORY.md',
      memoryDir: '/vaults/research/memory',
    });
  });

  it('reads agents.entries instead of agents.list when a config has both, keyed by the entry key', async () => {
    const configDir = path.join(homeDir, '.openclaw');
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(path.join(configDir, 'openclaw.json'), JSON.stringify({
      agents: {
        entries: {
          research: { id: 'other', workspace: '/vaults/from-entries' },
        },
        list: [
          { id: 'research', workspace: '/vaults/from-list' },
        ],
      },
    }, null, 2));

    const { resolveAgentWorkspace } = await loadModule();

    expect(resolveAgentWorkspace('research').workspaceRoot).toBe('/vaults/from-entries');
    expect(resolveAgentWorkspace('other').workspaceRoot)
      .toBe(path.join(homeDir, '.openclaw', 'workspace-other'));
  });

  it('lists the workspaces configured in agents.entries for the file watcher', async () => {
    const configDir = path.join(homeDir, '.openclaw');
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(path.join(configDir, 'openclaw.json'), JSON.stringify({
      agents: {
        entries: {
          main: { workspace: '~/.openclaw/workspace' },
          research: { workspace: '~/.openclaw/workspace-research' },
          scratch: { name: 'No workspace of its own' },
        },
      },
    }, null, 2));

    await loadModule();
    const { listConfiguredAgentWorkspaces } = await import('./openclaw-config.js');

    expect(listConfiguredAgentWorkspaces()).toEqual([
      { agentId: 'main', workspaceRoot: path.join(homeDir, '.openclaw', 'workspace') },
      { agentId: 'research', workspaceRoot: path.join(homeDir, '.openclaw', 'workspace-research') },
    ]);
  });

  it('falls back to a workspace in the OpenClaw state directory when nothing else is configured', async () => {
    const stateDir = path.join(homeDir, 'openclaw-state');
    vi.stubEnv('OPENCLAW_STATE_DIR', stateDir);

    const { resolveAgentWorkspace } = await loadModule();

    expect(resolveAgentWorkspace('research').workspaceRoot).toBe(path.join(stateDir, 'workspace-research'));
  });

  it('uses agents.defaults.workspace for new non-main agents when configured', async () => {
    const configDir = path.join(homeDir, '.openclaw');
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(path.join(configDir, 'openclaw.json'), JSON.stringify({
      agents: {
        defaults: { workspace: '/managed/workspaces' },
      },
    }, null, 2));

    const { resolveAgentWorkspace } = await loadModule();

    expect(resolveAgentWorkspace('research')).toEqual({
      agentId: 'research',
      workspaceRoot: '/managed/workspaces/research',
      memoryPath: '/managed/workspaces/research/MEMORY.md',
      memoryDir: '/managed/workspaces/research/memory',
    });
  });

  it('returns workspaceRoot, memoryPath, and memoryDir together', async () => {
    const { resolveAgentWorkspace } = await loadModule();

    const workspace = resolveAgentWorkspace('research');

    expect(workspace.workspaceRoot).toBe(path.join(homeDir, '.openclaw', 'workspace-research'));
    expect(workspace.memoryPath).toBe(path.join(workspace.workspaceRoot, 'MEMORY.md'));
    expect(workspace.memoryDir).toBe(path.join(workspace.workspaceRoot, 'memory'));
  });

  it('rejects invalid agent ids', async () => {
    const { resolveAgentWorkspace } = await loadModule();

    expect(() => resolveAgentWorkspace('../oops')).toThrow(/agent id/i);
    expect(() => resolveAgentWorkspace('bad/name')).toThrow(/agent id/i);
    expect(() => resolveAgentWorkspace('two words')).toThrow(/agent id/i);
    expect(() => resolveAgentWorkspace('a/b')).toThrow(/agent id/i);
    expect(() => resolveAgentWorkspace('code_reviewer/../x')).toThrow(/agent id/i);
    expect(() => resolveAgentWorkspace('_agent')).toThrow(/agent id/i);
    expect(() => resolveAgentWorkspace('a'.repeat(65))).toThrow(/agent id/i);
  });

  it('accepts every agent id OpenClaw accepts, underscores included', async () => {
    const { resolveAgentWorkspace } = await loadModule();

    expect(resolveAgentWorkspace('code_reviewer')).toEqual({
      agentId: 'code_reviewer',
      workspaceRoot: path.join(homeDir, '.openclaw', 'workspace-code_reviewer'),
      memoryPath: path.join(homeDir, '.openclaw', 'workspace-code_reviewer', 'MEMORY.md'),
      memoryDir: path.join(homeDir, '.openclaw', 'workspace-code_reviewer', 'memory'),
    });
    expect(resolveAgentWorkspace('a_b-c_').agentId).toBe('a_b-c_');
    expect(resolveAgentWorkspace('a'.repeat(64)).agentId).toBe('a'.repeat(64));
  });
});
