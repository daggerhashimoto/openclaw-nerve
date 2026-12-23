import { describe, expect, it } from 'vitest';
import { commandFamily, FOLD_MIN, foldAction, foldActionLabel, foldKindWords, foldRows, foldTitles } from './folds';
import type { AttentionItem } from './types';

function review(id: string, ownerId = 'linus', updatedAt = 1000): AttentionItem {
  return {
    key: `tasks:${id}:review`,
    source: 'tasks',
    sourceId: id,
    kind: 'review',
    section: 'decide',
    title: `Review ${id}`,
    ownerId,
    updatedAt,
    priority: 'normal',
    freshness: 'live',
    open: { type: 'task', id },
    detail: {},
  };
}

function approval(id: string, command: string): AttentionItem {
  return { ...review(id), key: `approvals:${id}:approval`, source: 'approvals', kind: 'approval', title: command, detail: { command } };
}

const shape = (rows: ReturnType<typeof foldRows>) => rows.map((row) => (row.type === 'item' ? row.item.sourceId : `${row.fold.key}(${row.fold.items.length})`));

describe('foldRows', () => {
  it('folds three or more of one kind from one agent, in the first one\'s place', () => {
    const items = [review('a'), review('x', 'kim'), review('b'), review('c')];
    expect(FOLD_MIN).toBe(3);
    expect(shape(foldRows(items))).toEqual(['fold:linus:review(3)', 'x']);
  });

  it('leaves two alone, and never folds across agents or kinds', () => {
    const proposal = { ...review('p'), key: 'proposals:p:proposal', source: 'proposals' as const, kind: 'proposal' as const };
    expect(shape(foldRows([review('a'), review('b'), proposal, review('c', 'kim')]))).toEqual(['a', 'b', 'p', 'c']);
  });

  it('folds approvals only within one safe command family', () => {
    const rows = foldRows([
      approval('1', 'git push origin main'),
      approval('2', 'FOO=1 /usr/bin/git fetch'),
      approval('3', 'npm test'),
      approval('4', 'env git status'),
    ]);
    expect(shape(rows)).toEqual(['fold:linus:approval:git(3)', '3']);
  });

  it('never folds approvals with sudo, shell metacharacters, shell interpreters, warnings, or disallowed allow-once', () => {
    const base = [approval('g1', 'git status'), approval('g2', 'git fetch')];
    expect(shape(foldRows([...base, approval('s1', 'sudo git status')]))).toEqual(['g1', 'g2', 's1']);
    expect(shape(foldRows([...base, approval('s2', '/usr/bin/sudo git status')]))).toEqual(['g1', 'g2', 's2']);
    expect(shape(foldRows([...base, approval('c1', 'git status && rm -rf ~')]))).toEqual(['g1', 'g2', 'c1']);
    expect(shape(foldRows([...base, approval('c2', 'git status || echo hi')]))).toEqual(['g1', 'g2', 'c2']);
    expect(shape(foldRows([...base, approval('c3', 'git status; rm -rf ~')]))).toEqual(['g1', 'g2', 'c3']);
    expect(shape(foldRows([...base, approval('c4', 'git log | cat')]))).toEqual(['g1', 'g2', 'c4']);
    expect(shape(foldRows([...base, approval('c5', 'git commit -m `whoami`')]))).toEqual(['g1', 'g2', 'c5']);
    expect(shape(foldRows([...base, approval('c6', 'git commit -m $(whoami)')]))).toEqual(['g1', 'g2', 'c6']);

    expect(
      shape(foldRows([
        approval('sh1', 'sh -c "ls"'),
        approval('sh2', 'bash -c "ls"'),
        approval('sh3', '/bin/zsh -c "ls"'),
      ])),
    ).toEqual(['sh1', 'sh2', 'sh3']);

    const warned: AttentionItem = {
      ...approval('w1', 'git push --force'),
      detail: { command: 'git push --force', warning: 'Rewrites remote history' },
    };
    expect(shape(foldRows([...base, warned]))).toEqual(['g1', 'g2', 'w1']);

    const denyOnly: AttentionItem = {
      ...approval('d1', 'git status'),
      detail: { command: 'git status', decisions: ['deny'] },
    };
    expect(shape(foldRows([...base, denyOnly]))).toEqual(['g1', 'g2', 'd1']);
  });

  it('keeps an item it is told not to fold as its own row', () => {
    const items = [review('a'), review('b'), review('c'), review('d')];
    expect(shape(foldRows(items, (item) => item.sourceId !== 'b'))).toEqual(['fold:linus:review(3)', 'b']);
    expect(shape(foldRows(items, (item) => item.sourceId === 'a' || item.sourceId === 'b'))).toEqual(['a', 'b', 'c', 'd']);
  });

  it('keeps a group that is open or pointed at together, however few are left of it', () => {
    const standing = new Set(['fold:linus:review']);
    expect(shape(foldRows([review('a'), review('b')], undefined, standing))).toEqual(['fold:linus:review(2)']);
    expect(shape(foldRows([review('a')], undefined, standing))).toEqual(['fold:linus:review(1)']);
    expect(shape(foldRows([review('a'), review('b')]))).toEqual(['a', 'b']);
  });
});

describe('fold words', () => {
  it('names what waits and the one action for all, never a reject', () => {
    expect(foldKindWords({ kind: 'review' }, 6)).toBe('6 tasks to review');
    expect(foldKindWords({ kind: 'review' }, 1)).toBe('1 task to review');
    expect(foldKindWords({ kind: 'proposal' }, 3)).toBe('3 proposals to decide on');
    expect(foldKindWords({ kind: 'approval', family: 'git' }, 3)).toBe('3 git commands to allow');
    expect(foldActionLabel({ kind: 'review' }, 6)).toBe('Approve 6');
    expect(foldActionLabel({ kind: 'approval' }, 3)).toBe('Allow 3');
    expect(foldAction({ kind: 'review' })).toBe('approve');
    expect(foldAction({ kind: 'proposal' })).toBe('approve-proposal');
    expect(foldAction({ kind: 'approval' })).toBe('allow-once');
  });

  it('lists the newest titles first', () => {
    expect(foldTitles({ items: [review('a', 'linus', 1), review('b', 'linus', 3), review('c', 'linus', 2)] })).toBe('Review b, Review c, Review a');
  });

  it('reads a command family past env and paths, and rejects sudo and shell wrappers', () => {
    expect(commandFamily('FOO=1 BAR=2 /usr/local/bin/npm run build')).toBe('npm');
    expect(commandFamily('env git log')).toBe('git');
    expect(commandFamily('FOO=1 BAR=2 sudo /usr/local/bin/npm run build')).toBe('');
    expect(commandFamily('bash -c "git status"')).toBe('');
    expect(commandFamily('git status && rm -rf /tmp/x')).toBe('');
  });

  it('keeps newly arriving unbatched items separate when pending batched items are excluded via canFold', () => {
    const batched = new Set(['tasks:a:review', 'tasks:b:review', 'tasks:c:review']);
    const items = [
      review('a', 'linus', 1),
      review('b', 'linus', 2),
      review('c', 'linus', 3),
      review('d', 'linus', 4),
    ];
    const rows = foldRows(items, (item) => !batched.has(item.key));
    expect(rows.map((r) => (r.type === 'item' ? r.item.key : r.fold.key))).toEqual([
      'tasks:a:review',
      'tasks:b:review',
      'tasks:c:review',
      'tasks:d:review',
    ]);
  });
});
