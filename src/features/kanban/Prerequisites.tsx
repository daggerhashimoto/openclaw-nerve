import { useState } from 'react';
import { X } from 'lucide-react';
import { BOARD_TASKS, taskReads } from './lib/boardReads';
import { useBoardPoll } from './hooks/useBoardPoll';
import { columnTitle } from './tone';
import type { KanbanTask } from './types';

interface Props {
  task: KanbanTask;
  links: string[];
  boardRows?: KanbanTask[];
  titleFor: (key: string) => string | undefined;
  busy: boolean;
  dirty: boolean;
  change: (ids: string[], added?: KanbanTask) => void;
  open: (task: KanbanTask) => void;
}

export function Prerequisites({ task, boardRows, titleFor, links, busy, dirty, change, open }: Props) {
  // The filtered view can hide a blocker. Only then request the ordinary, paged board summaries.
  const all = useBoardPoll(taskReads, BOARD_TASKS, !boardRows);
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState('');
  const rows = boardRows ?? all.rows;
  const loading = !boardRows && all.loading;
  const failed = !boardRows && all.error;
  const byId = new Map(rows.map(row => [row.id, row]));
  const outstanding = links.filter(id => byId.get(id)?.status !== 'done').length;
  const blocked = rows.filter(row => row.prerequisiteIds?.includes(task.id));
  const choices = adding ? rows.filter(row => row.id !== task.id && !links.includes(row.id)
    && (row.title + ' ' + row.id).toLowerCase().includes(query.trim().toLowerCase())).slice(0, 20) : [];

  function renderLink(id: string, removable: boolean) {
    const linked = byId.get(id);
    const state = linked ? columnTitle(linked.status, titleFor(linked.status))
      : loading ? 'Loading…' : failed ? 'Unavailable' : 'Missing';
    return (
      <li key={id} className="flex min-w-0 items-center gap-1 border-b border-border">
        <button type="button" disabled={!linked || busy || dirty || Boolean(failed)}
          className="flex min-h-10 min-w-0 flex-1 flex-wrap items-center justify-between gap-1 text-left disabled:cursor-default"
          onClick={() => linked && open(linked)}>
          <span className="min-w-0 break-words [overflow-wrap:anywhere]">{linked?.title ?? id}</span>
          <span className={removable && linked?.status !== 'done' ? 'text-operator-text [overflow-wrap:anywhere]' : 'text-muted-foreground [overflow-wrap:anywhere]'}>{state}</span>
        </button>
        {removable && <button type="button" className="shell-icon-button" disabled={busy}
          aria-label={'Remove prerequisite ' + (linked?.title ?? id)} onClick={() => change(links.filter(key => key !== id))}>
          <X size={14} />
        </button>}
      </li>
    );
  }

  return (
    <section className="grid min-w-0 gap-2 text-sm" aria-label="Task dependencies">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-medium">Waiting on · {loading || failed ? '…' : outstanding}</h3>
        <button type="button" className="shell-chip" aria-expanded={adding}
          disabled={busy || links.length >= 50} onClick={() => setAdding(!adding)}>
          {adding ? 'Close list' : 'Add prerequisite'}
        </button>
      </div>
      {failed && <p role="alert">Couldn’t refresh links. <button type="button" onClick={() => void all.refresh()}>Retry</button></p>}
      {adding && (
        <div className="grid gap-2">
          <input type="search" className="cockpit-input min-h-10" aria-label="Find prerequisite" placeholder="Find a task"
            value={query} onChange={event => setQuery(event.target.value)} />
          <div className="grid max-h-44 overflow-y-auto">
            {choices.map(row => (
              <button key={row.id} type="button" className="min-h-10 px-2 text-left hover:bg-raised [overflow-wrap:anywhere]"
                disabled={busy || Boolean(failed)} onClick={() => { change([...links, row.id], row); setQuery(''); setAdding(false); }}>
                {row.title} <small className="text-muted-foreground">{row.id}</small>
              </button>
            ))}
            {!choices.length && !failed && <span>{loading ? 'Loading tasks…' : 'No matching tasks'}</span>}
          </div>
        </div>
      )}
      {!!links.length && <ul>{links.map(id => renderLink(id, true))}</ul>}
      <h3 className="font-medium">Blocks · {loading || failed ? '…' : blocked.length}</h3>
      {!!blocked.length && <ul>{blocked.map(row => renderLink(row.id, false))}</ul>}
      {(adding || links.length > 0 || blocked.length > 0) && <p className="text-muted-foreground">
        {dirty ? 'Save your edits before following a link.' : 'Links are advisory. They never start or stop a run.'}
      </p>}
    </section>
  );
}
