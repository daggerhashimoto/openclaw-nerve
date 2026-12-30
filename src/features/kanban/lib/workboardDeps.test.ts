import { describe, expect, it } from 'vitest';
import type { WorkboardCard } from './workboard';
import { inferDeps, seriesKey } from './workboardDeps';

let t = 0;
function card(id: string, title: string, extra: Partial<WorkboardCard> = {}): WorkboardCard {
  return { id, boardId: 'default', title, status: 'triage', priority: 'normal', labels: [], createdAt: ++t, updatedAt: t, ...extra };
}

describe('inferred Workboard dependencies', () => {
  it('chains numbered steps of one series', () => {
    const cards = [card('c1', 'Graph view: step 2 energy layout'), card('c0', 'Graph view: step 1 read links'), card('c2', 'Graph view: step 3 PR'), card('x', 'Other: step 1')];
    expect(inferDeps(cards).map(({ from, to }) => [from, to])).toEqual([['c0', 'c1'], ['c1', 'c2']]);
  });

  it('reads card ids and titles after dependency words, in the right direction', () => {
    const cards = [
      card('aaaaaaaa-1111', 'Ship the dependency graph'),
      card('bbbbbbbb-2222', 'Write the release note', { notes: 'Do this after Ship the dependency graph lands.' }),
      card('cccccccc-3333', 'Migrate links', { notes: 'This blocks bbbbbbbb.' }),
    ];
    const pairs = inferDeps(cards).map(({ from, to }) => from + '>' + to).sort();
    expect(pairs).toEqual(['aaaaaaaa-1111>bbbbbbbb-2222', 'cccccccc-3333>bbbbbbbb-2222']);
  });

  it('skips links already on the board and ones that would close a loop', () => {
    const cards = [
      card('aaaaaaaa', 'One', { links: [{ type: 'parent', targetCardId: 'bbbbbbbb' }] }),
      card('bbbbbbbb', 'Two', { notes: 'depends on aaaaaaaa' }),
    ];
    expect(inferDeps(cards)).toEqual([]);
  });

  it('groups by repo key, bracket tag or colon prefix', () => {
    expect(seriesKey('openclaw/openclaw#12: fix')).toBe('openclaw/openclaw#12');
    expect(seriesKey('[Nerve] Part 2 thing')).toBe('nerve');
    expect(seriesKey('no prefix here')).toBeUndefined();
  });

  it('keeps the steps of one board apart from those of another', () => {
    const cards = [card('a', 'Plan: step 1'), card('b', 'Plan: step 2', { boardId: 'other' }), card('c', 'Plan: step 3')];
    expect(inferDeps(cards).map(({ from, to }) => [from, to])).toEqual([['a', 'c']]);
  });
});
