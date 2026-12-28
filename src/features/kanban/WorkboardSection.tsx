import { useEffect, useState } from 'react';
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

function BoardCards({ boardId, agents }: { boardId: string; agents: Agents }) {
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

  if (readError) return <div><p role="alert">{readError}</p><button type="button" onClick={() => { setReadError(''); retry(attempt + 1); }}>Retry cards</button></div>;
  if (!list) return <p role="status">Loading cards…</p>;
  if (!list.cards.length) return <p>No cards on this board.</p>;
  return <>
    {actionError && <p role="alert">{actionError}</p>}
    {(list.nextCursor || (list.total ?? 0) > list.cards.length) ? <p>Showing the first {list.cards.length} cards.</p> : null}
    <ul>
      {list.cards.map((card) => <li key={card.id}>
        <strong>{card.title}</strong>
        <label>Owner <select aria-label={'Owner for ' + card.title} disabled={pending !== undefined} value={card.agentId ?? ''}
          onChange={(event) => void change(card, 'reassign', { agentId: event.target.value || null })}>
          <option value="">Unassigned</option>
          {card.agentId && !agents.some((agent) => agent.id === card.agentId) && <option value={card.agentId}>{card.agentId}</option>}
          {agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
        </select></label>
        <label>Status <select aria-label={'Status for ' + card.title} disabled={pending !== undefined} value={card.status}
          onChange={(event) => {
            const status = statuses.find((item) => item === event.target.value);
            if (status) void change(card, 'move', { status });
          }}>
          {!statuses.includes(card.status) && <option value={card.status}>{card.status}</option>}
          {statuses.map((status) => <option key={status} value={status}>{status === 'todo' ? 'To do' : status[0].toUpperCase() + status.slice(1)}</option>)}
        </select></label>
        {pending === card.id && <span role="status">Saving…</span>}
      </li>)}
    </ul>
  </>;
}

function WorkboardList({ agents }: { agents: Agents }) {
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
  if (error) return <div><p role="alert">{error}</p><button type="button" onClick={() => { setError(''); retry(attempt + 1); }}>Retry boards</button></div>;
  if (!boards) return <p role="status">Loading boards…</p>;
  if (!boards.length) return <p>No Workboard boards.</p>;
  return <>
    <label>Board <select aria-label="Workboard board" value={boardId} onChange={(event) => pick(event.target.value)}>
      {boards.map((board) => <option key={board.id} value={board.id}>{board.name || board.id}</option>)}
    </select></label>
    {boardId && <BoardCards key={boardId} boardId={boardId} agents={agents} />}
  </>;
}

export function WorkboardSection({ agents }: { agents: Agents }) {
  const [open, setOpen] = useState(false);
  return <details className="workboard-section" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>Workboard</summary>
    {open && <WorkboardList agents={agents} />}
  </details>;
}
