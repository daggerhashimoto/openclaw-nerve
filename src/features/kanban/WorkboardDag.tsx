import { useEffect, useMemo, useState } from 'react';
import type { WorkboardCard } from '../../../server/lib/workboard-client';
import { dagSize, layoutDag, lineage, type DagEdge } from './lib/workboardDag';

type Agents = readonly { id: string; name: string }[];

const pad = 12;
const units = (value: number) => `calc(${value} * var(--u))`;


/** What can be done to a card straight from the graph. Each returns once the change is saved. */
export interface DagActions {
  comment?: (id: string, body: string) => Promise<void>;
  reassign?: (id: string, agentId: string | null) => Promise<void>;
}

/** Comment on the selected card or hand it to another agent, next to the card itself. */
function DagPanel({ card, agents, actions, left, top, onOpen, onClose }: { card: WorkboardCard; agents: Agents; actions: DagActions; left: number; top: number; onOpen?: (id: string) => void; onClose: () => void }) {
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState('');
  useEffect(() => { setBody(''); setSaid(''); }, [card.id]);
  const run = async (what: string, work: () => Promise<void>) => {
    setBusy(true); setSaid('');
    try { await work(); setSaid(what); } catch (error) { setSaid('Not saved. ' + (error instanceof Error ? error.message : String(error))); } finally { setBusy(false); }
  };
  const known = !card.agentId || agents.some((agent) => agent.id === card.agentId);
  return <div className="workboard-dag-panel" role="dialog" aria-label={'Act on ' + card.title} style={{ left: units(left), top: units(top) }} onClick={(event) => event.stopPropagation()} onDoubleClick={(event) => event.stopPropagation()}>
    <div className="workboard-dag-panel-head type-small"><span className="workboard-dag-panel-title">{card.title}</span><button type="button" className="workboard-dag-panel-x" aria-label="Close" onClick={onClose}>×</button></div>
    {actions.reassign && <label className="workboard-dag-panel-row type-small">Agent
      <select disabled={busy} value={card.agentId ?? ''} onChange={(event) => { const next = event.target.value || null; void run(next ? 'Assigned to ' + (agents.find((a) => a.id === next)?.name ?? next) : 'Unassigned', () => actions.reassign!(card.id, next)); }}>
        <option value="">Unassigned</option>
        {!known && <option value={card.agentId ?? ''}>{card.agentId}</option>}
        {agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
      </select>
    </label>}
    {actions.comment && <form className="workboard-dag-panel-form" onSubmit={(event) => { event.preventDefault(); const text = body.trim(); if (text) void run('Comment added', async () => { await actions.comment!(card.id, text); setBody(''); }); }}>
      <textarea className="type-small" rows={3} placeholder="Comment" aria-label="Comment" value={body} disabled={busy} onChange={(event) => setBody(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) event.currentTarget.form?.requestSubmit(); }} />
      <div className="workboard-dag-panel-row">
        {onOpen && <button type="button" className="workboard-dag-panel-link type-small" onClick={() => onOpen(card.id)}>Open</button>}
        <button type="submit" className="workboard-dag-panel-send type-small" disabled={busy || !body.trim()}>Comment</button>
      </div>
    </form>}
    {said && <p className="workboard-dag-panel-said type-small" role="status">{said}</p>}
  </div>;
}

function statusWord(status: string) {
  return status === 'todo' ? 'To do' : status[0].toUpperCase() + status.slice(1);
}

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

/** Linked Workboard cards as a top-down dependency graph, laid out automatically. */
export function WorkboardDag({ cards, boardName, agents, suggested = [], onOpen, loose = false, actions }: { actions?: DagActions; cards: readonly WorkboardCard[]; boardName: string; agents: Agents; suggested?: readonly DagEdge[]; onOpen?: (id: string) => void; loose?: boolean }) {
  const layout = useMemo(() => layoutDag(cards, dagSize, suggested, { loose }), [cards, suggested, loose]);
  const [focus, setFocus] = useState<string>();
  const lit = useMemo(() => (focus ? lineage(focus, [...layout.edges, ...layout.suggested]) : undefined), [focus, layout.edges, layout.suggested]);
  const at = useMemo(() => new Map(layout.nodes.map((node) => [node.card.id, node])), [layout.nodes]);
  const owner = (id: string | null | undefined) => (id ? agents.find((agent) => agent.id === id)?.name ?? id : 'Unassigned');

  if (focus !== undefined && !at.has(focus)) setFocus(undefined);

  if (!layout.nodes.length) {
    return <p className="workboard-dag-caption type-small text-muted-foreground">No linked cards on {boardName}. Parent, child and blocking links show up here.</p>;
  }
  const width = layout.width + pad * 2;
  const height = layout.height + pad * 2;
  return <>
    <p className="workboard-dag-caption type-small text-muted-foreground">
      {layout.nodes.length} linked cards{layout.unlinked.length ? `, ${layout.unlinked.length} without links not shown` : ''}{layout.suggested.length ? `, ${layout.suggested.length} inferred links dashed` : ''}{layout.dropped.length ? `, ${layout.dropped.length} circular links left out` : ''}. Select a card to trace its chain.
    </p>
    <div className="workboard-dag" role="group" aria-label={'Card graph for ' + boardName} onKeyDown={(event) => {
      if (event.key !== 'Escape') return;
      event.currentTarget.querySelectorAll<HTMLElement>('.workboard-dag-title-preview').forEach((preview) => preview.hidePopover?.());
      setFocus(undefined);
    }}>
      <div className="workboard-dag-canvas" style={{ width: units(width), height: units(height) }}>
        <svg className="workboard-dag-edges" width="100%" height="100%" viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
          <defs>
            <marker id="workboard-dag-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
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
              data-running={from.card.status === 'running' || to.card.status === 'running' ? '' : undefined}
              data-dim={on === false ? '' : undefined}
              data-lit={on ? '' : undefined}
              data-hint={edge.hint ? '' : undefined}
              markerEnd="url(#workboard-dag-arrow)"
              d={edgePath(from, to)}
            />;
          })}
        </svg>
        {layout.nodes.map((node) => <button
          key={node.card.id}
          type="button"
          className="workboard-dag-node type-small"
          data-status={node.card.status}
          data-dim={lit && !lit.has(node.card.id) ? '' : undefined}
          aria-pressed={focus === node.card.id}
          style={{ left: units(pad + node.x), top: units(pad + node.y), width: units(dagSize.nodeWidth), height: units(dagSize.nodeHeight) }}
          onClick={() => setFocus((current) => (current === node.card.id ? undefined : node.card.id))}
          onMouseEnter={(event) => showFullTitle(event.currentTarget)}
          onMouseLeave={(event) => { if (!event.currentTarget.matches(':focus-visible')) hideFullTitle(event.currentTarget); }}
          onFocus={(event) => { if (event.currentTarget.matches(':focus-visible')) showFullTitle(event.currentTarget); }}
          onBlur={(event) => { if (!event.currentTarget.matches(':hover')) hideFullTitle(event.currentTarget); }}
          onDoubleClick={onOpen && (() => onOpen(node.card.id))}
        >
          <span className="workboard-dag-title">{node.card.title}</span>
          <span className="workboard-dag-meta" title={owner(node.card.agentId)}><span className="workboard-dag-dot" aria-hidden="true" />{statusWord(node.card.status)} · <span className="workboard-dag-owner">{owner(node.card.agentId)}</span></span>
          <span className="workboard-dag-title-preview type-small" popover="manual" aria-hidden="true">{node.card.title}</span>
        </button>)}
        {actions && focus && at.get(focus) && (() => {
          const node = at.get(focus)!;
          const left = Math.max(0, Math.min(pad + node.x, width - 260));
          return <DagPanel card={node.card} agents={agents} actions={actions} onOpen={onOpen} onClose={() => setFocus(undefined)} left={left} top={pad + node.y + dagSize.nodeHeight + 6} />;
        })()}
      </div>
    </div>
  </>;
}
