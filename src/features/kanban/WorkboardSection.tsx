import { useEffect, useState } from 'react';
import { ChevronRight, RotateCw } from 'lucide-react';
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

function Failure({ text, retryWord, onRetry }: { text: string; retryWord: string; onRetry: () => void }) {
  return <div className="workboard-note">
    <p role="alert" className="type-small text-red-text">{text}</p>
    <WordButton tone="ink" className="workboard-retry" title={retryWord} onClick={onRetry}><RotateCw aria-hidden="true" />{retryWord}</WordButton>
  </div>;
}

type BoardWrites = Map<string, Promise<void>>;

function BoardCards({ boardId, boardName, agents, writes }: { boardId: string; boardName: string; agents: Agents; writes: BoardWrites }) {
  const [list, setList] = useState<WorkboardCardList>();
  const [readError, setReadError] = useState('');
  const [attempt, retry] = useState(0);
  const [pending, setPending] = useState<string>();
  const [actionError, setActionError] = useState('');
  const [loadingMore, setLoadingMore] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ boardId, limit: String(limit) });
    async function readBoard() {
      // A previous instance may still be saving this board after a switch.
      const writing = writes.get(boardId);
      if (writing) await writing;
      if (controller.signal.aborted) return;
      try {
        const data = await request<WorkboardCardList>('cards?' + query, { signal: controller.signal });
        if (!controller.signal.aborted) setList(data);
      } catch (error) {
        if (!controller.signal.aborted) setReadError(message(error));
      }
    }
    void readBoard();
    return () => controller.abort();
  }, [boardId, attempt, writes]);

  async function loadMore() {
    if (!list?.nextCursor || loadingMore) return;
    setLoadingMore(true);
    setActionError('');
    try {
      const query = new URLSearchParams({ boardId, limit: String(limit), after: JSON.stringify(list.nextCursor) });
      const data = await request<WorkboardCardList>('cards?' + query);
      if (list.revision != null && data.revision != null && JSON.stringify(list.revision) !== JSON.stringify(data.revision)) {
        setList(undefined);
        retry((value) => value + 1);
        return;
      }
      const rows = new Map(list.cards.map((row) => [row.id, row]));
      for (const row of data.cards) rows.set(row.id, row);
      setList({ ...data, cards: [...rows.values()] });
    } catch (error) {
      setActionError(message(error));
    } finally {
      setLoadingMore(false);
    }
  }

  async function change(card: WorkboardCard, action: 'reassign' | 'move', patch: Partial<Pick<WorkboardCard, 'agentId' | 'status'>>) {
    setPending(card.id);
    setActionError('');
    try {
      const saving = request<{ card?: WorkboardCard }>('cards/' + encodeURIComponent(card.id) + '/' + action, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch),
      });
      writes.set(boardId, saving.then(() => undefined, () => undefined));
      const result = await saving;
      setList((previous) => previous && ({ ...previous, cards: previous.cards.map((row) => row.id === card.id ? { ...row, ...patch, ...result.card } : row) }));
    } catch (error) {
      setActionError(card.title + ': ' + message(error));
    } finally {
      writes.delete(boardId);
      setPending(undefined);
    }
  }

  if (readError) return <Failure text={readError} retryWord="Retry cards" onRetry={() => { setReadError(''); retry(attempt + 1); }} />;
  if (!list) return <p role="status" className="workboard-note type-small text-muted-foreground">Loading cards…</p>;
  if (!list.cards.length && !list.nextCursor) return <p className="workboard-note type-small text-muted-foreground">No cards on {boardName}.</p>;
  return <>
    {(list.nextCursor || (list.total ?? 0) > list.cards.length) ? <p className="workboard-note type-small text-muted-foreground">
      {list.cards.length ? `Showing the first ${list.cards.length} cards.` : 'No matching cards yet.'}
      {Boolean(list.nextCursor) && <WordButton tone="ink" className="workboard-more" disabled={loadingMore || pending !== undefined} onClick={() => void loadMore()}>{loadingMore ? 'Loading…' : 'Load more cards'}</WordButton>}
    </p> : null}
    {actionError && <p role="alert" className="workboard-note type-small text-red-text">{actionError}</p>}
    <ul className="workboard-cards" aria-label={'Cards on ' + boardName}>
      {list.cards.map((card) => <li key={card.id} className="workboard-card" data-pending={pending === card.id ? '' : undefined}>
        <p className="workboard-card-title type-text">{card.title}</p>
        <label className="workboard-field"><span className="type-small text-muted-foreground">Owner</span><select className="select" aria-label={'Owner for ' + card.title} disabled={loadingMore || pending !== undefined} value={card.agentId ?? ''}
          onChange={(event) => void change(card, 'reassign', { agentId: event.target.value || null })}>
          <option value="">Unassigned</option>
          {card.agentId && !agents.some((agent) => agent.id === card.agentId) && <option value={card.agentId}>{card.agentId}</option>}
          {agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
        </select></label>
        <label className="workboard-field"><span className="type-small text-muted-foreground">Status</span><select className="select" aria-label={'Status for ' + card.title} disabled={loadingMore || pending !== undefined} value={card.status}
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
  </>;
}

function WorkboardList({ agents, writes }: { agents: Agents; writes: BoardWrites }) {
  const [boards, setBoards] = useState<WorkboardBoard[]>();
  const [boardId, pick] = useState('');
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
    {boardId && <BoardCards writes={writes} key={boardId} boardId={boardId} boardName={picked?.name || boardId} agents={agents} />}
  </>;
}

export function WorkboardSection({ agents }: { agents: Agents }) {
  const [writes] = useState<BoardWrites>(() => new Map());
  const [open, setOpen] = useState(false);
  const word = open ? 'Hide cards' : 'Show cards';
  return <details className="workboard-section" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary aria-label="Workboard" title={word + ' from the Workboard'}>
      <span className="type-card">Workboard</span>
      <span className="workboard-toggle type-small"><ChevronRight aria-hidden="true" />{word}</span>
    </summary>
    {open && <div className="workboard-body"><WorkboardList agents={agents} writes={writes} /></div>}
  </details>;
}
