import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { resolveAgentWorkspace } from './agent-workspace.js';
import { config } from './config.js';
import { getWorkspaceRoot } from './file-utils.js';
import { inboundMediaDir } from './inbound-media.js';
import { resolveOpenClawConfigPath, resolveOpenClawStateDir } from './openclaw-config.js';
import { getPushDir } from './push/paths.js';

it('resolves server state inside the temporary test home before any fixture overrides', () => {
  const home = homedir();
  expect(path.dirname(home)).toBe(path.resolve(tmpdir()));
  expect(path.basename(home)).toMatch(/^nerve-test-home-/);
  expect(config.home).toBe(home);

  const state = path.join(home, '.openclaw');
  expect(resolveOpenClawStateDir()).toBe(state);
  expect(resolveOpenClawConfigPath()).toBe(path.join(state, 'openclaw.json'));
  expect(resolveAgentWorkspace('research').workspaceRoot).toBe(path.join(state, 'workspace-research'));
  expect(getWorkspaceRoot()).toBe(path.join(state, 'workspace'));
  expect(config.memoryPath).toBe(path.join(state, 'workspace', 'MEMORY.md'));
  expect(config.memoryDir).toBe(path.join(state, 'workspace', 'memory'));
  expect(config.sessionsDir).toBe(path.join(state, 'agents', 'main', 'sessions'));
  expect(inboundMediaDir()).toBe(path.join(state, 'media', 'inbound'));
  expect(getPushDir()).toBe(path.join(home, '.nerve', 'push'));
  expect(process.env.HERMES_SIDECAR_HERMES_HOME).toBeUndefined();
  expect(process.env.HERMES_SIDECAR_STATE_DIR).toBeUndefined();
  expect(process.env.HERMES_SIDECAR_FRAME_LOG).toBeUndefined();
});

it('restores the isolated baseline when a fixture removes its environment stubs', () => {
  const home = homedir();
  const override = path.join(home, 'fixture');
  vi.stubEnv('OPENCLAW_STATE_DIR', override);
  try {
    expect(resolveOpenClawStateDir()).toBe(override);
  } finally {
    vi.unstubAllEnvs();
  }
  expect(resolveOpenClawStateDir()).toBe(path.join(home, '.openclaw'));
});
