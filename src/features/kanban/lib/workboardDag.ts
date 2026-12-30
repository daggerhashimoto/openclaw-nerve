import type { WorkboardCard } from './workboard';

/** What the shape of the graph comes from. */
export type DagCard = Pick<WorkboardCard, 'id' | 'links'>;

/** Names a card among those of all boards: two boards can each have a card of the same id. */
export function cardKey(boardId: string, id: string): string {
  return JSON.stringify([boardId, id]);
}

/**
 * The cards with keys for ids, in their links too. A link names no board. It means the card on its own
 * board, or else the only one of that id elsewhere. `all` has the cards that are not on show as well,
 * so a link to one of those is not taken for a link to its namesake.
 */
export function keyedCards(cards: readonly WorkboardCard[], all: readonly WorkboardCard[]): DagCard[] {
  const boards = new Map<string, string[]>();
  for (const { boardId, id } of all) (boards.get(id) ?? boards.set(id, []).get(id)!).push(boardId);
  return cards.map(({ boardId, id, links }) => ({
    id: cardKey(boardId, id),
    links: links?.map(({ type, targetCardId }) => {
      const on = boards.get(targetCardId);
      return { type, targetCardId: cardKey(on?.length === 1 ? on[0] : boardId, targetCardId) };
    }),
  }));
}

/** One card placed in the graph: its layer (row) and slot (column) and pixel position. */
export interface DagNode {
  card: DagCard;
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
  /** Inferred dependencies not on the board, drawn dotted. */
  suggested: DagEdge[];
  width: number;
  height: number;
  /** Cards on the board with no link to another listed card. */
  unlinked: DagCard[];
  /** Links that would close a cycle and were left out of the layering. */
  dropped: DagEdge[];
}

export interface DagSize {
  nodeWidth: number;
  nodeHeight: number;
  columnGap: number;
  rowGap: number;
}

/** In pixels of the design, at a text size of 15. Drawn in --u, so the graph grows with the text in it. */
export const dagSize: DagSize = { nodeWidth: 208, nodeHeight: 64, columnGap: 24, rowGap: 56 };

// A link on card A of type T names card B. "Upstream" links point at a card A follows;
// "downstream" links point at a card that follows A.
const upstream = new Set(['parent', 'blocked_by']);
const downstream = new Set(['child', 'blocks']);

/** Dependency edges among the given cards, deduplicated, from upstream to downstream. */
export function dagEdges(cards: readonly DagCard[]): DagEdge[] {
  const ids = new Set(cards.map((card) => card.id));
  const seen = new Set<string>();
  const edges: DagEdge[] = [];
  for (const card of cards) {
    for (const { type, targetCardId: target } of card.links ?? []) {
      if (target === card.id || !ids.has(target)) continue;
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

interface Point { x: number; y: number }

/**
 * Energy relaxation on top of the layered start. Edges pull linked cards to a resting
 * length, every pair of cards pushes apart (stronger when their boxes would touch), a
 * one-sided spring draws each card below the cards it waits on, and a weak pull holds
 * the picture together. The result reads as clusters instead of rigid rows. The spring can
 * lose to the other forces: `settle` has the last word on what is below what.
 */
export function relax(ids: readonly string[], edges: readonly DagEdge[], start: ReadonlyMap<string, Point>, size: DagSize = dagSize, iterations = 260): Map<string, Point> {
  const pos = new Map([...start].map(([id, p]) => [id, { x: p.x, y: p.y }]));
  const n = ids.length;
  if (n < 2) return pos;
  const w = size.nodeWidth + size.columnGap;
  const h = size.nodeHeight + size.rowGap;
  const rest = Math.hypot(w * 0.6, h);
  const index = new Map(ids.map((id, i) => [id, i]));
  const xs = Float64Array.from(ids, (id) => pos.get(id)!.x);
  const ys = Float64Array.from(ids, (id) => pos.get(id)!.y);
  const fx = new Float64Array(n);
  const fy = new Float64Array(n);
  const pairs = edges.map((e) => [index.get(e.from)!, index.get(e.to)!] as const);
  let temperature = w;
  for (let step = 0; step < iterations; step++) {
    fx.fill(0); fy.fill(0);
    let cx = 0, cy = 0;
    for (let i = 0; i < n; i++) { cx += xs[i]; cy += ys[i]; }
    cx /= n; cy /= n;
    // Repulsion only between cards in neighbouring grid cells; gravity covers the rest.
    const cell = new Map<string, number[]>();
    const cw = w * 3, ch = h * 3;
    for (let i = 0; i < n; i++) {
      const key = Math.floor(xs[i] / cw) + ',' + Math.floor(ys[i] / ch);
      (cell.get(key) ?? cell.set(key, []).get(key)!).push(i);
    }
    for (let i = 0; i < n; i++) {
      const gx = Math.floor(xs[i] / cw), gy = Math.floor(ys[i] / ch);
      for (let ox = -1; ox <= 1; ox++) for (let oy = -1; oy <= 1; oy++) {
        for (const j of cell.get((gx + ox) + ',' + (gy + oy)) ?? []) {
          if (j <= i) continue;
          let dx = xs[i] - xs[j];
          let dy = ys[i] - ys[j];
          if (!dx && !dy) { dx = ((i * 7 + j * 13) % 5) - 2 || 1; dy = 0.5; }
          // Distance in box units, so wide cards repel sideways at their real extent.
          const ux = dx / w, uy = dy / h;
          const d2 = Math.max(ux * ux + uy * uy, 0.01);
          const d = Math.sqrt(d2);
          let push = 0.35 / d2;
          if (Math.abs(dx) < w && Math.abs(dy) < h) push += 2.5 * (1 - d);
          const px = (ux / d) * push * w, py = (uy / d) * push * h;
          fx[i] += px; fy[i] += py; fx[j] -= px; fy[j] -= py;
        }
      }
      fx[i] += (cx - xs[i]) * 0.01;
      fy[i] += (cy - ys[i]) * 0.01;
    }
    for (const [a, b] of pairs) {
      const dx = xs[b] - xs[a], dy = ys[b] - ys[a];
      const d = Math.max(Math.hypot(dx, dy), 1);
      const pull = (d - rest) * 0.1;
      fx[a] += (dx / d) * pull; fy[a] += (dy / d) * pull;
      fx[b] -= (dx / d) * pull; fy[b] -= (dy / d) * pull;
      const lag = ys[a] + h - ys[b];
      if (lag > 0) { fy[b] += lag * 0.3; fy[a] -= lag * 0.3; }
    }
    for (let i = 0; i < n; i++) {
      const m = Math.hypot(fx[i], fy[i]);
      if (!m) continue;
      const move = Math.min(m, temperature);
      xs[i] += (fx[i] / m) * move;
      ys[i] += (fy[i] / m) * move;
    }
    temperature = Math.max(2, temperature * 0.985);
  }
  // Final sweep: separate any boxes still touching, along the shorter axis.
  const minDy = size.nodeHeight + size.rowGap / 2;
  for (let pass = 0; pass < 40; pass++) {
    let moved = false;
    const cell = new Map<string, number[]>();
    for (let i = 0; i < n; i++) {
      const key = Math.floor(xs[i] / w) + ',' + Math.floor(ys[i] / minDy);
      (cell.get(key) ?? cell.set(key, []).get(key)!).push(i);
    }
    for (let i = 0; i < n; i++) {
      const gx = Math.floor(xs[i] / w), gy = Math.floor(ys[i] / minDy);
      for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (const j of cell.get((gx + a) + ',' + (gy + b)) ?? []) {
        if (j <= i) continue;
        const ox = w - Math.abs(xs[i] - xs[j]);
        const oy = minDy - Math.abs(ys[i] - ys[j]);
        if (ox <= 0 || oy <= 0) continue;
        moved = true;
        if (ox / w < oy / h) { const s = (xs[i] < xs[j] ? -1 : 1) * ox / 2; xs[i] += s; xs[j] -= s; }
        else { const s = (ys[i] < ys[j] ? -1 : 1) * oy / 2; ys[i] += s; ys[j] -= s; }
      }
    }
    if (!moved) break;
  }
  ids.forEach((id, i) => pos.set(id, { x: xs[i], y: ys[i] }));
  return pos;
}

/** The cards that hang together, in the order they come in. */
function clusters(ids: readonly string[], edges: readonly DagEdge[]): string[][] {
  const root = new Map(ids.map((id) => [id, id]));
  const find = (id: string): string => {
    let at = id;
    while (root.get(at) !== at) at = root.get(at)!;
    root.set(id, at);
    return at;
  };
  for (const e of edges) root.set(find(e.from), find(e.to));
  const groups = new Map<string, string[]>();
  for (const id of ids) (groups.get(find(id)) ?? groups.set(find(id), []).get(find(id))!).push(id);
  return [...groups.values()];
}

/**
 * Moves the cards of one cluster down until each is clear below all it waits on and none overlap.
 * They are taken from the top, and a card only goes further down, so what is settled holds.
 * `ids` come with every card after the ones it waits on.
 */
function settle(ids: readonly string[], parents: ReadonlyMap<string, readonly string[]>, pos: ReadonlyMap<string, Point>, size: DagSize) {
  const w = size.nodeWidth + size.columnGap;
  const h = size.nodeHeight + size.rowGap / 2;
  const lower = (id: string) => {
    const card = pos.get(id)!;
    for (const parent of parents.get(id)!) card.y = Math.max(card.y, pos.get(parent)!.y + h);
    return card;
  };
  ids.forEach(lower);
  const settled: Point[] = [];
  for (const id of [...ids].sort((a, b) => pos.get(a)!.y - pos.get(b)!.y)) {
    const card = lower(id);
    // A pixel of slack, for boxes that were pushed apart until they just touch
    for (const other of settled) {
      if (w - Math.abs(card.x - other.x) > 1 && h - Math.abs(card.y - other.y) > 1) card.y = other.y + h;
    }
    let at = settled.length;
    while (at > 0 && settled[at - 1].y > card.y) at--;
    settled.splice(at, 0, card);
  }
}

/**
 * Separate clusters drift apart under repulsion. Keep each cluster's shape but
 * shelf-pack the clusters, biggest first, into a roughly 16:9 block.
 */
function pack(groups: readonly string[][], pos: Map<string, Point>, size: DagSize): Map<string, Point> {
  const boxes = groups.map((members) => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const id of members) {
      const p = pos.get(id)!;
      x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y);
    }
    return { members, x0, y0, w: x1 - x0 + size.nodeWidth, h: y1 - y0 + size.nodeHeight };
  });
  if (boxes.length < 2) return pos;
  boxes.sort((a, b) => b.h * b.w - a.h * a.w || b.h - a.h);
  const gap = size.rowGap;
  const area = boxes.reduce((sum, b) => sum + (b.w + gap) * (b.h + gap), 0);
  const limit = Math.max(Math.max(...boxes.map((b) => b.w)), Math.sqrt(area * 16 / 9));
  const out = new Map<string, Point>();
  let x = 0, y = 0, shelf = 0;
  for (const b of boxes) {
    if (x > 0 && x + b.w > limit) { x = 0; y += shelf + gap; shelf = 0; }
    for (const id of b.members) {
      const p = pos.get(id)!;
      out.set(id, { x: p.x - b.x0 + x, y: p.y - b.y0 + y });
    }
    x += b.w + gap;
    shelf = Math.max(shelf, b.h);
  }
  return out;
}

/**
 * Lays linked cards out as a dependency graph: a layered start (roots first, rows ordered
 * by barycentre sweeps), then energy relaxation so related cards cluster. Whatever that moved,
 * a card ends up below every card it waits on.
 */
export function layoutDag(cards: readonly DagCard[], size: DagSize = dagSize, extra: readonly DagEdge[] = []): DagLayout {
  const ids0 = new Set(cards.map((card) => card.id));
  const edges = dagEdges(cards);
  const known = new Set(edges.map((e) => e.from + '\n' + e.to));
  const suggested = extra.filter((e) => ids0.has(e.from) && ids0.has(e.to) && e.from !== e.to && !known.has(e.from + '\n' + e.to));
  const linked = new Set([...edges, ...suggested].flatMap((edge) => [edge.from, edge.to]));
  const placed = cards.filter((card) => linked.has(card.id));
  const unlinked = cards.filter((card) => !linked.has(card.id));
  const ids = placed.map((card) => card.id);
  const { kept: all, dropped } = breakCycles(ids, [...edges, ...suggested]);
  const sKeys = new Set(suggested.map((e) => e.from + '\n' + e.to));
  const kept = all.filter((e) => !sKeys.has(e.from + '\n' + e.to));
  const hints = all.filter((e) => sKeys.has(e.from + '\n' + e.to));

  const parents = new Map(ids.map((id) => [id, [] as string[]]));
  const children = new Map(ids.map((id) => [id, [] as string[]]));
  for (const edge of all) {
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

  const step = size.nodeWidth + size.columnGap;
  const widest = Math.max(0, ...rows.map((row) => row.length));
  const start = new Map<string, Point>();
  rows.forEach((row, index) => {
    const offset = ((widest - row.length) * step) / 2;
    row.forEach((id, column) => start.set(id, { x: offset + column * step, y: index * (size.nodeHeight + size.rowGap) }));
  });
  const relaxed = relax(ids, all, start, size, ids.length > 300 ? 120 : 260);
  // Row by row, so each card comes after the ones it waits on
  const groups = clusters(rows.flat(), all);
  for (const group of groups) settle(group, parents, relaxed, size);
  const pos = pack(groups, relaxed, size);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of pos.values()) {
    minX = Math.min(minX, p.x); minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y);
  }
  const byId = new Map(placed.map((card) => [card.id, card]));
  const nodes: DagNode[] = ids.map((id) => ({
    card: byId.get(id)!,
    layer: layer.get(id)!,
    slot: slot.get(id)!,
    x: Math.round(pos.get(id)!.x - minX),
    y: Math.round(pos.get(id)!.y - minY),
  }));
  const width = nodes.length ? Math.round(maxX - minX) + size.nodeWidth : 0;
  const height = nodes.length ? Math.round(maxY - minY) + size.nodeHeight : 0;
  return { nodes, edges: kept, suggested: hints, width, height, unlinked, dropped };
}

/** The cards `id` waits on, directly or through others, nearest first. Or those that wait on it. */
export function chain(id: string, edges: readonly DagEdge[], way: 'up' | 'down'): string[] {
  const [near, far] = way === 'up' ? ['to', 'from'] as const : ['from', 'to'] as const;
  const found = new Set([id]);
  // A set takes in what is added while it is read
  for (const at of found) for (const edge of edges) if (edge[near] === at) found.add(edge[far]);
  found.delete(id);
  return [...found];
}
