import { describe, expect, it } from 'vitest';
import type { WorkboardCard } from '../../../../server/lib/workboard-client';
import { dagEdges, dagSize, layoutDag, lineage } from './workboardDag';

function card(id: string, links: { type: string; targetCardId: string }[] = []): WorkboardCard {
  return { id, title: id, status: 'todo', metadata: { links } };
}

describe('Workboard DAG', () => {
  it('keeps dependencies pointing down after relaxation of shortcut edges', () => {
    const cards = [[], ['0'], ['1'], ['0', '1', '2'], ['3']].map((parents, i) => ({ ...card(String(i)), parents }));
    const { nodes, edges } = layoutDag(cards);
    const y = Object.fromEntries(nodes.map((node) => [node.card.id, node.y]));
    for (const edge of edges) expect(y[edge.to]).toBeGreaterThan(y[edge.from] + dagSize.nodeHeight);
  });

  it('reads parent, child and blocking links in one direction and skips loose ones', () => {
    const cards = [
      card('root', [{ type: 'child', targetCardId: 'a' }]),
      card('a', [{ type: 'parent', targetCardId: 'root' }, { type: 'blocks', targetCardId: 'b' }]),
      card('b', [{ type: 'relates_to', targetCardId: 'root' }, { type: 'parent', targetCardId: 'missing' }]),
    ];
    expect(dagEdges(cards)).toEqual([{ from: 'root', to: 'a' }, { from: 'a', to: 'b' }]);
  });

  it('places each card one row below its deepest upstream card', () => {
    const cards = [
      card('root'),
      card('a', [{ type: 'parent', targetCardId: 'root' }]),
      card('b', [{ type: 'parent', targetCardId: 'root' }]),
      card('join', [{ type: 'parent', targetCardId: 'a' }, { type: 'depends_on', targetCardId: 'root' }]),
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
    expect(height).toBeGreaterThanOrEqual(Math.max(...nodes.map((node) => node.y)) + dagSize.nodeHeight);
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

  it('finds the ancestors and descendants of a card but not its siblings', () => {
    const edges = [{ from: 'root', to: 'a' }, { from: 'root', to: 'b' }, { from: 'a', to: 'c' }];
    expect(lineage('a', edges)).toEqual(new Set(['a', 'root', 'c']));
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
      expect(Math.abs(p.x - q.x) >= dagSize.nodeWidth || Math.abs(p.y - q.y) >= dagSize.nodeHeight).toBe(true);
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
