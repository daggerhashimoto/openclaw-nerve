import { describe, expect, it } from 'vitest';
import {
  getListedWorkspaceAgentId,
  getWorkspaceAgentId,
  getWorkspaceRootSessionKey,
  getWorkspaceStorageKey,
} from './workspaceScope';

describe('workspaceScope', () => {
  it('uses the top-level agent for a root session', () => {
    expect(getWorkspaceAgentId('agent:test:main')).toBe('test');
    expect(getWorkspaceRootSessionKey('agent:test:main')).toBe('agent:test:main');
  });

  it('uses the owning top-level agent for a subagent session', () => {
    expect(getWorkspaceAgentId('agent:test:subagent:abc')).toBe('test');
    expect(getWorkspaceRootSessionKey('agent:test:subagent:abc')).toBe('agent:test:main');
  });

  it('uses the owning top-level agent for a cron run session', () => {
    expect(getWorkspaceAgentId('agent:test:cron:daily:run:xyz')).toBe('test');
    expect(getWorkspaceRootSessionKey('agent:test:cron:daily:run:xyz')).toBe('agent:test:main');
  });

  it('uses the owning agent for direct message sessions', () => {
    expect(getWorkspaceAgentId('agent:test:telegram:direct:123')).toBe('test');
    expect(getWorkspaceRootSessionKey('agent:test:telegram:direct:123')).toBe('agent:test:main');
  });

  it('does not invent a workspace for a pending or unscoped key', () => {
    for (const key of ['', 'weird-session-key']) {
      expect(getWorkspaceAgentId(key)).toBe('');
      expect(getWorkspaceRootSessionKey(key)).toBe('');
    }
  });

  it('requires evidence for the agent even when the chat has a synthetic key', () => {
    expect(getListedWorkspaceAgentId('agent:main:main', [])).toBe('');
    expect(getListedWorkspaceAgentId('agent:main:main', [{ key: 'agent:ops:main' }], 'agent:ops:main')).toBe('');
    expect(getListedWorkspaceAgentId('agent:ops:custom', [], 'agent:ops:custom')).toBe('ops');
    expect(getListedWorkspaceAgentId('agent:ops:subagent:new', [{ key: 'agent:ops:main' }])).toBe('ops');
  });

  it('namespaces storage keys per agent', () => {
    expect(getWorkspaceStorageKey('open-files', 'test')).toBe('nerve:workspace:test:open-files');
  });
});
