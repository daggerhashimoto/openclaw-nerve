import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { ChevronLeft, Network, RefreshCw, SquareKanban } from 'lucide-react';
import { AgentKey, PersonKey } from '@/components/ui/AgentKey';
import { ToolButton } from '@/components/ui/ToolButton';
import { WordButton } from '@/components/ui/WordButton';
import { useAgents, type KnownAgent } from '@/features/sessions/useAgents';
import { PanelBar, PanelScroll, PanelSearch } from '@/features/workspace/panel';
import { useBackHandler } from '@/hooks/useBackHandler';
import { useMinute } from '@/hooks/useMinute';
import { formatClock, formatDate } from '@/lib/timeWords';
import { LaneNames } from './LaneNames';
import { WorkboardDag } from './WorkboardDag';
import { useWorkboard, type Workboard } from './hooks/useWorkboard';
import { People } from './lib/people';
import { NERVE_BOARD, WORKBOARD_LANES, WORKBOARD_STATUSES, type CardChange, type WorkboardCard, type WorkboardStatus } from './lib/workboard';
import { cardKey, type DagEdge } from './lib/workboardDag';
import { inferDeps } from './lib/workboardDeps';
import './board.css';
import './workboard.css';

const ORDER = Object.keys(WORKBOARD_LANES) as WorkboardStatus[];
const PAGE = 50;

function SourcePicker({ board }: { board: Workboard }) {
  const { boardId, boards, setBoardId } = board;
  // Board IDs are opaque: neither the local option nor All can collide with a real board.
  const selected = boardId === NERVE_BOARD ? 'nerve' : boardId === null ? 'all' : `board:${boardId}`;
  return (
    <select className="select workboard-source" aria-label="Task source" value={selected} onChange={(event) => {
      const value = event.target.value;
      setBoardId(value === 'nerve' ? NERVE_BOARD : value === 'all' ? null : value.slice('board:'.length));
    }}>
      <option value="all">All boards</option>
      <optgroup label="OpenClaw Workboard">
        {boards.map(({ id, name }) => <option key={id} value={`board:${id}`}>{name}</option>)}
      </optgroup>
      <option value="nerve">Nerve</option>
    </select>
  );
}

interface WorkboardViewProps {
  active?: boolean;
  stacked?: boolean;
  onOpenBoard?: () => void;
  localRequest?: string | number | Event | null;
  children: (source: ReactNode) => ReactNode;
}

/** Mount just the selected source. Workboard cards never enter the local edit, proposal or drag paths: their owner and status are written to the gateway that holds them. */
export function WorkboardView({ active = true, stacked = false, onOpenBoard, localRequest, children }: WorkboardViewProps) {
  const board = useWorkboard(active);
  const { available, boardId, setBoardId, scopeKey } = board;
  const handled = useRef<WorkboardViewProps['localRequest']>(null);
  useLayoutEffect(() => {
    if (localRequest != null && localRequest !== handled.current) setBoardId(NERVE_BOARD);
    handled.current = localRequest;
  }, [localRequest, setBoardId]);

  if (!available || boardId === NERVE_BOARD) {
    // While a gateway is reconnecting, don't replace a local form or drag once it has been used.
    const stay = boardId === NERVE_BOARD ? undefined : () => setBoardId(NERVE_BOARD);
    return (
      <div key={scopeKey} className="contents" onPointerDownCapture={stay} onKeyDownCapture={stay} onClickCapture={stay}>
        {children(available ? <SourcePicker board={board} /> : null)}
      </div>
    );
  }
  return <RemoteBoard key={scopeKey} active={active} board={board} stacked={stacked} onOpenBoard={onOpenBoard} />;
}

interface CardList {
  agents: readonly KnownAgent[];
  names: ReadonlyMap<string, string>;
  people: People;
}

function matches(card: WorkboardCard, query: string, { names, people }: CardList) {
  const contains = (word?: string) => word?.toLowerCase().includes(query);
  return contains(card.title) || contains(card.agentId) || contains(names.get(card.boardId)) || contains(card.id)
    || contains(card.boardId) || contains(WORKBOARD_LANES[card.status]) || contains(card.priority) || card.labels.some(contains)
    || (card.agentId && contains(people.agent(card.agentId).name)) || contains(card.notes);
}

/** Links read off the text of the cards, board by board: an id says which card only within its board. */
function guessLinks(cards: readonly WorkboardCard[]): DagEdge[] {
  return [...new Set(cards.map(({ boardId }) => boardId))].flatMap((boardId) => (
    inferDeps(cards.filter((card) => card.boardId === boardId))
      .map(({ from, to }) => ({ from: cardKey(boardId, from), to: cardKey(boardId, to) }))
  ));
}

interface RemoteBoardProps {
  active: boolean;
  board: Workboard;
  stacked: boolean;
  onOpenBoard?: () => void;
}

function RemoteBoard({ active, board, stacked, onOpenBoard }: RemoteBoardProps) {
  const { boards, cards, all, boardId, showDone, setShowDone, doneCount, unfinishedCount, waiting, loading, progress, refreshing, error, refresh, canMove, canAssign, change } = board;
  const agents = useAgents();
  const list = useMemo(() => ({ agents, names: new Map(boards.map(({ id, name }) => [id, name])), people: new People(agents) }), [boards, agents]);
  const [search, setSearch] = useState('');
  const query = search.trim().toLowerCase();
  // Names matter to a search only. Without one a new session elsewhere does not lay the graph out again
  const words = query ? list : null;
  const shown = useMemo(() => (words ? cards.filter((card) => matches(card, query, words)) : cards), [cards, query, words]);
  const lanes = useMemo(() => {
    const groups = new Map<WorkboardStatus, WorkboardCard[]>();
    for (const card of shown) {
      const lane = groups.get(card.status);
      if (lane) lane.push(card);
      else groups.set(card.status, [card]);
    }
    return ORDER.filter((status) => groups.has(status)).map((status) => {
      const items = groups.get(status)!;
      return { status, title: WORKBOARD_LANES[status], count: items.length, items };
    });
  }, [shown]);

  const [graph, setGraph] = useState(false);
  // Laid out once the board is read in full, not again for each page of it. Links are looked for
  // among all tasks: a step can wait for one that is Done and not on show.
  const drawn = graph && !progress && lanes.length > 0;
  const suggested = useMemo(() => (drawn ? guessLinks(all) : null), [drawn, all]);

  const [selection, setSelection] = useState<Pick<WorkboardCard, 'boardId' | 'id'> | null>(null);
  // One moved to Done stays open, though the list no longer shows it
  const selected = selection && all.find((card) => card.id === selection.id && card.boardId === selection.boardId);
  // A failed or cut first read withdraws its partial cards. Reveal what the list says, not a missing-task page.
  if ((error || waiting) && selection && !selected) setSelection(null);
  /* One change at a time. What came of it is told here, so it is not lost with the page of the task. */
  const [saving, setSaving] = useState<Saving | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const save = async (card: WorkboardCard, next: CardChange) => {
    if (saving) return;
    setSaving({ id: card.id, ...next });
    setProblem(null);
    const why = await change(card, next);
    setSaving(null);
    if (why) setProblem(`${card.title}: ${why}`);
  };

  const opener = useRef<HTMLButtonElement | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const open = useCallback(({ id, boardId }: WorkboardCard, button: HTMLButtonElement) => {
    opener.current = button;
    setProblem(null);
    setSelection({ id, boardId });
  }, []);
  const close = useCallback(() => setSelection(null), []);
  useBackHandler(active && selection !== null, close);
  useEffect(() => {
    if (selection || !opener.current) return;
    if (active) {
      const target = opener.current.isConnected ? opener.current : root.current?.querySelector('select');
      target?.focus({ preventScroll: true });
    }
    opener.current = null;
  }, [selection, active]);

  const scroller = useRef<HTMLDivElement>(null);
  const pageKey = JSON.stringify([boardId, query]);
  const done = progress ? `${doneCount}+` : loading || waiting ? '…' : doneCount;
  return (
    <div ref={root} className="task-board workboard" data-stacked={stacked ? '' : undefined}>
      <div className="workboard-list" inert={selection ? true : undefined}>
        <header className="workboard-tools" data-column-head="">
          {!stacked && <h1 className="type-heading">Tasks</h1>}
          <SourcePicker board={board} />
          {onOpenBoard && <ToolButton icon={SquareKanban} label="Open board" word className="open-board" onClick={onOpenBoard} />}
          <PanelSearch label="Search tasks" value={search} onChange={setSearch} />
          <ToolButton pressed={showDone} label="Show completed" onClick={() => setShowDone(!showDone)}
            word={<>Done <span className="min-w-[5ch] tabular-nums">{done}</span></>} />
          <ToolButton icon={Network} pressed={graph} label="Show as a graph" onClick={() => setGraph(!graph)} />
          <ToolButton icon={RefreshCw} label="Refresh Workboard" disabled={refreshing || loading || waiting} onClick={refresh} />
        </header>
        <p className="workboard-summary type-small">
          OpenClaw Workboard{!canMove && !canAssign && ' · Read-only'}
          {!error && !waiting && <span role="status" className="tabular-nums">
            {progress ? ` · Read ${progress.read} of ${progress.total} · ${unfinishedCount} open so far`
              : loading ? ' · Loading…' : ` · ${unfinishedCount} open`}
          </span>}
        </p>
        {error && <p role="alert" className="board-note type-small">{cards.length > 0 && 'Showing the last available tasks. '}{error}{' '}
          <WordButton disabled={refreshing} onClick={refresh}>Retry</WordButton></p>}
        {!selection && problem && <p role="alert" className="board-note type-small text-red-text">{problem}</p>}
        {waiting && <p role="status" className="board-note type-text">Not connected. These tasks load once the line is back.</p>}
        {lanes.length === 0 && !waiting && !loading && !progress && !error && (
          <p role="status" className="board-note type-text">
            {query ? 'No matching tasks.' : !showDone && doneCount ? 'All tasks are done.' : 'No tasks on this board.'}
          </p>
        )}
        {graph && progress && <p className="board-note type-text">The graph shows once all tasks are read.</p>}
        {suggested && <WorkboardDag cards={shown} all={all} people={list.people} suggested={suggested} />}
        {!graph && !stacked && lanes.length > 1 && <LaneNames lanes={lanes} scroller={scroller} />}
        {!graph && lanes.length > 0 && (
          <div className="board-scroll" key={pageKey} ref={scroller}>
            <div className="board-lanes" style={{ '--lanes': lanes.length } as CSSProperties}>
              {lanes.map(({ status, items }) => <WorkboardLane key={status} status={status} cards={items} list={list} onOpen={open} />)}
            </div>
          </div>
        )}
      </div>
      {selection && (
        <WorkboardDetails card={selected ?? undefined} list={list} onClose={close} problem={problem} saving={saving}
          onMove={canMove ? save : undefined} onAssign={canAssign ? save : undefined} />
      )}
    </div>
  );
}

function WorkboardLane({ status, cards, list, onOpen }: {
  status: WorkboardStatus;
  cards: WorkboardCard[];
  list: CardList;
  onOpen: (card: WorkboardCard, button: HTMLButtonElement) => void;
}) {
  const [limit, setLimit] = useState(PAGE);
  const more = cards.length - limit;
  const firstNew = useRef<number | null>(null);
  const lane = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (firstNew.current === null) return;
    const button = lane.current?.children[firstNew.current];
    if (button instanceof HTMLButtonElement) button.focus();
    firstNew.current = null;
  }, [limit]);
  return (
    <section className="board-lane" data-lane={status} aria-label={WORKBOARD_LANES[status]}>
      <div className="lane-head" data-column-head="">
        <h2 className="type-card flex-1">{WORKBOARD_LANES[status]}</h2>
        <span className="type-mono">{cards.length}</span>
      </div>
      <div ref={lane} className="lane-cards paper-graph">
        {(cards.length > limit ? cards.slice(0, limit) : cards).map((card) => {
          const person = card.agentId ? list.people.agent(card.agentId) : null;
          const light = status === 'running' ? 'live' : status === 'blocked' || status === 'review' ? 'operator' : 'off';
          return (
            <button type="button" key={JSON.stringify([card.boardId, card.id])} className="workboard-card surface-plate" data-edge={light === 'off' ? undefined : light}
              onClick={(event) => onOpen(card, event.currentTarget)}>
              {person ? <AgentKey decorative agentId={card.agentId} name={person.name} letters={person.letters} state={light} /> : <PersonKey decorative who="nobody" />}
              <span className="min-w-0">
                <span className="type-card workboard-title">{card.title}</span>
                <span className="type-small block truncate">{person?.name ?? 'Unassigned'} · {list.names.get(card.boardId) ?? card.boardId} · {WORKBOARD_LANES[status]}</span>
              </span>
            </button>
          );
        })}
        {more > 0 && (
          <p className="lane-note type-small">
            <WordButton onClick={() => { firstNew.current = limit; setLimit(limit + PAGE); }}>Show {Math.min(PAGE, more)} more</WordButton>, {more} to go
          </p>
        )}
      </div>
    </section>
  );
}

type Saving = { id: string } & CardChange;
type Save = (card: WorkboardCard, change: CardChange) => Promise<void>;

interface WorkboardDetailsProps {
  card?: WorkboardCard;
  list: CardList;
  onClose: () => void;
  saving: Saving | null;
  problem: string | null;
  /** Left out while the gateway does not take the change: the page then only says how it stands. */
  onMove?: Save;
  onAssign?: Save;
}

function WorkboardDetails({ card, list, onClose, saving, problem, onMove, onAssign }: WorkboardDetailsProps) {
  const now = useMinute();
  const back = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => { back.current?.focus(); }, []);
  const person = card?.agentId ? list.people.agent(card.agentId) : null;
  const mine = saving?.id === card?.id ? saving : null;
  const status = mine && 'status' in mine ? mine.status : card?.status;
  const owner = (mine && 'agentId' in mine ? mine.agentId : card?.agentId) ?? '';
  const when = (at: number) => `${formatDate(at, now)} at ${formatClock(at)}`;
  return (
    <aside className="board-aside" aria-label={card?.title ?? 'Task details'} data-owns-escape="" onKeyDown={(event) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }}>
      <PanelBar><ToolButton ref={back} label="Back to tasks" icon={ChevronLeft} word onClick={onClose} /></PanelBar>
      <PanelScroll className="workboard-details">
        {!card ? <p role="status">This task is no longer on this list.</p> : (
          <>
            <h2 className="type-title">{card.title}</h2>
            <dl className="type-text">
              <dt>Status</dt><dd>{onMove ? (
                <select className="select" aria-label="Status" value={status} disabled={saving !== null && !mine}
                  onChange={(event) => void onMove(card, { status: event.target.value as WorkboardStatus })}>
                  {WORKBOARD_STATUSES.map((value) => <option key={value} value={value}>{WORKBOARD_LANES[value]}</option>)}
                </select>
              ) : WORKBOARD_LANES[card.status]}</dd>
              <dt>Board</dt><dd>{list.names.get(card.boardId) ?? card.boardId}</dd>
              <dt>Agent</dt><dd>{onAssign ? (
                <select className="select" aria-label="Agent" value={owner} disabled={saving !== null && !mine}
                  onChange={(event) => void onAssign(card, { agentId: event.target.value || null })}>
                  <option value="">Unassigned</option>
                  {person && !list.agents.some(({ id }) => id === card.agentId) && <option value={card.agentId}>{person.name}</option>}
                  {list.agents.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
                </select>
              ) : person ? <><AgentKey decorative size={22} agentId={card.agentId} name={person.name} letters={person.letters} /> {person.name} ({card.agentId})</> : 'Unassigned'}</dd>
              <dt>Priority</dt><dd>{card.priority}</dd>
              {card.labels.length > 0 && <><dt>Labels</dt><dd>{card.labels.join(', ')}</dd></>}
              <dt>Task ID</dt><dd>{card.id}</dd>
              {card.createdAt > 0 && <><dt>Created</dt><dd>{when(card.createdAt)}</dd></>}
              {card.updatedAt > 0 && <><dt>Updated</dt><dd>{when(card.updatedAt)}</dd></>}
            </dl>
            {mine && <p role="status" className="type-small">Saving…</p>}
            {problem && <p role="alert" className="type-small text-red-text">{problem}</p>}
            {card.notes && <><h3 className="type-card">Notes</h3><p className="type-text whitespace-pre-wrap">{card.notes}</p></>}
          </>
        )}
      </PanelScroll>
    </aside>
  );
}
