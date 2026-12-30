import { useId, useMemo, useState } from 'react';
import type { People } from './lib/people';
import { WORKBOARD_LANES, type WorkboardCard } from './lib/workboard';
import { dagSize, layoutDag, lineage, type DagCard, type DagEdge } from './lib/workboardDag';

const pad = 12;

/** Leave the source box and enter the target box on the sides that face each other. */
function edgePath(a: { x: number; y: number }, b: { x: number; y: number }) {
  const w = dagSize.nodeWidth, h = dagSize.nodeHeight;
  const ax = pad + a.x + w / 2, ay = pad + a.y + h / 2, bx = pad + b.x + w / 2, by = pad + b.y + h / 2;
  const dx = bx - ax, dy = by - ay;
  const vertical = Math.abs(dy) / h >= Math.abs(dx) / w;
  if (vertical) {
    const s = Math.sign(dy) || 1;
    const y1 = ay + s * h / 2, y2 = by - s * (h / 2 + 2), bend = (y2 - y1) / 2;
    return `M ${ax} ${y1} C ${ax} ${y1 + bend}, ${bx} ${y2 - bend}, ${bx} ${y2}`;
  }
  const s = Math.sign(dx) || 1;
  const x1 = ax + s * w / 2, x2 = bx - s * (w / 2 + 2), bend = (x2 - x1) / 2;
  return `M ${x1} ${ay} C ${x1 + bend} ${ay}, ${x2 - bend} ${by}, ${x2} ${by}`;
}

function showFullTitle(node: HTMLButtonElement) {
  const title = node.querySelector<HTMLElement>('.workboard-dag-title');
  // The DOM library predates the source option for implicit CSS anchoring.
  const preview = node.querySelector<HTMLElement & { showPopover(options: { source: HTMLElement }): void }>('.workboard-dag-title-preview');
  if (title && title.scrollHeight > title.clientHeight) preview?.showPopover?.({ source: node });
}

function hideFullTitle(node: HTMLButtonElement) {
  node.querySelector<HTMLElement>('.workboard-dag-title-preview')?.hidePopover?.();
}

interface WorkboardDagProps {
  cards: readonly WorkboardCard[];
  people: People;
  /** Links read off the text of the cards. Only drawn. */
  suggested: readonly DagEdge[];
}

/** Linked Workboard cards as a top-down dependency graph, laid out automatically. */
export function WorkboardDag({ cards, people, suggested }: WorkboardDagProps) {
  // Cards change all the time on a busy board. They are laid out again only when a card or a link came or went
  const shape = useMemo(() => JSON.stringify([cards.map(({ id, links }) => ({ id, links })), suggested]), [cards, suggested]);
  const layout = useMemo(() => {
    const [linked, extra] = JSON.parse(shape) as [DagCard[], DagEdge[]];
    return layoutDag(linked, dagSize, extra);
  }, [shape]);
  const byId = useMemo(() => new Map(cards.map((card) => [card.id, card])), [cards]);
  const at = useMemo(() => new Map(layout.nodes.map((node) => [node.card.id, node])), [layout.nodes]);
  const [picked, setFocus] = useState<string>();
  // A picked card can leave the graph, by a search or on the gateway
  const focus = picked !== undefined && at.has(picked) ? picked : undefined;
  const lit = useMemo(() => (focus ? lineage(focus, [...layout.edges, ...layout.suggested]) : undefined), [focus, layout.edges, layout.suggested]);
  // The side panel stays mounted behind the full board, with a graph of its own
  const arrow = `workboard-arrow-${useId().replace(/\W/g, '')}`;
  const words = (count: number, one: string) => `${count} ${one}${count === 1 ? '' : 's'}`;

  if (!layout.nodes.length) {
    return <p role="status" className="board-note type-text">No linked tasks here. Parent, child and blocking links show up as a graph.</p>;
  }
  const width = layout.width + pad * 2;
  const height = layout.height + pad * 2;
  return <>
    <p className="workboard-dag-caption type-small">
      {words(layout.nodes.length, 'linked task')}{layout.unlinked.length > 0 && `, ${layout.unlinked.length} without links not shown`}
      {layout.suggested.length > 0 && `, ${words(layout.suggested.length, 'link')} guessed from the text dotted`}
      {layout.dropped.length > 0 && `, ${words(layout.dropped.length, 'circular link')} left out`}. Pick a task to trace its chain.
    </p>
    <div className="workboard-dag" role="group" aria-label="Task graph" onKeyDown={(event) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (focus) {
        // Used up here, so it does not also stop a reply in the chat
        event.preventDefault();
        event.stopPropagation();
      }
      event.currentTarget.querySelectorAll<HTMLElement>('.workboard-dag-title-preview').forEach((preview) => preview.hidePopover?.());
      setFocus(undefined);
    }}>
      <div className="workboard-dag-canvas" style={{ width, height }}>
        <svg className="workboard-dag-edges" width={width} height={height} aria-hidden="true">
          <defs>
            <marker id={arrow} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M 0 0 L 8 4 L 0 8 z" fill="context-stroke" />
            </marker>
          </defs>
          {[...layout.edges, ...layout.suggested.map((edge) => ({ ...edge, hint: true }))].map((edge: DagEdge & { hint?: boolean }) => {
            const from = at.get(edge.from)!;
            const to = at.get(edge.to)!;
            const on = lit ? lit.has(edge.from) && lit.has(edge.to) : undefined;
            return <path
              key={(edge.hint ? '~' : '') + edge.from + '>' + edge.to}
              className="workboard-dag-edge"
              data-running={byId.get(edge.from)?.status === 'running' || byId.get(edge.to)?.status === 'running' ? '' : undefined}
              data-dim={on === false ? '' : undefined}
              data-lit={on ? '' : undefined}
              data-hint={edge.hint ? '' : undefined}
              markerEnd={`url(#${arrow})`}
              d={edgePath(from, to)}
            />;
          })}
        </svg>
        {layout.nodes.map(({ x, y, card: { id } }) => {
          const card = byId.get(id)!;
          return <button
            key={id}
            type="button"
            className="workboard-dag-node type-small"
            data-status={card.status}
            data-dim={lit && !lit.has(id) ? '' : undefined}
            aria-pressed={focus === id}
            style={{ left: pad + x, top: pad + y, width: dagSize.nodeWidth, height: dagSize.nodeHeight }}
            onClick={() => setFocus(focus === id ? undefined : id)}
            onMouseEnter={(event) => showFullTitle(event.currentTarget)}
            onMouseLeave={(event) => { if (!event.currentTarget.matches(':focus-visible')) hideFullTitle(event.currentTarget); }}
            onFocus={(event) => { if (event.currentTarget.matches(':focus-visible')) showFullTitle(event.currentTarget); }}
            onBlur={(event) => { if (!event.currentTarget.matches(':hover')) hideFullTitle(event.currentTarget); }}
          >
            <span className="workboard-dag-title">{card.title}</span>
            <span className="workboard-dag-meta"><span className="workboard-dag-dot" aria-hidden="true" />{WORKBOARD_LANES[card.status]} · {card.agentId ? people.agent(card.agentId).name : 'Unassigned'}</span>
            <span className="workboard-dag-title-preview type-small" popover="manual" aria-hidden="true">{card.title}</span>
          </button>;
        })}
      </div>
    </div>
  </>;
}
