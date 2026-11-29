import { describe, expect, it } from 'vitest';
import type { Session } from '@/types';
import { buildAgentSidebarTree, type TreeNode } from './sessionTree';
import { NOTHING_HIDDEN, chatChannelOf, isHiddenRow, parseHiddenRows, pruneHiddenRows } from './hiddenRows';

const SESSIONS: Session[] = [
  { sessionKey: 'agent:main:main' },
  { sessionKey: 'agent:main:subagent:scout' },
  { sessionKey: 'agent:main:telegram:tuna:direct:4699' },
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
    expect(parseHiddenRows(JSON.stringify({ subagents: true, channels: ['telegram', 7], crons: false, cronKeys: ['agent:a:cron:x', 3, ''] })))
      .toEqual({ subagents: true, channels: ['telegram'], crons: false, cronKeys: ['agent:a:cron:x'] });
    expect(parseHiddenRows('not json')).toEqual(NOTHING_HIDDEN);
    expect(parseHiddenRows('[1]')).toEqual(NOTHING_HIDDEN);
    expect(parseHiddenRows(null)).toEqual(NOTHING_HIDDEN);
  });
});

describe('isHiddenRow', () => {
  it('never hides an agent row, and a hidden cron takes its runs', () => {
    const hidden = { ...NOTHING_HIDDEN, subagents: true, cronKeys: ['agent:main:cron:brief'] };
    expect(isHiddenRow('agent:main:main', { subagents: true, channels: ['telegram'], crons: true, cronKeys: [] })).toBe(false);
    expect(isHiddenRow('agent:main:subagent:scout', hidden)).toBe(true);
    expect(isHiddenRow('agent:main:cron:brief', hidden)).toBe(true);
    expect(isHiddenRow('agent:main:cron:brief:run:r1', hidden)).toBe(true);
    expect(isHiddenRow('agent:linus:cron:review', hidden)).toBe(false);
  });
});

describe('chatChannelOf', () => {
  it('names the messaging app a chat came through, and nothing for other rows', () => {
    expect(chatChannelOf('agent:main:telegram:tuna:direct:4699')).toBe('telegram');
    expect(chatChannelOf('agent:ops:discord:guild:channel:123')).toBe('discord');
    expect(chatChannelOf('agent:main:main')).toBeNull();
    expect(chatChannelOf('agent:main:subagent:scout')).toBeNull();
    expect(chatChannelOf('agent:main:cron:brief')).toBeNull();
  });

  it('hides the chats of a hidden app only', () => {
    expect(isHiddenRow('agent:main:telegram:tuna:direct:4699', { ...NOTHING_HIDDEN, channels: ['telegram'] })).toBe(true);
    expect(isHiddenRow('agent:main:telegram:tuna:direct:4699', { ...NOTHING_HIDDEN, channels: ['discord'] })).toBe(false);
  });
});

describe('pruneHiddenRows', () => {
  it('gives the same tree back when nothing is hidden', () => {
    const result = pruneHiddenRows(tree, NOTHING_HIDDEN);
    expect(result.visible).toBe(tree);
    expect(result.hiddenCount).toBe(0);
  });

  it('drops the chats of a hidden app', () => {
    const { visible, hiddenCount } = pruneHiddenRows(tree, { ...NOTHING_HIDDEN, channels: ['telegram'] });
    expect(keys(visible)).not.toContain('agent:main:telegram:tuna:direct:4699');
    expect(hiddenCount).toBe(1);
  });

  it('drops every subagent', () => {
    const { visible, hiddenCount } = pruneHiddenRows(tree, { ...NOTHING_HIDDEN, subagents: true });
    expect(keys(visible)).not.toContain('agent:main:subagent:scout');
    expect(hiddenCount).toBe(1);
  });

  it('drops every cron with its runs when all crons are hidden', () => {
    const { visible, hiddenCount } = pruneHiddenRows(tree, { ...NOTHING_HIDDEN, crons: true });
    expect(keys(visible)).toEqual(['agent:main:main', 'agent:main:telegram:tuna:direct:4699', 'agent:main:subagent:scout', 'agent:linus:main']);
    expect(hiddenCount).toBe(5);
  });

  it('drops one chosen cron with its runs and leaves the others', () => {
    const { visible, hiddenCount } = pruneHiddenRows(tree, { ...NOTHING_HIDDEN, cronKeys: ['agent:main:cron:brief'] });
    expect(keys(visible)).toEqual(['agent:main:main', 'agent:main:telegram:tuna:direct:4699', 'agent:main:subagent:scout', 'agent:linus:main', 'agent:linus:cron:review', 'agent:linus:cron:review:run:r9']);
    expect(hiddenCount).toBe(3);
  });

  it('keeps the open session and the rows above it', () => {
    const { visible, hiddenCount } = pruneHiddenRows(tree, { ...NOTHING_HIDDEN, crons: true }, 'agent:main:cron:brief:run:r2');
    expect(keys(visible)).toEqual(['agent:main:main', 'agent:main:telegram:tuna:direct:4699', 'agent:main:subagent:scout', 'agent:main:cron:brief', 'agent:main:cron:brief:run:r2', 'agent:linus:main']);
    expect(hiddenCount).toBe(3);
  });
});
