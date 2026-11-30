/**
 * The facade (DESIGN.md, Facade): one row per agent, the agent's name in the display face and
 * its hue, one cell per hour on a mono hour ruler, and at the row's end what the agent is doing
 * now in words. The row's end is the agent's line: it opens the agent's chat, carries Stop for a
 * task run (with its confirm and undo receipt) and the board's `agent:` keys.
 *
 * At the desk the name column is fixed, the hour cells share the work column's width (the pane
 * centred in each) and the words sit in a fixed column at the row's end, in line with the rail
 * below, so every row aligns. On a phone a row is one line (name, then the last six hours) and the
 * words take a second, muted line only while the agent works.
 *
 * A cell is a 10x14 pane inside a hit target (the row unit tall at the desk, 44px tall on phones): a dark pane
 * where the agent worked, nothing but the ruler's tick where nothing ran, a dotted node where
 * there is no data, red where something still failing arose, Cantaloupe where something still
 * waiting on the operator arose, and the live blue on the current hour while the agent works: the
 * agents column's live pane when the session its lead work runs in reports live (it turns while the
 * agent thinks, keeps a writing rhythm while it writes, keeps filling while a tool call runs), and the line
 * then names the tool.
 * Lit cells are buttons ("Linus, 15:00, worked, 1 waiting") that jump to that agent's rows from
 * that hour; in a row the arrow keys move between them. A notch on the ruler marks where the
 * operator last looked.
 */

import { useRef } from 'react';
import { nameHueStyle } from '@/lib/agentColors';
import { timeAgo } from '@/lib/formatting';
import { cn } from '@/lib/utils';
import { ActionButton, ActionError, StopConfirm } from '../AttentionActions';
import { formatClock } from '../briefCopy';
import { ReceiptLine } from '../Receipts';
import { agentNavKey, runItemCommand } from '../itemCommands';
import { useHints, useItemCommands, useTriage } from '../triage';
import { KeyHint } from '../KeyHint';
import { useItemActions, type AttentionActionsConfig, type ItemActionsState } from '../useAttentionActions';
import { MetaSwap, type MetaParts } from '@/components/ui/MetaSwap';
import { MorphPane } from '@/components/ui/MorphPane';
import { getStatusMeta } from '@/features/sessions/statusUtils';
import { paneActivity, paneActivityLabel } from '@/lib/paneState';
import type { GranularAgentState } from '@/types';
import type { AgentLine } from '../buildAgents';
import type { AttentionItem, OpenTarget } from '../types';
import { cellWords, type Facade as FacadeModel, type FacadeCell, type FacadeRow } from './buildFacade';

/** The live state of the session a working line's lead runs in: what its pane and words show. */
export interface LiveWork {
  status: GranularAgentState;
  /** The session's token total, from which the pane's pill reads the writing rate. */
  tokens: number;
}

/** A working line's live work, resolved by the board; null where the session has no live status. */
type LiveOf = (sessionKey: string) => LiveWork | null;

/**
 * The tool words for a line: the tool's name and what it does. The gateway's description often
 * repeats the name ("exec: sleep 25"), which would read "exec exec: sleep 25" after the name.
 */
function toolWords(status: GranularAgentState): MetaParts {
  const meta = getStatusMeta(status);
  if (!meta.name) return meta;
  const prefix = `${meta.name}: `;
  return meta.text.startsWith(prefix) ? { name: meta.name, text: meta.text.slice(prefix.length) } : meta;
}

function since(ts: number | undefined, now: number): string | null {
  if (ts === undefined) return null;
  const age = timeAgo(ts, now);
  return age === 'now' ? 'just now' : age;
}

/**
 * Stop for the task run on a line, with its confirm step; it never opens the chat. A quiet run
 * shows it outright; a healthy one keeps it out of sight at the desk until the row is hovered or
 * focused. While a Stop waits for its undo window the line says so.
 */
function RunStop({ state, compact, reveal, hints }: { state: ItemActionsState; compact: boolean; reveal: boolean; hints: boolean }) {
  const triage = useTriage();
  if (state.actions.primary !== 'stop') return null;
  if (state.pending && triage) {
    return <ReceiptLine entry={state.pending} compact={compact} onUndo={triage.undo} hints={hints} className="min-h-0 border-0 px-0 pl-0" />;
  }
  return (
    <span className={cn('flex shrink-0 flex-col items-end gap-1', reveal && !state.confirming && !hints && 'opacity-0 transition-opacity duration-[120ms] group-hover:opacity-100 group-focus-within:opacity-100')}>
      {state.confirming
        ? <StopConfirm state={state} compact={compact} />
        : <ActionButton state={state} action="stop" variant="text" compact={compact} className="text-[0.8rem]" />}
      {state.error && <ActionError message={state.error} />}
    </span>
  );
}

const PLACEHOLDER: AttentionItem = {
  key: '',
  source: 'tasks',
  sourceId: '',
  kind: 'task-running',
  section: 'progress',
  title: '',
  updatedAt: 0,
  priority: 'normal',
  freshness: 'live',
  open: null,
  detail: {},
};

/**
 * What an agent is doing now, whole: "Native Android app: real ringing and 2 more", with how long.
 * At the desk the words sit a work column away from the row's name, so they lead with the name
 * again in its hue ("Gizmo · replying on cli"), as the rail's Done rows do.
 */
function Doing({ line, now, muted = false, named = false, hue, tool }: { line: AgentLine; now: number; muted?: boolean; named?: boolean; hue?: string; tool?: MetaParts | null }) {
  const age = since(line.since, now);
  const quietFor = line.quietSince !== undefined ? timeAgo(line.quietSince, now) : null;
  const who = named && line.agentId ? (
    <>
      <span className={cn('font-display font-semibold', hue ? 'name-hued' : 'text-foreground')} style={nameHueStyle(hue)} data-testid="agent-line-name">
        {line.name}
      </span>
      <span className="text-muted-foreground">{' · '}</span>
    </>
  ) : null;
  if (line.state === 'idle') {
    return (
      <span className="min-w-0">
        {who}
        <span className="text-muted-foreground">idle</span>
      </span>
    );
  }
  const ageEl = line.state === 'working' && age ? <span className="shrink-0 pl-1.5 font-mono tabular text-live-text">{age}</span> : null;
  if (tool) {
    // What the lead session is doing right now, as the agents column says it. The tool words give
    // way first (down to nothing) so the row keeps one line, the age stays whole and the task
    // words only wrap once the tool has gone.
    return (
      <span className={cn('flex min-w-0 items-baseline', muted ? 'text-muted-foreground' : 'text-foreground')}>
        <span className="min-w-0">
          {who}
          {line.activity}
          {line.more > 0 && <span className="text-muted-foreground">{` and ${line.more} more`}</span>}
        </span>
        <span className="flex min-w-0 shrink-[1000] items-baseline">
          <span aria-hidden="true" className="shrink-0 whitespace-pre text-muted-foreground">{' · '}</span>
          <MetaSwap name={tool.name} text={tool.text} className="facade-tool min-w-0 max-w-[14rem] text-muted-foreground" />
        </span>
        {ageEl}
      </span>
    );
  }
  return (
    <span className={cn('min-w-0', muted ? 'text-muted-foreground' : 'text-foreground')}>
      {who}
      {line.activity}
      {line.more > 0 && <span className="text-muted-foreground">{` and ${line.more} more`}</span>}
      {ageEl}
      {quietFor && (
        <span className="pl-1.5">
          quiet <span className="font-mono tabular">{quietFor}</span>
        </span>
      )}
    </span>
  );
}

/** The row's end: the agent's line, which opens its chat and holds Stop for a task run. */
function LineEnd({
  line,
  now,
  compact,
  hue,
  live,
  onOpen,
  actions,
  hints,
}: {
  line: AgentLine;
  now: number;
  compact: boolean;
  hue?: string;
  live: LiveWork | null;
  onOpen: (target: OpenTarget) => void;
  actions: AttentionActionsConfig;
  hints: boolean;
}) {
  const navKey = agentNavKey(line);
  // Phones give the words their own muted line under the cells.
  // A line without a task run still answers o; its stop state is never shown.
  const actionState = useItemActions(line.stopItem ?? PLACEHOLDER, line.stopItem ? actions : undefined);
  // The keycaps and the board's commands follow the line, not the run behind it.
  const state: ItemActionsState = { ...actionState, itemKey: navKey };
  useItemCommands(navKey, (command) => {
    if (command === 'stop') return Boolean(line.stopItem) && runItemCommand('stop', { state, open: true });
    if (command === 'open') {
      if (!line.open) return false;
      onOpen(line.open);
      return true;
    }
    return false;
  });
  const target = line.open;
  return (
    <span className={cn('facade-end flex min-w-0 items-center gap-2', compact && 'facade-doing')}>
      <button
        type="button"
        data-nav-head=""
        disabled={!target}
        onClick={() => { if (target) onOpen(target); }}
        aria-label={line.agentId && target?.type === 'session' ? `Open ${line.name}'s chat` : `Open ${line.activity ?? line.name}`}
        className={cn(
          'flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-[3px] text-left text-[0.867rem] leading-snug transition-colors duration-[120ms] hover:bg-raised focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:cursor-default',
          compact ? 'min-h-[2.933rem] px-1 py-1.5' : 'min-h-[var(--row-unit)] px-1.5 py-1',
        )}
      >
        <Doing line={line} now={now} muted={compact} named={!compact} hue={hue} tool={live ? toolWords(live.status) : null} />
        <KeyHint show={hints && Boolean(target)} k="o" />
      </button>
      {line.stopItem && (
        <RunStop state={state} compact={compact} reveal={!compact && line.state !== 'quiet'} hints={hints} />
      )}
    </span>
  );
}

function CellMark({ cell, live, liveKey }: { cell: FacadeCell; live?: LiveWork | null; liveKey?: string }) {
  switch (cell.state) {
    case 'quiet':
      return <span aria-hidden="true" className="facade-tick" />;
    case 'nodata':
      return <span aria-hidden="true" className="facade-nodata" />;
    case 'worked':
      return <span aria-hidden="true" className="pane" data-state="off" />;
    case 'failing':
      return <span aria-hidden="true" className="pane" data-state="error" />;
    case 'waiting':
      return <span aria-hidden="true" className="pane" data-state="operator" />;
    case 'live':
      // The current hour of a working agent: the agents column's live pane, which also says what the
      // work is (thinking, writing, a tool call). Keyed by the session, so a new lead starts it fresh.
      return live
        ? <MorphPane key={liveKey} state="live" activity={paneActivity(live.status)} toolSeq={live.status.toolSeq} tokens={live.tokens} />
        : <span aria-hidden="true" className="pane" data-state="live" />;
  }
}

function clock(at: number): string {
  return formatClock(at);
}

function Cells({
  row,
  live,
  onCell,
}: {
  row: FacadeRow;
  live: LiveWork | null;
  onCell: (row: FacadeRow, cell: FacadeCell) => void;
}) {
  const liveKey = row.line?.liveSessionKey;
  const ref = useRef<HTMLSpanElement>(null);
  const lit = row.cells.filter((cell) => cell.state !== 'quiet' && cell.state !== 'nodata');
  // One cell per row is in the tab order (the latest lit one); the arrow keys reach the rest.
  const tabbable = lit.at(-1)?.hour;
  const move = (event: React.KeyboardEvent) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    const buttons = [...(ref.current?.querySelectorAll<HTMLButtonElement>('button') ?? [])];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (index < 0) return;
    event.preventDefault();
    buttons[Math.min(buttons.length - 1, Math.max(0, index + (event.key === 'ArrowRight' ? 1 : -1)))]?.focus();
  };
  return (
    <span ref={ref} className="facade-cells" onKeyDown={move}>
      {row.cells.map((cell) => {
        const words = cellWords(cell);
        const doing = cell.state === 'live' && live ? paneActivityLabel(paneActivity(live.status), live.status.toolName).toLowerCase() : null;
        const label = `${row.name}, ${clock(cell.at)}, ${doing ? `${words}, ${doing}` : words}`;
        if (cell.state === 'quiet') {
          return <span key={cell.hour} className="facade-cell" data-state="quiet"><CellMark cell={cell} /></span>;
        }
        if (cell.state === 'nodata') {
          return (
            <span key={cell.hour} className="facade-cell" data-state="nodata" role="img" aria-label={`${row.name}, ${clock(cell.at)}, No data`} title="No data">
              <CellMark cell={cell} />
            </span>
          );
        }
        return (
          <button
            key={cell.hour}
            type="button"
            className="facade-cell"
            data-state={cell.state}
            data-testid="facade-cell"
            aria-label={label}
            title={label}
            tabIndex={cell.hour === tabbable ? 0 : -1}
            onClick={() => onCell(row, cell)}
          >
            <CellMark cell={cell} live={live} liveKey={liveKey} />
          </button>
        );
      })}
    </span>
  );
}

function RowView({
  row,
  now,
  compact,
  hueFor,
  liveOf,
  onOpen,
  actions,
  onCell,
}: {
  row: FacadeRow;
  now: number;
  compact: boolean;
  hueFor: (agentId: string) => string;
  liveOf?: LiveOf;
  onOpen: (target: OpenTarget) => void;
  actions: AttentionActionsConfig;
  onCell: (row: FacadeRow, cell: FacadeCell) => void;
}) {
  const line = row.line;
  // Only a working line whose lead session is itself live says what the work is.
  const live = line?.state === 'working' && line.liveSessionKey ? liveOf?.(line.liveSessionKey) ?? null : null;
  const navKey = line ? agentNavKey(line) : undefined;
  const hints = useHints(navKey) && !compact;
  const hue = row.agentId ? hueFor(row.agentId) : undefined;
  const name = (
    <span
      className={cn('facade-name min-w-0 truncate', row.agentId ? cn('font-display font-semibold', hue ? 'name-hued' : 'text-foreground') : 'text-[0.867rem] text-muted-foreground')}
      style={nameHueStyle(hue)}
      title={row.name}
    >
      {row.name}
    </span>
  );
  const end = line
    ? <LineEnd line={line} now={now} compact={compact} hue={hue} live={live} onOpen={onOpen} actions={actions} hints={hints} />
    : <span />;
  return (
    <li
      data-testid={line ? 'agent-line' : 'facade-row'}
      data-state={line?.state ?? 'idle'}
      data-nav-key={line && (line.open || line.stopItem) ? navKey : undefined}
      data-nav-current={hints || undefined}
      className={cn('facade-row group', hints && 'rounded-[3px] outline-1 outline-offset-1 outline-border')}
    >
      {compact ? (
        // One line on a phone: the name, then the hours. What the agent is doing takes a second,
        // muted line only while it works.
        <>
          {name}
          <Cells row={row} live={live} onCell={onCell} />
          {line && line.state !== 'idle' && end}
        </>
      ) : (
        <>
          {name}
          <Cells row={row} live={live} onCell={onCell} />
          {end}
        </>
      )}
    </li>
  );
}

export function Facade({
  facade,
  now,
  compact,
  hueFor,
  liveOf,
  onOpen,
  actions,
  onCell,
}: {
  facade: FacadeModel;
  now: number;
  compact: boolean;
  hueFor: (agentId: string) => string;
  /** The live state of a working line's lead session; without it the current hour is the plain live pane. */
  liveOf?: LiveOf;
  onOpen: (target: OpenTarget) => void;
  actions: AttentionActionsConfig;
  onCell: (row: FacadeRow, cell: FacadeCell) => void;
}) {
  if (facade.rows.length === 0) return null;
  const style = { '--facade-cells': facade.hours.length } as React.CSSProperties;
  return (
    <section
      aria-label="Agents today"
      data-testid="attention-facade"
      data-lights-out={facade.lightsOut || undefined}
      className={cn('facade', compact && 'facade-phone')}
      style={style}
    >
      <div className="facade-ruler" aria-hidden="true">
        <span />
        <span className="facade-cells facade-marks">
          {facade.hours.map((hour) => {
            const label = facade.labels.find((entry) => entry.hour === hour);
            return <span key={hour} className="facade-label">{label?.text ?? ''}</span>;
          })}
          {facade.notch && (
            <span
              className="facade-notch"
              data-testid="facade-notch"
              title={`You looked at ${formatClock(facade.notch.at)}`}
              style={{ '--notch': facade.notch.cells } as React.CSSProperties}
            />
          )}
        </span>
      </div>
      {facade.notch && <p className="sr-only">{`You last looked at ${formatClock(facade.notch.at)}.`}</p>}
      <ul className="m-0 flex list-none flex-col p-0" aria-label="Agents">
        {facade.rows.map((row) => (
          <RowView key={row.key} row={row} now={now} compact={compact} hueFor={hueFor} liveOf={liveOf} onOpen={onOpen} actions={actions} onCell={onCell} />
        ))}
      </ul>
      <span className="sr-only">{`Hours from ${facade.firstClock} to now.`}</span>
    </section>
  );
}
