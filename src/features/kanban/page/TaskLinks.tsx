import { useId, useRef, useState } from 'react';
import { Search, X } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Lamp } from '@/components/ui/Lamp';
import { ToolButton } from '@/components/ui/ToolButton';
import { WordButton } from '@/components/ui/WordButton';
import { PanelPart, useChanges, usePanel } from '@/features/workspace/panel';
import type { KanbanTask, TaskStatus } from '../types';
import { BOARD_TASKS, taskReads } from '../lib/boardReads';
import { useBoardPoll } from '../hooks/useBoardPoll';
import { isFinished, lightOf, taskState } from '../lib/taskState';

/** The server keeps this many links per task. */
export const MOST_LINKS = 50;
const SHOWN_MATCHES = 5;

interface TaskLinksProps {
  task: KanbanTask;
  /** The whole board, or nothing while a filter hides a part of it. Then it is read here. */
  rows?: readonly KanbanTask[];
  laneTitle: (status: TaskStatus) => string;
  /** Links can be added: the task waits in Backlog or To do. */
  open: boolean;
  onOpenTask: (task: KanbanTask) => void;
  onAdd: (task: KanbanTask) => Promise<string | null>;
  onRemove: (id: string) => Promise<string | null>;
}

/** Tasks to finish first, and tasks that wait for this one. Only a note: a link never starts or stops a run. */
export function TaskLinks({ task, rows, laneTitle, open, onOpenTask, onAdd, onRemove }: TaskLinksProps) {
  const { active } = usePanel();
  const changes = useChanges();
  const read = useBoardPoll(taskReads, BOARD_TASKS, active && !rows);
  const all = rows ?? read.rows;
  const unknown = !rows && read.rows.length === 0 && (read.loading || Boolean(read.error));
  const [finding, setFinding] = useState(false);
  const [query, setQuery] = useState('');
  const [failed, setFailed] = useState<string | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const failedId = useId();

  const links = task.prerequisiteIds ?? [];
  const byId = new Map(all.map((row) => [row.id, row]));
  const held = all.filter((row) => row.prerequisiteIds?.includes(task.id) && !isFinished(row));
  const words = query.trim().toLowerCase();
  const matches = finding
    ? all.filter((row) => row.id !== task.id && !isFinished(row) && !links.includes(row.id) && `${row.title} ${row.id}`.toLowerCase().includes(words))
    : [];

  const close = () => {
    setFinding(false);
    setQuery('');
    opener.current?.focus({ preventScroll: true });
  };
  const add = async (row: KanbanTask) => {
    close();
    setFailed(await onAdd(row));
  };
  const remove = async (id: string) => setFailed(await onRemove(id));

  const lineOf = (id: string, removable: boolean) => {
    const linked = byId.get(id);
    const state = linked ? laneTitle(linked.status) : unknown ? (read.error ? 'Not known now' : 'Loading') : 'No longer on the board';
    const title = linked?.title ?? id;
    return (
      <li key={id} className="task-link">
        <button type="button" className="task-link-open focus-inside" disabled={!linked} onClick={() => linked && onOpenTask(linked)}>
          <Lamp state={!linked ? 'off' : linked.status === 'done' ? 'ran' : lightOf(taskState(linked))} />
          <span className="min-w-0 truncate" title={title}>{title}</span>
        </button>
        <span className="type-small shrink-0">{state}</span>
        {removable && (
          <ToolButton {...changes} icon={X} label={`No longer waits for ${title}`} className="-me-[0.5333rem] size-[1.8667rem]" onClick={() => void remove(id)} />
        )}
      </li>
    );
  };

  return (
    <>
      {(open || links.length > 0) && (
        <PanelPart name="Waits for" className="task-links">
          {links.length > 0 && <ul className="task-link-list">{links.map((id) => lineOf(id, true))}</ul>}
          {finding && (
            <div className="task-find" data-owns-escape="">
              <Input
                type="search"
                icon={Search}
                autoFocus
                aria-label="Find a task"
                placeholder="Find a task"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === 'Enter' && matches[0]) {
                    event.preventDefault();
                    void add(matches[0]);
                  } else if (event.key === 'Escape') {
                    event.preventDefault();
                    event.stopPropagation();
                    close();
                  }
                }}
              />
              {matches.length > 0 ? (
                <ul>
                  {matches.slice(0, SHOWN_MATCHES).map((row) => (
                    <li key={row.id}>
                      <button type="button" className="task-find-row focus-inside" onClick={() => void add(row)}>
                        <span className="min-w-0 flex-1 truncate" title={row.title}>{row.title}</span>
                        <span className="type-small shrink-0">{laneTitle(row.status)}</span>
                      </button>
                    </li>
                  ))}
                  {matches.length > SHOWN_MATCHES && <li className="type-small px-[0.6667rem] py-[0.4667rem]">{matches.length - SHOWN_MATCHES} more match. Type to narrow them down.</li>}
                </ul>
              ) : (
                <p className="type-small px-[0.6667rem] py-[0.5333rem]">{unknown ? 'Loading tasks' : 'No task matches.'}</p>
              )}
            </div>
          )}
          {!finding && links.length < MOST_LINKS && (
            <WordButton ref={opener} {...changes} className="leading-[1.8667rem]" onClick={() => { setFailed(null); setFinding(true); }}>
              {links.length > 0 ? 'Add another' : 'Add a task it waits for'}
            </WordButton>
          )}
          {links.length >= MOST_LINKS && <p className="type-small">A task can wait for {MOST_LINKS} others at most.</p>}
          {!rows && read.error && (
            <p role="alert" className="type-small text-red-text">Could not refresh the links. <WordButton onClick={() => void read.refresh()}>Retry</WordButton></p>
          )}
          {failed && <p id={failedId} role="alert" className="type-small text-red-text">{failed}</p>}
          {(links.length > 0 || finding) && <p className="type-small">Only a note. It never starts or stops a run.</p>}
        </PanelPart>
      )}
      {held.length > 0 && (
        <PanelPart name="Holds up" className="task-links">
          <ul className="task-link-list" data-last="">{held.map((row) => lineOf(row.id, false))}</ul>
        </PanelPart>
      )}
    </>
  );
}
