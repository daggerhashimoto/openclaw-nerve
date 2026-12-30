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

  /** What a note on card "waits" links it to, among the other cards. */
  function linksFrom(notes: string, ...others: WorkboardCard[]) {
    return inferDeps([...others, card('waits', 'Announce it', { notes })]).map(({ from, to }) => `${from}>${to}`);
  }

  it.each(['follow up to', 'follow-up to', 'followup to', 'Follow up on'])('reads "%s" before an id and before a title', (phrase) => {
    const target = card('aaaaaaaa-1111', 'Ship the dependency graph');
    expect(linksFrom(`${phrase} aaaaaaaa`, target)).toEqual(['aaaaaaaa-1111>waits']);
    expect(linksFrom(`${phrase} Ship the dependency graph`, target)).toEqual(['aaaaaaaa-1111>waits']);
  });

  describe('id prefixes', () => {
    const first = card('aaaaaaaa-1111-4111-8111-111111111111', 'One');
    const second = card('aaaaaaaa-2222-4222-8222-222222222222', 'Two');

    it.each(['aaaaaaaa-1', 'aaaaaaaa-111', 'aaaaaaaa-1111', 'aaaaaaaa-1111-41', 'aaaaaaaa-1111-4111-8111-1111111', first.id])('tells cards apart by all of %s', (prefix) => {
      expect(linksFrom(`After ${prefix}.`, first, second)).toEqual([`${first.id}>waits`]);
    });

    it('leaves out a prefix that fits two cards', () => {
      expect(linksFrom('After aaaaaaaa.', first, second)).toEqual([]);
    });

    it.each(['aaaaaaaa-2', 'aaaaaaaa-11112', `${first.id}1`])('does not fall back to the part of %s that fits', (id) => {
      expect(linksFrom(`After ${id}.`, first)).toEqual([]);
    });
  });

  describe('titles', () => {
    const graph = card('graph', 'Ship the dependency graph');

    it.each([
      ['Authentication', 'After Authentication lands.'],
      ['Authentication', 'After Authentication'],
      ['Authentication', 'After the Authentication work lands.'],
      ['Database migration', 'After Database migration lands.'],
    ])('finds the short title "%s" in "%s"', (title, notes) => {
      expect(linksFrom(notes, card('short', title))).toEqual(['short>waits']);
    });

    it('needs the whole title, ending on a word', () => {
      expect(linksFrom('After Ship the dependency graph, tell people.', graph)).toEqual(['graph>waits']);
      expect(linksFrom('After Ship the dependency graphical interface lands.', graph)).toEqual([]);
      expect(linksFrom('After Ship the dependency lands.', graph)).toEqual([]);
      expect(linksFrom('After Authentications land.', card('short', 'Authentication'))).toEqual([]);
    });

    it('leaves out a title that two cards share', () => {
      const twin = card('twin', 'Ship the Dependency Graph!');
      expect(linksFrom('After Ship the dependency graph lands.', graph, twin)).toEqual([]);
      expect(linksFrom('Blocks Ship the dependency graph.', graph, twin)).toEqual([]);
    });

    it('does not take a card naming its own title for one naming its twin', () => {
      const notes = 'After Ship the dependency graph lands, tell people.';
      expect(inferDeps([{ ...graph, notes }, card('twin', graph.title, { notes })])).toEqual([]);
    });

    it('takes the longest title named, whichever is listed first', () => {
      const docs = card('docs', 'Ship the dependency graph docs');
      for (const others of [[graph, docs], [docs, graph]]) {
        expect(linksFrom('After Ship the dependency graph docs land.', ...others)).toEqual(['docs>waits']);
        expect(linksFrom('After Ship the dependency graph lands.', ...others)).toEqual(['graph>waits']);
      }
      const word = card('word', 'Authentication');
      const words = card('words', 'Authentication rate limits');
      expect(linksFrom('After Authentication rate limits land.', word, words)).toEqual(['words>waits']);
    });
  });

  it('reads ids and titles against the cards of the same board only', () => {
    const here = card('aaaaaaaa-1111', 'Ship the dependency graph');
    const elsewhere = card('aaaaaaaa-2222', 'Ship the dependency graph', { boardId: 'other' });
    for (const notes of ['After aaaaaaaa.', 'After Ship the dependency graph lands.']) {
      expect(linksFrom(notes, elsewhere)).toEqual([]);
      expect(linksFrom(notes, here, elsewhere)).toEqual(['aaaaaaaa-1111>waits']);
    }
  });
});
