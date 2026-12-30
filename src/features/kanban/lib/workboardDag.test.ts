import { describe, expect, it } from 'vitest';
import type { CardLink, WorkboardCard } from './workboard';
import { cardKey, chain, dagEdges, dagSize, keyedCards, layoutDag, type DagLayout } from './workboardDag';

function card(id: string, links: CardLink[] = []): WorkboardCard {
  return { id, boardId: 'default', title: id, status: 'todo', priority: 'normal', labels: [], links, createdAt: 1, updatedAt: 1 };
}

/** Cards named by number, where each pair is a card and one that waits on it. */
function numbered(count: number, pairs: readonly (readonly [number, number])[]) {
  return Array.from({ length: count }, (_, i) => card(String(i), pairs.filter(([from]) => from === i)
    .map(([, to]) => ({ type: 'blocks', targetCardId: String(to) }))));
}

function expectTopDown({ nodes, edges, suggested }: DagLayout) {
  const at = new Map(nodes.map((node) => [node.card.id, node]));
  for (const { from, to } of [...edges, ...suggested]) expect(at.get(to)!.y).toBeGreaterThan(at.get(from)!.y + dagSize.nodeHeight);
  const overlaps = nodes.flatMap((p, i) => nodes.slice(i + 1).filter((q) => Math.abs(p.x - q.x) < dagSize.nodeWidth && Math.abs(p.y - q.y) < dagSize.nodeHeight));
  expect(overlaps).toEqual([]);
}

describe('Workboard DAG', () => {
  it('reads parent, child and blocking links in one direction and skips ones to cards that are not listed', () => {
    const cards = [
      card('root', [{ type: 'child', targetCardId: 'a' }]),
      card('a', [{ type: 'parent', targetCardId: 'root' }, { type: 'blocks', targetCardId: 'b' }]),
      card('b', [{ type: 'parent', targetCardId: 'missing' }]),
    ];
    expect(dagEdges(cards)).toEqual([{ from: 'root', to: 'a' }, { from: 'a', to: 'b' }]);
  });

  it('places each card one row below its deepest upstream card', () => {
    const cards = [
      card('root'),
      card('a', [{ type: 'parent', targetCardId: 'root' }]),
      card('b', [{ type: 'parent', targetCardId: 'root' }]),
      card('join', [{ type: 'parent', targetCardId: 'a' }, { type: 'blocked_by', targetCardId: 'root' }]),
      card('alone'),
    ];
    const { nodes, unlinked, width, height } = layoutDag(cards);
    const at = Object.fromEntries(nodes.map((node) => [node.card.id, node.layer]));
    expect(at).toEqual({ root: 0, a: 1, b: 1, join: 2 });
    expect(unlinked.map((row) => row.id)).toEqual(['alone']);
    const y = Object.fromEntries(nodes.map((node) => [node.card.id, node.y]));
    expect(y.a).toBeGreaterThan(y.root);
    expect(y.join).toBeGreaterThan(y.a);
    expect(width).toBeGreaterThan(0);
    expect(height).toBeGreaterThanOrEqual(Math.max(...nodes.map((node) => node.y)) + 64);
  });

  it('orders a row to follow its parents so sibling trees do not cross', () => {
    const cards = [
      card('left'), card('right'),
      card('r1', [{ type: 'parent', targetCardId: 'right' }]),
      card('l1', [{ type: 'parent', targetCardId: 'left' }]),
    ];
    const x = Object.fromEntries(layoutDag(cards).nodes.map((node) => [node.card.id, node.x]));
    expect(Math.sign(x.l1 - x.r1)).toBe(Math.sign(x.left - x.right));
  });

  it('drops a link that would close a cycle instead of looping', () => {
    const cards = [
      card('a', [{ type: 'blocks', targetCardId: 'b' }]),
      card('b', [{ type: 'blocks', targetCardId: 'a' }]),
    ];
    const layout = layoutDag(cards);
    expect(layout.edges).toHaveLength(1);
    expect(layout.dropped).toHaveLength(1);
    expect(new Set(layout.nodes.map((node) => node.layer))).toEqual(new Set([0, 1]));
  });

  it('finds what a card waits on and what waits on it, nearest first, but not its siblings', () => {
    const edges = [{ from: 'root', to: 'a' }, { from: 'root', to: 'b' }, { from: 'c', to: 'd' }, { from: 'a', to: 'c' }];
    expect(chain('a', edges, 'up')).toEqual(['root']);
    expect(chain('a', edges, 'down')).toEqual(['c', 'd']);
  });

  it('keeps a card below all it waits on where a long link pulls the other way', () => {
    expectTopDown(layoutDag(numbered(5, [[0, 1], [0, 4], [1, 2], [1, 3], [2, 3], [2, 4], [3, 4]])));
  });

  it('keeps that order without overlaps on any tangle of links, guessed ones too', () => {
    let seed = 7;
    const below = (limit: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return Math.floor((seed / 0x80000000) * limit);
    };
    for (let round = 0; round < 30; round++) {
      const count = 5 + below(40);
      const pairs = Array.from({ length: count * 2 }, () => [below(count), below(count)].sort((a, b) => a - b) as [number, number]);
      const guessed = pairs.splice(0, 5).filter(([from, to]) => from !== to).map(([from, to]) => ({ from: String(from), to: String(to) }));
      expectTopDown(layoutDag(numbered(count, pairs), undefined, guessed));
    }
  });

  it('tells cards of one id on two boards apart', () => {
    const linked = card('a', [{ type: 'blocks', targetCardId: 'b' }]);
    const all = [linked, card('b'), { ...card('a'), boardId: 'other' }];
    const { nodes, edges, unlinked } = layoutDag(keyedCards(all, all));
    expect(edges).toEqual([{ from: cardKey('default', 'a'), to: cardKey('default', 'b') }]);
    expect(nodes).toHaveLength(2);
    expect(unlinked.map(({ id }) => id)).toEqual([cardKey('other', 'a')]);
  });

  it('follows a link to another board only where it can mean no other card', () => {
    const from = card('a', [{ type: 'blocks', targetCardId: 'b' }]);
    const far = { ...card('b'), boardId: 'other' };
    const edge = { from: cardKey('default', 'a'), to: cardKey('other', 'b') };
    expect(dagEdges(keyedCards([from, far], [from, far]))).toEqual([edge]);
    // The one on its own board is meant, though a search or Done hides it
    expect(dagEdges(keyedCards([from, far], [from, far, card('b')]))).toEqual([]);
    expect(dagEdges(keyedCards([from, far], [from, far, { ...card('b'), boardId: 'third' }]))).toEqual([]);
  });

  it('relaxes a wide fan into clusters with no overlapping cards and children below parents', () => {
    const cards = [card('a'), card('b')];
    for (let i = 0; i < 8; i++) cards.push(card('a' + i, [{ type: 'parent', targetCardId: 'a' }]));
    for (let i = 0; i < 5; i++) cards.push(card('b' + i, [{ type: 'parent', targetCardId: 'b' }]));
    cards.push(card('j', [{ type: 'parent', targetCardId: 'a0' }, { type: 'parent', targetCardId: 'b0' }]));
    const { nodes, edges } = layoutDag(cards);
    const at = new Map(nodes.map((n) => [n.card.id, n]));
    for (const e of edges) expect(at.get(e.to)!.y).toBeGreaterThan(at.get(e.from)!.y);
    for (const p of nodes) for (const q of nodes) {
      if (p === q) continue;
      expect(Math.abs(p.x - q.x) >= 208 || Math.abs(p.y - q.y) >= 64).toBe(true);
    }
    // Not one rigid row: a big fan spreads over more than one height.
    expect(new Set(nodes.filter((n) => n.card.id.startsWith('a') && n.card.id !== 'a').map((n) => n.y)).size).toBeGreaterThan(1);
  });

  it('draws inferred links separately from real ones', () => {
    const layout = layoutDag([card('a'), card('b')], undefined, [{ from: 'a', to: 'b' }]);
    expect(layout.edges).toEqual([]);
    expect(layout.suggested).toEqual([{ from: 'a', to: 'b' }]);
  });
});
