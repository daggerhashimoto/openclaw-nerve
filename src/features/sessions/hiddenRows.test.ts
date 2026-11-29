import { describe, expect, it } from 'vitest';
import type { Session } from '@/types';
import { buildAgentSidebarTree, type TreeNode } from './sessionTree';
import { NOTHING_HIDDEN, isHiddenRow, parseHiddenRows, pruneHiddenRows } from './hiddenRows';

const SESSIONS: Session[] = [
  { sessionKey: 'agent:main:main' },
  { sessionKey: 'agent:main:subagent:scout' },
  { sessionKey: 'agent:main:cron:brief' },
  { sessionKey: 'agent:main:cron:brief:run:r1' },
  { sessionKey: 'agent:main:cron:brief:run:r2' },
  { sessionKey: 'agent:linus:main' },
  { sessionKey: 'agent:linus:cron:review' },
  { sessionKey: 'agent:linus:cron:review:run:r9' },
];

function keys(nodes: TreeNode[]): string[] {
  const out: string[] = [];
  const walk = (list: TreeNode[]) => list.forEach((node) => { out.push(node.key); walk(node.children); });
  walk(nodes);
  return out;
}

const tree = buildAgentSidebarTree(SESSIONS);

describe('parseHiddenRows', () => {
  it('reads a stored choice and treats anything malformed as nothing hidden', () => {
    expect(parseHiddenRows(JSON.stringify({ subagents: true, crons: false, cronKeys: ['agent:a:cron:x', 3, ''] })))
      .toEqual({ subagents: true, crons: false, cronKeys: ['agent:a:cron:x'] });
    expect(parseHiddenRows('not json')).toEqual(NOTHING_HIDDEN);
    expect(parseHiddenRows('[1]')).toEqual({ subagents: false, crons: false, cronKeys: [] });
    expect(parseHiddenRows(null)).toEqual(NOTHING_HIDDEN);
  });
});

describe('isHiddenRow', () => {
  it('never hides an agent row, and a hidden cron takes its runs', () => {
    const hidden = { subagents: true, crons: false, cronKeys: ['agent:main:cron:brief'] };
    expect(isHiddenRow('agent:main:main', { subagents: true, crons: true, cronKeys: [] })).toBe(false);
    expect(isHiddenRow('agent:main:subagent:scout', hidden)).toBe(true);
    expect(isHiddenRow('agent:main:cron:brief', hidden)).toBe(true);
    expect(isHiddenRow('agent:main:cron:brief:run:r1', hidden)).toBe(true);
    expect(isHiddenRow('agent:linus:cron:review', hidden)).toBe(false);
  });
});

describe('pruneHiddenRows', () => {
  it('gives the same tree back when nothing is hidden', () => {
    const result = pruneHiddenRows(tree, NOTHING_HIDDEN);
    expect(result.visible).toBe(tree);
    expect(result.hiddenCount).toBe(0);
  });

  it('drops every subagent', () => {
    const { visible, hiddenCount } = pruneHiddenRows(tree, { ...NOTHING_HIDDEN, subagents: true });
    expect(keys(visible)).not.toContain('agent:main:subagent:scout');
    expect(hiddenCount).toBe(1);
  });

  it('drops every cron with its runs when all crons are hidden', () => {
    const { visible, hiddenCount } = pruneHiddenRows(tree, { ...NOTHING_HIDDEN, crons: true });
    expect(keys(visible)).toEqual(['agent:main:main', 'agent:main:subagent:scout', 'agent:linus:main']);
    expect(hiddenCount).toBe(5);
  });

  it('drops one chosen cron with its runs and leaves the others', () => {
    const { visible, hiddenCount } = pruneHiddenRows(tree, { ...NOTHING_HIDDEN, cronKeys: ['agent:main:cron:brief'] });
    expect(keys(visible)).toEqual(['agent:main:main', 'agent:main:subagent:scout', 'agent:linus:main', 'agent:linus:cron:review', 'agent:linus:cron:review:run:r9']);
    expect(hiddenCount).toBe(3);
  });

  it('keeps the open session and the rows above it', () => {
    const { visible, hiddenCount } = pruneHiddenRows(tree, { ...NOTHING_HIDDEN, crons: true }, 'agent:main:cron:brief:run:r2');
    expect(keys(visible)).toEqual(['agent:main:main', 'agent:main:subagent:scout', 'agent:main:cron:brief', 'agent:main:cron:brief:run:r2', 'agent:linus:main']);
    expect(hiddenCount).toBe(3);
  });
});
