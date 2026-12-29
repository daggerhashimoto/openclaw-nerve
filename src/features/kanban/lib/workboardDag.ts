import type { WorkboardCard } from '../../../../server/lib/workboard-client';

/** One card placed in the graph: its layer (row) and slot (column) and pixel position. */
export interface DagNode {
  card: WorkboardCard;
  layer: number;
  slot: number;
  x: number;
  y: number;
}

/** A dependency drawn from the upstream card to the card that waits on it. */
export interface DagEdge {
  from: string;
  to: string;
}

export interface DagLayout {
  nodes: DagNode[];
  edges: DagEdge[];
  width: number;
  height: number;
  /** Cards on the board with no link to another listed card. */
  unlinked: WorkboardCard[];
  /** Links that would close a cycle and were left out of the layering. */
  dropped: DagEdge[];
}

export interface DagSize {
  nodeWidth: number;
  nodeHeight: number;
  columnGap: number;
  rowGap: number;
}

export const dagSize: DagSize = { nodeWidth: 208, nodeHeight: 64, columnGap: 24, rowGap: 56 };

interface CardLink {
  type?: unknown;
  targetCardId?: unknown;
}

// A link on card A of type T names card B. "Upstream" links point at a card A follows;
// "downstream" links point at a card that follows A.
const upstream = new Set(['parent', 'blocked_by', 'depends_on']);
const downstream = new Set(['child', 'blocks']);

function cardLinks(card: WorkboardCard): CardLink[] {
  const metadata = card.metadata as { links?: unknown } | undefined;
  const links = Array.isArray(metadata?.links) ? metadata.links : [];
  const parents = Array.isArray(card.parents) ? card.parents.map((targetCardId) => ({ type: 'parent', targetCardId })) : [];
  return [...links, ...parents].filter((link): link is CardLink => !!link && typeof link === 'object');
}

/** Dependency edges among the given cards, deduplicated, from upstream to downstream. */
export function dagEdges(cards: readonly WorkboardCard[]): DagEdge[] {
  const ids = new Set(cards.map((card) => card.id));
  const seen = new Set<string>();
  const edges: DagEdge[] = [];
  for (const card of cards) {
    for (const link of cardLinks(card)) {
      const target = typeof link.targetCardId === 'string' ? link.targetCardId : '';
      const type = typeof link.type === 'string' ? link.type : '';
      if (!target || target === card.id || !ids.has(target)) continue;
      const edge = upstream.has(type) ? { from: target, to: card.id } : downstream.has(type) ? { from: card.id, to: target } : null;
      if (!edge) continue;
      const key = edge.from + '\n' + edge.to;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push(edge);
    }
  }
  return edges;
}

function breakCycles(ids: readonly string[], edges: readonly DagEdge[]) {
  const out = new Map(ids.map((id) => [id, [] as DagEdge[]]));
  for (const edge of edges) out.get(edge.from)!.push(edge);
  const state = new Map<string, 1 | 2>();
  const kept: DagEdge[] = [];
  const dropped: DagEdge[] = [];
  for (const root of ids) {
    if (state.has(root)) continue;
    const stack: { id: string; next: number }[] = [{ id: root, next: 0 }];
    state.set(root, 1);
    while (stack.length) {
      const top = stack[stack.length - 1];
      const edge = out.get(top.id)![top.next++];
      if (!edge) {
        state.set(top.id, 2);
        stack.pop();
        continue;
      }
      const seen = state.get(edge.to);
      if (seen === 1) dropped.push(edge);
      else {
        kept.push(edge);
        if (!seen) {
          state.set(edge.to, 1);
          stack.push({ id: edge.to, next: 0 });
        }
      }
    }
  }
  return { kept, dropped };
}

function mean(values: number[]) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/**
 * Lays linked cards out as a top-down layered graph: roots first, each card one row
 * below its deepest upstream card, rows ordered by barycentre sweeps to cut crossings.
 */
export function layoutDag(cards: readonly WorkboardCard[], size: DagSize = dagSize): DagLayout {
  const edges = dagEdges(cards);
  const linked = new Set(edges.flatMap((edge) => [edge.from, edge.to]));
  const placed = cards.filter((card) => linked.has(card.id));
  const unlinked = cards.filter((card) => !linked.has(card.id));
  const ids = placed.map((card) => card.id);
  const { kept, dropped } = breakCycles(ids, edges);

  const parents = new Map(ids.map((id) => [id, [] as string[]]));
  const children = new Map(ids.map((id) => [id, [] as string[]]));
  for (const edge of kept) {
    parents.get(edge.to)!.push(edge.from);
    children.get(edge.from)!.push(edge.to);
  }

  const layer = new Map<string, number>();
  const indegree = new Map(ids.map((id) => [id, parents.get(id)!.length]));
  const queue = ids.filter((id) => indegree.get(id) === 0);
  for (const id of queue) layer.set(id, 0);
  while (queue.length) {
    const id = queue.shift()!;
    for (const child of children.get(id)!) {
      layer.set(child, Math.max(layer.get(child) ?? 0, layer.get(id)! + 1));
      indegree.set(child, indegree.get(child)! - 1);
      if (indegree.get(child) === 0) queue.push(child);
    }
  }

  const rows: string[][] = [];
  for (const id of ids) (rows[layer.get(id)!] ??= []).push(id);
  const slot = new Map<string, number>();
  const number = (row: string[]) => row.forEach((id, index) => slot.set(id, index));
  rows.forEach(number);
  const sweep = (row: string[], neighbours: Map<string, string[]>) => {
    const score = new Map(row.map((id) => {
      const near = neighbours.get(id)!.map((other) => slot.get(other)!);
      return [id, near.length ? mean(near) : slot.get(id)!];
    }));
    row.sort((a, b) => score.get(a)! - score.get(b)! || slot.get(a)! - slot.get(b)!);
    number(row);
  };
  for (let pass = 0; pass < 6; pass++) {
    if (pass % 2 === 0) for (const row of rows.slice(1)) sweep(row, parents);
    else for (const row of rows.slice(0, -1).reverse()) sweep(row, children);
  }

  const widest = Math.max(0, ...rows.map((row) => row.length));
  const step = size.nodeWidth + size.columnGap;
  const width = widest ? widest * step - size.columnGap : 0;
  const byId = new Map(placed.map((card) => [card.id, card]));
  const nodes: DagNode[] = rows.flatMap((row, index) => {
    const offset = (width - (row.length * step - size.columnGap)) / 2;
    return row.map((id, column) => ({
      card: byId.get(id)!,
      layer: index,
      slot: column,
      x: offset + column * step,
      y: index * (size.nodeHeight + size.rowGap),
    }));
  });
  const height = rows.length ? rows.length * (size.nodeHeight + size.rowGap) - size.rowGap : 0;
  return { nodes, edges: kept, width, height, unlinked, dropped };
}

/** Every card reachable from `id` along edges in either direction, including `id`. */
export function lineage(id: string, edges: readonly DagEdge[]): Set<string> {
  const found = new Set([id]);
  for (const [near, far] of [['from', 'to'], ['to', 'from']] as const) {
    const queue = [id];
    while (queue.length) {
      const at = queue.shift()!;
      for (const edge of edges) {
        if (edge[near] !== at || found.has(edge[far])) continue;
        found.add(edge[far]);
        queue.push(edge[far]);
      }
    }
  }
  return found;
}
