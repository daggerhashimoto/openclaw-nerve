import { useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { ChevronRight, List, Network, RotateCw } from 'lucide-react';
import { WorkboardDag, type DagActions } from './WorkboardDag';
import { hasParent } from './lib/workboardDag';
import { inferDeps, triagePatches } from './lib/workboardDeps';
import { WordButton } from '@/components/ui/WordButton';
import { fetchGatewayRoute } from '@/lib/gatewayMethods';
import type { WorkboardBoard, WorkboardCard, WorkboardCardList } from '../../../server/lib/workboard-client';
import './workboard.css';

const statuses = ['triage', 'backlog', 'todo', 'scheduled', 'ready', 'running', 'review', 'blocked', 'done'] as const;
const limit = 200;

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetchGatewayRoute('/api/workboard/' + path, init);
  const data = await response.json();
  if (data?.code === 'gateway_unsupported') throw new Error('Workboard is not available on this gateway.');
  if (!response.ok || data?.ok !== true) throw new Error('The gateway could not complete the Workboard request.');
  return data;
}

function message(error: unknown) {
  return error instanceof Error ? error.message : 'Workboard request failed.';
}

const appliedKey = 'nerve.workboard.triageDeps.applied';

function readApplied() {
  try {
    return new Set<string>(JSON.parse(localStorage.getItem(appliedKey) ?? '[]'));
  } catch {
    return new Set<string>();
  }
}

type Agents = readonly { id: string; name: string }[];
type View = 'list' | 'graph';

function Failure({ text, retryWord, onRetry }: { text: string; retryWord: string; onRetry: () => void }) {
  return <div className="workboard-note">
    <p role="alert" className="type-small text-red-text">{text}</p>
    <WordButton tone="ink" className="workboard-retry" title={retryWord} onClick={onRetry}><RotateCw aria-hidden="true" />{retryWord}</WordButton>
  </div>;
}

function BoardCards({ boardId, boardName, agents, view, setView, showDone, setShowDone }: {
  boardId: string;
  boardName: string;
  agents: Agents;
  view: View;
  setView: (view: View) => void;
  showDone: boolean;
  setShowDone: (show: boolean) => void;
}) {
  const [list, setList] = useState<WorkboardCardList>();
  const [readError, setReadError] = useState('');
  const [attempt, retry] = useState(0);
  const [pending, setPending] = useState<string>();
  const [actionError, setActionError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ boardId, limit: String(limit) });
    request<WorkboardCardList>('cards?' + query, { signal: controller.signal }).then(
      (data) => { if (!controller.signal.aborted) setList(data); },
      (error) => { if (!controller.signal.aborted) setReadError(message(error)); },
    );
    return () => controller.abort();
  }, [boardId, attempt]);

  async function change(card: WorkboardCard, action: 'reassign' | 'move', patch: Partial<Pick<WorkboardCard, 'agentId' | 'status'>>) {
    setPending(card.id);
    setActionError('');
    try {
      const result = await request<{ card?: WorkboardCard }>('cards/' + encodeURIComponent(card.id) + '/' + action, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch),
      });
      setList((previous) => previous && ({ ...previous, cards: previous.cards.map((row) => row.id === card.id ? { ...row, ...patch, ...result.card } : row) }));
    } catch (error) {
      setActionError(card.title + ': ' + message(error));
    } finally {
      setPending(undefined);
    }
  }

  // Inferred dependencies: drawn dashed in the graph, and written as parents on cards still
  // in triage. Each pair is written once, so a link someone removes stays removed.
  const partial = !!list && (Boolean(list.nextCursor) || (list.total ?? 0) > list.cards.length);
  const deps = useMemo(() => inferDeps(list?.cards ?? []), [list]);
  const dagActions: DagActions = {
    reassign: async (id, agentId) => { const card = list?.cards.find((row) => row.id === id); if (card) await change(card, 'reassign', { agentId }); },
    comment: async (id, body) => {
      await request('cards/' + encodeURIComponent(id) + '/comment', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ body }) });
    },
  };
  // Recompute the next write against the latest list. Retry failures only on reopening.
  const writing = useRef(false);
  const attempted = useRef(new Set<string>());
  const [completed, advance] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (!list || partial || writing.current) return;
    const skipped = readApplied();
    for (const pair of attempted.current) skipped.add(pair);
    const next = triagePatches(list.cards, deps, skipped)[0];
    if (!next) return;
    const { card, added: [parentId] } = next;
    const pair = parentId + '>' + card.id;
    attempted.current.add(pair);
    writing.current = true;
    void (async () => {
      try {
        const { card: saved } = await request<{ card?: WorkboardCard }>('cards/' + encodeURIComponent(card.id), {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ parents: [parentId] }),
        });
        if (saved?.id !== card.id || !hasParent(saved, parentId)) {
          throw new Error('The gateway did not confirm the dependency.');
        }
        setList((previous) => previous && ({ ...previous, cards: previous.cards.map((row) => row.id === card.id
          ? {
            ...row, parents: saved.parents, metadata: saved.metadata,
            status: row.status === card.status ? saved.status ?? row.status : row.status,
          } : row) }));
        const applied = readApplied();
        applied.add(pair);
        try {
          localStorage.setItem(appliedKey, JSON.stringify([...applied].slice(-2000)));
        } catch {
          // The in-memory set still protects this board when storage is unavailable.
        }
      } catch (error) {
        setActionError(card.title + ': ' + message(error));
      } finally {
        writing.current = false;
        advance();
      }
    })();
  }, [list, deps, completed, partial]);

  if (readError) return <Failure text={readError} retryWord="Retry cards" onRetry={() => { setReadError(''); retry(attempt + 1); }} />;
  if (!list) return <p role="status" className="workboard-note type-small text-muted-foreground">Loading cards…</p>;
  const doneCount = list.cards.filter((card) => card.status === 'done').length;
  const cards = showDone ? list.cards : list.cards.filter((card) => card.status !== 'done');
  return <>
    <div className="workboard-views">
      <div className="workboard-views" role="radiogroup" aria-label="Workboard view" onKeyDown={(event) => {
        if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
        event.preventDefault();
        setView(view === 'list' ? 'graph' : 'list');
        event.currentTarget.querySelector<HTMLButtonElement>('[aria-checked="false"]')?.focus();
      }}>
        {(['list', 'graph'] as const).map((item) => <button key={item} type="button" role="radio" aria-checked={view === item}
          tabIndex={view === item ? 0 : -1} title={item === 'list' ? 'Show cards as a list' : 'Show linked cards as a graph'}
          className="workboard-view type-small" onClick={() => setView(item)}>
          {item === 'list' ? <List aria-hidden="true" /> : <Network aria-hidden="true" />}{item === 'list' ? 'List' : 'Graph'}
        </button>)}
      </div>
      <button type="button" className="workboard-view type-small" aria-pressed={showDone} onClick={() => setShowDone(!showDone)}>
        Done <span className="tabular-nums">{doneCount}</span>
      </button>
    </div>
    {partial && <p className="workboard-note type-small text-muted-foreground">Showing the first {list.cards.length} cards.</p>}
    {actionError && <p role="alert" className="workboard-note type-small text-red-text">{actionError}</p>}
    {!cards.length ? <p className="workboard-note type-small text-muted-foreground">
      {partial ? 'No matching cards in the loaded results.' : doneCount ? `All cards on ${boardName} are done.` : `No cards on ${boardName}.`}
    </p> : view === 'graph' ? <WorkboardDag cards={cards} boardName={boardName} agents={agents} suggested={deps} actions={dagActions} /> : (
    <ul className="workboard-cards" aria-label={'Cards on ' + boardName}>
      {cards.map((card) => <li key={card.id} className="workboard-card" data-pending={pending === card.id ? '' : undefined}>
        <p className="workboard-card-title type-text">{card.title}</p>
        <label className="workboard-field"><span className="type-small text-muted-foreground">Owner</span><select className="select" aria-label={'Owner for ' + card.title} disabled={pending !== undefined} value={card.agentId ?? ''}
          onChange={(event) => void change(card, 'reassign', { agentId: event.target.value || null })}>
          <option value="">Unassigned</option>
          {card.agentId && !agents.some((agent) => agent.id === card.agentId) && <option value={card.agentId}>{card.agentId}</option>}
          {agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
        </select></label>
        <label className="workboard-field"><span className="type-small text-muted-foreground">Status</span><select className="select" aria-label={'Status for ' + card.title} disabled={pending !== undefined} value={card.status}
          onChange={(event) => {
            const status = statuses.find((item) => item === event.target.value);
            if (status) void change(card, 'move', { status });
          }}>
          {!statuses.includes(card.status) && <option value={card.status}>{card.status}</option>}
          {statuses.map((status) => <option key={status} value={status}>{status === 'todo' ? 'To do' : status[0].toUpperCase() + status.slice(1)}</option>)}
        </select></label>
        {pending === card.id && <span role="status" className="workboard-saving type-small text-muted-foreground">Saving…</span>}
      </li>)}
    </ul>
    )}
  </>;
}

function WorkboardList({ agents }: { agents: Agents }) {
  const [boards, setBoards] = useState<WorkboardBoard[]>();
  const [boardId, pick] = useState('');
  const [view, setView] = useState<View>('list');
  const [showDone, setShowDone] = useState(false);
  const [error, setError] = useState('');
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    request<{ boards: WorkboardBoard[] }>('boards', { signal: controller.signal }).then(
      (data) => { if (!controller.signal.aborted) { setBoards(data.boards); pick(data.boards[0]?.id ?? ''); } },
      (failure) => { if (!controller.signal.aborted) setError(message(failure)); },
    );
    return () => controller.abort();
  }, [attempt]);
  if (error) return <Failure text={error} retryWord="Retry boards" onRetry={() => { setError(''); retry(attempt + 1); }} />;
  if (!boards) return <p role="status" className="workboard-note type-small text-muted-foreground">Loading boards…</p>;
  if (!boards.length) return <p className="workboard-note type-small text-muted-foreground">No Workboard boards.</p>;
  const picked = boards.find((board) => board.id === boardId);
  return <>
    <label className="workboard-field workboard-board"><span className="type-small text-muted-foreground">Board</span><select className="select" aria-label="Workboard board" value={boardId} onChange={(event) => pick(event.target.value)}>
      {boards.map((board) => <option key={board.id} value={board.id}>{board.name || board.id}</option>)}
    </select></label>
    {boardId && <BoardCards key={boardId} boardId={boardId} boardName={picked?.name || boardId} agents={agents}
      view={view} setView={setView} showDone={showDone} setShowDone={setShowDone} />}
  </>;
}

export function WorkboardSection({ agents }: { agents: Agents }) {
  const [open, setOpen] = useState(false);
  const word = open ? 'Hide cards' : 'Show cards';
  return <details className="workboard-section" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary aria-label="Workboard" title={word + ' from the Workboard'}>
      <span className="type-card">Workboard</span>
      <span className="workboard-toggle type-small"><ChevronRight aria-hidden="true" />{word}</span>
    </summary>
    {open && <div className="workboard-body"><WorkboardList agents={agents} /></div>}
  </details>;
}
