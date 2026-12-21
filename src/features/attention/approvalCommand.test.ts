import { describe, expect, it } from 'vitest';
import { commandInSight, WHOLE_COMMAND_MAX } from './approvalCommand';
import type { AttentionItem } from './types';

function approval(title: string, command: string | undefined): AttentionItem {
  return {
    key: 'approvals:a1:approval',
    source: 'approvals',
    sourceId: 'a1',
    kind: 'approval',
    section: 'decide',
    title,
    updatedAt: 0,
    priority: 'high',
    freshness: 'live',
    open: null,
    detail: command === undefined ? {} : { command },
  };
}

describe('commandInSight', () => {
  it('is true only when the title is the whole command and short enough to wrap whole', () => {
    expect(commandInSight(approval('ls -la', 'ls -la'))).toBe(true);
    expect(commandInSight(approval('git status', 'git status\ngit push'))).toBe(false);
    expect(commandInSight(approval('Deploy preview', 'npm run deploy'))).toBe(false);
    const long = `echo ${'x'.repeat(WHOLE_COMMAND_MAX)}`;
    expect(commandInSight(approval(long, long))).toBe(false);
    expect(commandInSight(approval('ls', undefined))).toBe(false);
  });

  it('is always true for an item that is not an approval', () => {
    expect(commandInSight({ ...approval('Review the docs', undefined), kind: 'task-review' } as AttentionItem)).toBe(true);
  });

  it('is false when an approval carries a gateway warning so the warning is seen before Allow', () => {
    const warned: AttentionItem = {
      ...approval('rm -rf build', 'rm -rf build'),
      detail: { command: 'rm -rf build', warning: 'Deletes files' },
    };
    expect(commandInSight(warned)).toBe(false);
  });
});
