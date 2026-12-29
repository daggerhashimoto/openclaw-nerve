import { useMemo, useState } from 'react';
import type { WorkboardCard } from '../../../server/lib/workboard-client';
import { dagSize, layoutDag, lineage } from './lib/workboardDag';

type Agents = readonly { id: string; name: string }[];

const pad = 12;

function statusWord(status: string) {
  return status === 'todo' ? 'To do' : status[0].toUpperCase() + status.slice(1);
}

function edgePath(x1: number, y1: number, x2: number, y2: number) {
  const bend = (y2 - y1) / 2;
  return `M ${x1} ${y1} C ${x1} ${y1 + bend}, ${x2} ${y2 - bend}, ${x2} ${y2}`;
}

/** Linked Workboard cards as a top-down dependency graph, laid out automatically. */
export function WorkboardDag({ cards, boardName, agents }: { cards: readonly WorkboardCard[]; boardName: string; agents: Agents }) {
  const layout = useMemo(() => layoutDag(cards), [cards]);
  const [focus, setFocus] = useState<string>();
  const lit = useMemo(() => (focus ? lineage(focus, layout.edges) : undefined), [focus, layout.edges]);
  const at = useMemo(() => new Map(layout.nodes.map((node) => [node.card.id, node])), [layout.nodes]);
  const owner = (id: string | null | undefined) => (id ? agents.find((agent) => agent.id === id)?.name ?? id : 'Unassigned');

  if (!layout.nodes.length) {
    return <p className="workboard-note type-small text-muted-foreground">No linked cards on {boardName}. Parent, child and blocking links show up here.</p>;
  }
  const width = layout.width + pad * 2;
  const height = layout.height + pad * 2;
  return <>
    <p className="workboard-note type-small text-muted-foreground">
      {layout.nodes.length} linked cards{layout.unlinked.length ? `, ${layout.unlinked.length} without links not shown` : ''}{layout.dropped.length ? `, ${layout.dropped.length} circular links left out` : ''}. Select a card to trace its chain.
    </p>
    <div className="workboard-dag" role="group" aria-label={'Card graph for ' + boardName} onKeyDown={(event) => { if (event.key === 'Escape') setFocus(undefined); }}>
      <div className="workboard-dag-canvas" style={{ width, height }}>
        <svg className="workboard-dag-edges" width={width} height={height} aria-hidden="true">
          <defs>
            <marker id="workboard-dag-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M 0 0 L 8 4 L 0 8 z" fill="context-stroke" />
            </marker>
          </defs>
          {layout.edges.map((edge) => {
            const from = at.get(edge.from)!;
            const to = at.get(edge.to)!;
            const on = lit ? lit.has(edge.from) && lit.has(edge.to) : undefined;
            return <path
              key={edge.from + '>' + edge.to}
              className="workboard-dag-edge"
              data-running={from.card.status === 'running' || to.card.status === 'running' ? '' : undefined}
              data-dim={on === false ? '' : undefined}
              data-lit={on ? '' : undefined}
              markerEnd="url(#workboard-dag-arrow)"
              d={edgePath(pad + from.x + dagSize.nodeWidth / 2, pad + from.y + dagSize.nodeHeight, pad + to.x + dagSize.nodeWidth / 2, pad + to.y - 2)}
            />;
          })}
        </svg>
        {layout.nodes.map((node) => <button
          key={node.card.id}
          type="button"
          className="workboard-dag-node"
          data-status={node.card.status}
          data-dim={lit && !lit.has(node.card.id) ? '' : undefined}
          aria-pressed={focus === node.card.id}
          title={node.card.title}
          style={{ left: pad + node.x, top: pad + node.y, width: dagSize.nodeWidth, height: dagSize.nodeHeight }}
          onClick={() => setFocus((current) => (current === node.card.id ? undefined : node.card.id))}
        >
          <span className="workboard-dag-title type-small">{node.card.title}</span>
          <span className="workboard-dag-meta type-small"><span className="workboard-dag-dot" aria-hidden="true" />{statusWord(node.card.status)} · {owner(node.card.agentId)}</span>
        </button>)}
      </div>
    </div>
  </>;
}
