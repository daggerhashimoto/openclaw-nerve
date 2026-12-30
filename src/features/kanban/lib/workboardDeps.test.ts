import { describe, expect, it } from 'vitest';
import type { WorkboardCard } from '../../../../server/lib/workboard-client';
import { inferDeps, seriesKey, triagePatches } from './workboardDeps';

let t = 0;
function card(id: string, title: string, extra: Partial<WorkboardCard> = {}): WorkboardCard {
  return { id, boardId: 'default', title, status: 'triage', priority: 'normal', labels: [], createdAt: ++t, updatedAt: t, ...extra };
}

describe('inferred Workboard dependencies', () => {
  it('does not extend an ID operand into a later reference', () => {
    const cards = [card('aaaaaaaa', 'A'), card('bbbbbbbb', 'B'), card('c', 'C', { notes: 'after aaaaaaaa; see bbbbbbbb.' })];
    expect(inferDeps(cards)).toEqual([{ from: 'aaaaaaaa', to: 'c', reason: 'mention' }]);
  });

  it('matches short titles and requires a complete final word', () => {
    const cards = [card('a', 'Database migration'), card('b', 'Ship the dependency graph'),
      card('c', 'Ship the dependency graphical interface'), card('d', 'D', {
        notes: 'After Database migration lands. After Ship the dependency graphical interface.',
      })];
    expect(inferDeps(cards).map((edge) => edge.from)).toEqual(['a', 'c']);
  });

  it('uses only the unique longest title per phrase', () => {
    const cards = [card('a', 'Database migration'), card('b', 'Database migration rollback'),
      card('c', 'Deploy', { notes: 'After Database migration rollback lands.' })];
    expect(inferDeps(cards)).toEqual([{ from: 'b', to: 'c', reason: 'title' }]);
    expect(inferDeps([...cards, card('d', 'The database migration rollback')])).toEqual([]);
  });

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
      card('aaaaaaaa', 'One', { parents: ['bbbbbbbb'] }),
      card('bbbbbbbb', 'Two', { notes: 'depends on aaaaaaaa' }),
    ];
    expect(inferDeps(cards)).toEqual([]);
  });

  it('groups by repo key, bracket tag or colon prefix', () => {
    expect(seriesKey('openclaw/openclaw#12: fix')).toBe('openclaw/openclaw#12');
    expect(seriesKey('[Nerve] Part 2 thing')).toBe('nerve');
    expect(seriesKey('no prefix here')).toBeUndefined();
  });

  it('writes parents only for triage cards, not on done parents, and once per pair', () => {
    const cards = [card('p', 'Plan: step 1'), card('q', 'Plan: step 2'), card('r', 'Plan: step 3', { status: 'todo' }), card('d', 'Quux: step 1', { status: 'done' }), card('e', 'Quux: step 2')];
    const deps = inferDeps(cards);
    expect(triagePatches(cards, deps).map((p) => [p.card.id, p.parents])).toEqual([['q', ['p']]]);
    expect(triagePatches(cards, deps, new Set(['p>q']))).toEqual([]);
  });
});
