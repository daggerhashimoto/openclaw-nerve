/** Tests for session tree building logic. */
import { describe, it, expect } from 'vitest';
import { buildAgentSidebarTree, buildSessionTree, flattenTree, getSessionType, isAgentSidebarRootSessionKey } from './sessionTree';
import type { Session } from '@/types';

function session(key: string, extra: Partial<Session> = {}): Session {
  return { sessionKey: key, ...extra };
}

describe('getSessionType', () => {
  it('classifies main sessions', () => {
    expect(getSessionType('agent:main:main')).toBe('main');
  });

  it('classifies subagent sessions', () => {
    expect(getSessionType('agent:main:subagent:abc123')).toBe('subagent');
  });

  it('classifies cron sessions', () => {
    expect(getSessionType('agent:main:cron:daily-check')).toBe('cron');
  });

  it('classifies cron-run sessions', () => {
    expect(getSessionType('agent:main:cron:daily:run:xyz789')).toBe('cron-run');
  });
});

describe('buildSessionTree', () => {
  it('returns empty array for empty input', () => {
    expect(buildSessionTree([])).toEqual([]);
  });

  it('builds single root node', () => {
    const sessions = [session('agent:main:main')];
    const tree = buildSessionTree(sessions);
    expect(tree).toHaveLength(1);
    expect(tree[0].key).toBe('agent:main:main');
    expect(tree[0].depth).toBe(0);
    expect(tree[0].children).toEqual([]);
  });

  it('nests subagent under main', () => {
    const sessions = [
      session('agent:main:main'),
      session('agent:main:subagent:abc'),
    ];
    const tree = buildSessionTree(sessions);
    expect(tree).toHaveLength(1);
    expect(tree[0].children).toHaveLength(1);
    expect(tree[0].children[0].key).toBe('agent:main:subagent:abc');
    expect(tree[0].children[0].depth).toBe(1);
  });

  it('nests cron under main', () => {
    const sessions = [
      session('agent:main:main'),
      session('agent:main:cron:daily'),
    ];
    const tree = buildSessionTree(sessions);
    expect(tree[0].children).toHaveLength(1);
    expect(tree[0].children[0].key).toBe('agent:main:cron:daily');
  });

  it('nests cron-run under cron', () => {
    const sessions = [
      session('agent:main:main'),
      session('agent:main:cron:daily'),
      session('agent:main:cron:daily:run:xyz'),
    ];
    const tree = buildSessionTree(sessions);
    const cron = tree[0].children[0];
    expect(cron.children).toHaveLength(1);
    expect(cron.children[0].key).toBe('agent:main:cron:daily:run:xyz');
    expect(cron.children[0].depth).toBe(2);
  });

  it('sorts subagents before crons', () => {
    const sessions = [
      session('agent:main:main'),
      session('agent:main:cron:zzz'),
      session('agent:main:subagent:aaa'),
    ];
    const tree = buildSessionTree(sessions);
    expect(tree[0].children[0].key).toBe('agent:main:subagent:aaa');
    expect(tree[0].children[1].key).toBe('agent:main:cron:zzz');
  });

  it('uses explicit parentId when provided', () => {
    const sessions = [
      session('agent:main:main'),
      session('agent:main:subagent:child', { parentId: 'agent:main:main' }),
    ];
    const tree = buildSessionTree(sessions);
    expect(tree[0].children).toHaveLength(1);
    expect(tree[0].children[0].key).toBe('agent:main:subagent:child');
  });

  it('falls back to inferred parent when parentId is stale', () => {
    const sessions = [
      session('agent:reviewer:main'),
      session('agent:reviewer:subagent:child', { parentId: 'agent:missing:main' }),
    ];
    const tree = buildSessionTree(sessions);
    expect(tree).toHaveLength(1);
    expect(tree[0].key).toBe('agent:reviewer:main');
    expect(tree[0].children).toHaveLength(1);
    expect(tree[0].children[0].key).toBe('agent:reviewer:subagent:child');
  });

  it('orphans sessions whose parent is not in the list', () => {
    const sessions = [
      session('agent:main:subagent:orphan', { parentId: 'agent:other:main' }),
    ];
    const tree = buildSessionTree(sessions);
    // Orphan should appear at root level
    expect(tree).toHaveLength(1);
    expect(tree[0].key).toBe('agent:main:subagent:orphan');
  });

  it('builds multiple top-level roots with their own children', () => {
    const sessions = [
      session('agent:main:main'),
      session('agent:reviewer:main'),
      session('agent:main:subagent:a'),
      session('agent:reviewer:subagent:b'),
    ];
    const tree = buildSessionTree(sessions);

    expect(tree).toHaveLength(2);
    expect(tree[0].key).toBe('agent:main:main');
    expect(tree[1].key).toBe('agent:reviewer:main');
    expect(tree[0].children[0].key).toBe('agent:main:subagent:a');
    expect(tree[1].children[0].key).toBe('agent:reviewer:subagent:b');
  });

  it('sorts cron-runs by most recent first', () => {
    const sessions = [
      session('agent:main:main'),
      session('agent:main:cron:job1'),
      session('agent:main:cron:job1:run:old', { lastActivity: '2026-01-01T00:00:00Z' }),
      session('agent:main:cron:job1:run:new', { lastActivity: '2026-02-26T00:00:00Z' }),
    ];
    const tree = buildSessionTree(sessions);
    const runs = tree[0].children[0].children;
    expect(runs[0].key).toBe('agent:main:cron:job1:run:new');
    expect(runs[1].key).toBe('agent:main:cron:job1:run:old');
  });
});

describe('buildAgentSidebarTree', () => {
  it('recognizes only real top-level agent roots as sidebar roots', () => {
    expect(isAgentSidebarRootSessionKey('agent:main:main')).toBe(true);
    expect(isAgentSidebarRootSessionKey('agent:codex:main')).toBe(true);
    expect(isAgentSidebarRootSessionKey('agent:main:subagent:abc123')).toBe(false);
    expect(isAgentSidebarRootSessionKey('discord:123')).toBe(false);
    expect(isAgentSidebarRootSessionKey('agent:main:cron:nightly')).toBe(false);
  });

  it('keeps valid agent roots and descendants, but hides unrelated root sessions', () => {
    const sessions = [
      session('agent:main:main', { label: 'Main' }),
      session('agent:main:subagent:abc123', { label: 'Worker' }),
      session('agent:main:cron:nightly', { label: 'Nightly' }),
      session('agent:main:cron:nightly:run:run123', { label: 'Run 123' }),
      session('discord:sean', { label: 'Discord Root' }),
      session('whatsapp:sean', { label: 'WhatsApp Root' }),
      session('contact:telegram:foo', { label: 'Telegram Root' }),
    ];

    const tree = buildAgentSidebarTree(sessions);
    // Cron rows start collapsed by default; expanding reveals their run children.
    expect(flattenTree(tree, {}).map((node) => node.key)).toEqual([
      'agent:main:main',
      'agent:main:subagent:abc123',
      'agent:main:cron:nightly',
    ]);
    const flat = flattenTree(tree, { 'agent:main:cron:nightly': true });
    expect(flat.map((node) => node.key)).toEqual([
      'agent:main:main',
      'agent:main:subagent:abc123',
      'agent:main:cron:nightly',
      'agent:main:cron:nightly:run:run123',
    ]);
  });

  it('hides orphan chains that have no agent root affinity at all', () => {
    const sessions = [
      session('custom-orphan-root', { label: 'Orphan Root' }),
      session('custom-orphan-child', {
        parentSessionKey: 'custom-orphan-root',
        label: 'Orphan Child',
      }),
      session('discord:sean'),
    ];

    const tree = buildAgentSidebarTree(sessions);
    const flat = flattenTree(tree, {});
    expect(flat.map((node) => node.key)).toEqual([]);
  });

  it('surfaces orphan descendants with inferable agent roots when cleanup removed the root row', () => {
    const sessions = [
      session('agent:main:telegram:direct:123', { displayName: 'Telegram DM' }),
      session('agent:reviewer:subagent:abc123', { label: 'Worker' }),
      session('discord:sean', { label: 'Discord Root' }),
    ];

    const tree = buildAgentSidebarTree(sessions);
    const flat = flattenTree(tree, {});
    expect(flat.map((node) => node.key)).toEqual([
      'agent:main:telegram:direct:123',
      'agent:reviewer:subagent:abc123',
    ]);
  });

  it('supports explicit parentId chains while still filtering out unrelated roots', () => {
    const sessions = [
      session('agent:main:main', { label: 'Main' }),
      session('custom-subagent-key', {
        parentId: 'agent:main:main',
        label: 'Explicit Child',
      }),
      session('custom-cron-run-key', {
        parentId: 'custom-cron-key',
        label: 'Explicit Run',
      }),
      session('custom-cron-key', {
        parentId: 'agent:main:main',
        label: 'Explicit Cron',
      }),
      session('discord:sean', { label: 'Discord Root' }),
    ];

    const tree = buildAgentSidebarTree(sessions);
    const flat = flattenTree(tree, {});
    expect(flat.map((node) => node.key)).toEqual([
      'agent:main:main',
      'custom-subagent-key',
      'custom-cron-key',
      'custom-cron-run-key',
    ]);
  });

  it('supports explicit parentSessionKey chains even when cleanup removed the agent root row', () => {
    const sessions = [
      session('custom-cron-key', {
        parentSessionKey: 'agent:main:main',
        label: 'Explicit Cron',
      }),
      session('custom-cron-run-key', {
        parentSessionKey: 'custom-cron-key',
        label: 'Explicit Run',
      }),
      session('discord:sean', { label: 'Discord Root' }),
    ];

    const tree = buildAgentSidebarTree(sessions);
    const flat = flattenTree(tree, {});
    expect(flat.map((node) => node.key)).toEqual([
      'custom-cron-key',
      'custom-cron-run-key',
    ]);
  });

  it('falls back to parentId when parentSessionKey is stale and still keeps the orphan chain visible', () => {
    const sessions = [
      session('custom-cron-key', {
        parentSessionKey: 'stale-parent-key',
        parentId: ' agent:main:main ',
        label: 'Explicit Cron',
      }),
      session('custom-cron-run-key', {
        parentSessionKey: 'custom-cron-key',
        label: 'Explicit Run',
      }),
      session('discord:sean', { label: 'Discord Root' }),
    ];

    const tree = buildAgentSidebarTree(sessions);
    const flat = flattenTree(tree, {});
    expect(flat.map((node) => node.key)).toEqual([
      'custom-cron-key',
      'custom-cron-run-key',
    ]);
  });

  it('nests direct, channel, and group delivery sessions under their agent root', () => {
    const sessions = [
      session('agent:reviewer:main', { label: 'Reviewer' }),
      session('agent:reviewer:telegram:direct:123', { displayName: 'Telegram DM' }),
      session('agent:reviewer:discord:channel:456', { displayName: 'Discord #general' }),
      session('agent:reviewer:telegram:group:789', { displayName: 'Telegram Ops Group' }),
      session('agent:reviewer:subagent:abc123', { label: 'Worker' }),
    ];

    const tree = buildAgentSidebarTree(sessions);
    expect(tree).toHaveLength(1);
    expect(tree[0].key).toBe('agent:reviewer:main');

    const childKeys = tree[0].children.map((c) => c.key);
    expect(childKeys).toContain('agent:reviewer:subagent:abc123');
    expect(childKeys).toContain('agent:reviewer:telegram:direct:123');
    expect(childKeys).toContain('agent:reviewer:discord:channel:456');
    expect(childKeys).toContain('agent:reviewer:telegram:group:789');
  });

  it('sorts cron runs newest-first using updatedAt with fallback to lastActivity', () => {
    const sessions = [
      session('agent:main:main', { label: 'Main' }),
      session('agent:main:cron:daily', { label: 'Daily' }),
      session('agent:main:cron:daily:run:older', { updatedAt: 1_000 }),
      session('agent:main:cron:daily:run:newest', { updatedAt: 3_000 }),
      session('agent:main:cron:daily:run:middle', { lastActivity: 2_000 }),
    ];

    const tree = buildAgentSidebarTree(sessions);
    const cronNode = tree[0].children.find((node) => node.key === 'agent:main:cron:daily');
    expect(cronNode?.children.map((node) => node.key)).toEqual([
      'agent:main:cron:daily:run:newest',
      'agent:main:cron:daily:run:middle',
      'agent:main:cron:daily:run:older',
    ]);
  });

  it('preserves multiple valid top-level agent roots', () => {
    const sessions = [
      session('agent:main:main', { label: 'Main' }),
      session('agent:codex:main', { label: 'Codex' }),
      session('agent:codex:subagent:abc123', { label: 'Codex Child' }),
      session('discord:sean', { label: 'Discord Root' }),
    ];

    const tree = buildAgentSidebarTree(sessions);
    const flat = flattenTree(tree, {});
    expect(flat.map((node) => node.key)).toEqual([
      'agent:main:main',
      'agent:codex:main',
      'agent:codex:subagent:abc123',
    ]);
  });
});

describe('flattenTree', () => {
  it('flattens expanded tree in order', () => {
    const sessions = [
      session('agent:main:main'),
      session('agent:main:subagent:a'),
      session('agent:main:cron:b'),
    ];
    const tree = buildSessionTree(sessions);
    const flat = flattenTree(tree, {});
    expect(flat.map(n => n.key)).toEqual([
      'agent:main:main',
      'agent:main:subagent:a',
      'agent:main:cron:b',
    ]);
  });

  it('respects collapsed state', () => {
    const sessions = [
      session('agent:main:main'),
      session('agent:main:subagent:a'),
      session('agent:main:cron:b'),
    ];
    const tree = buildSessionTree(sessions);
    const flat = flattenTree(tree, { 'agent:main:main': false });
    // Collapsed root — only root visible
    expect(flat.map(n => n.key)).toEqual(['agent:main:main']);
  });
});
