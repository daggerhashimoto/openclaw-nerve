import { describe, expect, it } from 'vitest';
import type { WorkboardCard } from '../../../../server/lib/workboard-client';
import { dagEdges, layoutDag, lineage } from './workboardDag';

function card(id: string, links: { type: string; targetCardId: string }[] = []): WorkboardCard {
  return { id, title: id, status: 'todo', metadata: { links } };
}

describe('Workboard DAG', () => {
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
    const root = nodes.find((node) => node.card.id === 'root')!;
    expect(root.x + 104).toBeCloseTo(width / 2);
    expect(height).toBe(3 * 64 + 2 * 56);
  });

  it('orders a row to follow its parents so sibling trees do not cross', () => {
    const cards = [
      card('left'), card('right'),
      card('r1', [{ type: 'parent', targetCardId: 'right' }]),
      card('l1', [{ type: 'parent', targetCardId: 'left' }]),
    ];
    const row = layoutDag(cards).nodes.filter((node) => node.layer === 1).sort((a, b) => a.slot - b.slot);
    expect(row.map((node) => node.card.id)).toEqual(['l1', 'r1']);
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
});
