import { useEffect, useMemo, useState } from 'react';
import { ChevronRight, List, Network, RotateCw } from 'lucide-react';
import { WorkboardDag } from './WorkboardDag';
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

type Agents = readonly { id: string; name: string }[];
type View = 'list' | 'graph';

function Failure({ text, retryWord, onRetry }: { text: string; retryWord: string; onRetry: () => void }) {
  return <div className="workboard-note">
    <p role="alert" className="type-small text-red-text">{text}</p>
    <WordButton tone="ink" className="workboard-retry" title={retryWord} onClick={onRetry}><RotateCw aria-hidden="true" />{retryWord}</WordButton>
  </div>;
}

function BoardCards({ boardId, boardName, agents, view }: { boardId: string; boardName: string; agents: Agents; view: View }) {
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
  const deps = useMemo(() => inferDeps(list?.cards ?? []), [list]);
  useEffect(() => {
    if (!list) return;
    const key = 'nerve.workboard.triageDeps.applied';
    let applied: Set<string>;
    try { applied = new Set(JSON.parse(localStorage.getItem(key) ?? '[]') as string[]); } catch { applied = new Set(); }
    const patches = triagePatches(list.cards, deps, applied);
    if (!patches.length) return;
    void (async () => {
      for (const { card, parents, added } of patches) {
        try {
          const result = await request<{ card?: WorkboardCard }>('cards/' + encodeURIComponent(card.id), {
            method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ parents }),
          });
          setList((previous) => previous && ({ ...previous, cards: previous.cards.map((row) => row.id === card.id ? { ...row, parents, ...result.card } : row) }));
        } catch (error) {
          setActionError(card.title + ': ' + message(error));
        }
        for (const from of added) applied.add(from + '>' + card.id);
        localStorage.setItem(key, JSON.stringify([...applied].slice(-2000)));
      }
    })();
  }, [list, deps]);

  if (readError) return <Failure text={readError} retryWord="Retry cards" onRetry={() => { setReadError(''); retry(attempt + 1); }} />;
  if (!list) return <p role="status" className="workboard-note type-small text-muted-foreground">Loading cards…</p>;
  if (!list.cards.length) return <p className="workboard-note type-small text-muted-foreground">No cards on {boardName}.</p>;
  return <>
    {(list.nextCursor || (list.total ?? 0) > list.cards.length) ? <p className="workboard-note type-small text-muted-foreground">Showing the first {list.cards.length} cards.</p> : null}
    {view === 'graph' ? <WorkboardDag cards={list.cards} boardName={boardName} agents={agents} suggested={deps} /> : <>
    {actionError && <p role="alert" className="workboard-note type-small text-red-text">{actionError}</p>}
    <ul className="workboard-cards" aria-label={'Cards on ' + boardName}>
      {list.cards.map((card) => <li key={card.id} className="workboard-card" data-pending={pending === card.id ? '' : undefined}>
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
    </>}
  </>;
}

function WorkboardList({ agents }: { agents: Agents }) {
  const [boards, setBoards] = useState<WorkboardBoard[]>();
  const [boardId, pick] = useState('');
  const [view, setView] = useState<View>('list');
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
    <div className="workboard-views" role="radiogroup" aria-label="Workboard view">
      {(['list', 'graph'] as const).map((item) => <button key={item} type="button" role="radio" aria-checked={view === item} title={item === 'list' ? 'Show cards as a list' : 'Show linked cards as a graph'} className="workboard-view type-small" onClick={() => setView(item)}>{item === 'list' ? <List aria-hidden="true" /> : <Network aria-hidden="true" />}{item === 'list' ? 'List' : 'Graph'}</button>)}
    </div>
    {boardId && <BoardCards key={boardId} boardId={boardId} boardName={picked?.name || boardId} agents={agents} view={view} />}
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
