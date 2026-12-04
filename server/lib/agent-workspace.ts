import path from 'node:path';
import { config } from './config.js';
import { buildDefaultAgentWorkspacePath, getConfiguredAgentWorkspace } from './openclaw-config.js';

export interface AgentWorkspace {
  agentId: string;
  workspaceRoot: string;
  memoryPath: string;
  memoryDir: string;
}

/**
 * An agent id as OpenClaw accepts it (`[a-z0-9][a-z0-9_-]{0,63}`). Lower case only: the gateway's
 * ids are lower case, and a folder is named after the id as given. `.` and `/` stay out, so an id
 * cannot leave its folder.
 */
const AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export class InvalidAgentIdError extends Error {
  constructor(agentId: string) {
    super(`Invalid agent id: ${agentId}`);
    this.name = 'InvalidAgentIdError';
  }
}

export function normalizeAgentId(agentId?: string): string {
  const normalized = (agentId || '').trim();
  if (!normalized) return 'main';
  if (normalized === 'main') return 'main';
  if (!AGENT_ID_PATTERN.test(normalized)) {
    throw new InvalidAgentIdError(normalized);
  }
  return normalized;
}

export function resolveAgentWorkspace(agentId?: string): AgentWorkspace {
  const normalizedAgentId = normalizeAgentId(agentId);

  if (normalizedAgentId === 'main') {
    const workspaceRoot = path.dirname(config.memoryPath);
    return {
      agentId: 'main',
      workspaceRoot,
      memoryPath: config.memoryPath,
      memoryDir: config.memoryDir || path.join(workspaceRoot, 'memory'),
    };
  }

  const workspaceRoot = getConfiguredAgentWorkspace(normalizedAgentId)
    || buildDefaultAgentWorkspacePath(normalizedAgentId);
  return {
    agentId: normalizedAgentId,
    workspaceRoot,
    memoryPath: path.join(workspaceRoot, 'MEMORY.md'),
    memoryDir: path.join(workspaceRoot, 'memory'),
  };
}
