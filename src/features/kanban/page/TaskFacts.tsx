import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { SentenceSetting } from '@/components/ui/SentenceSetting';
import type { KnownAgent } from '@/features/sessions/useAgents';
import { PanelPart, useChanges } from '@/features/workspace/panel';
import { useMinute } from '@/hooks/useMinute';
import { formatDate } from '@/lib/timeWords';
import type { KanbanTask, TaskStatus } from '../types';
import type { BoardColumnConfig } from '../hooks/useKanban';
import type { EditResult } from '../hooks/useTaskEdit';
import { AssigneeCombobox } from '../components/AssigneeCombobox';
import { buildAssigneeOptions } from '../lib/assigneeOptions';
import type { UpdateTaskPayload } from '../lib/taskRequests';
import { dueWords } from '../lib/taskState';
import { COLUMNS } from '../types';
import { getTaskPriority, getTaskPriorityLabel } from '../tone';

const PRIORITIES = ['critical', 'high', 'normal', 'low'].map((value) => ({ value, label: getTaskPriorityLabel(value) }));

const labelsIn = (text: string) => text.split(',').map((label) => label.trim()).filter(Boolean);
const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((one, i) => one === b[i]);

function Fact({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="task-fact">
      <dt>{name}</dt>
      <dd>{children}</dd>
    </div>
  );
}

interface TaskFactsProps {
  task: KanbanTask;
  agents: readonly KnownAgent[];
  columns?: readonly BoardColumnConfig[];
  laneTitle: (status: TaskStatus) => string;
  /** What moving the task would do, beside its column. */
  moveNote: string | null;
  onMove: (status: TaskStatus) => void;
  /** Nobody works on it and it is not in Review. */
  canReassign: boolean;
  personName: string;
  added: string;
  onSave: (change: Partial<UpdateTaskPayload>, clashes: (latest: KanbanTask) => boolean) => Promise<EditResult>;
}

/** The facts of a task. Each one that can change is changed where it stands, and saved at once. */
export function TaskFacts({ task, agents, columns, laneTitle, moveNote, onMove, canReassign, personName, added, onSave }: TaskFactsProps) {
  const changes = useChanges();
  const cut = Boolean(changes['aria-disabled']);
  const now = useMinute();
  const [said, setSaid] = useState('');
  // Null while nobody types. `base` is what the labels were when the typing began, or what somebody was shown since
  const [labels, setLabels] = useState<{ text: string; base: string[] } | null>(null);
  const givenUp = useRef(false);
  /** The task as it was when a menu opened: a choice is made against what stood there then. */
  const seen = useRef(task);
  const look = () => { seen.current = task; };
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  /* The board's columns, hidden ones too. The task's own always stays one of them. */
  const lanes = useMemo(() => {
    const keys = columns?.length ? columns.map((column) => column.key) : [...COLUMNS];
    if (!keys.includes(task.status)) keys.push(task.status);
    return keys.map((key) => ({ value: key, label: laneTitle(key) }));
  }, [columns, laneTitle, task.status]);
  const people = useMemo(() => buildAssigneeOptions(agents, task.assignee), [agents, task.assignee]);

  const save = async (what: string, change: Partial<UpdateTaskPayload>, clashes: (latest: KanbanTask) => boolean) => {
    const saved = await onSave(change, clashes);
    if (!alive.current) return saved;
    setSaid(saved.result === 'saved' ? '' : saved.result === 'clash'
      ? `Somebody changed the ${what} meanwhile, so yours was not saved. Set it again to keep it.`
      : `The ${what} was not saved. ${saved.words}`);
    return saved;
  };
  const saveLabels = async () => {
    const typed = labels;
    if (typed === null || givenUp.current) {
      givenUp.current = false;
      return;
    }
    const next = labelsIn(typed.text);
    if (same(next, typed.base) || same(next, task.labels)) {
      setSaid('');
      return setLabels(null);
    }
    const saved = await save('labels', { labels: next }, (latest) => !same(latest.labels, typed.base));
    if (!alive.current) return;
    // What was typed stays in the field until it is saved
    if (saved.result === 'saved') setLabels((now) => (now && now.text !== typed.text ? { text: now.text, base: next } : null));
    if (saved.result !== 'clash') return;
    const theirs = saved.latest.labels;
    setLabels({ text: typed.text, base: theirs });
    setSaid(`Somebody ${theirs.length > 0 ? `set the labels to “${theirs.join(', ')}”` : 'took the labels away'} meanwhile. Press Enter in the field to keep yours, or Escape for theirs.`);
  };

  const priority = getTaskPriority(task.priority);
  const due = dueWords(task, now);
  return (
    <PanelPart name="Details">
      <dl className="task-facts">
        <Fact name="Column">
          <SentenceSetting label="Column" value={task.status} options={lanes} onOpen={look} disabled={cut} onChange={(status) => {
            if (status === task.status) return;
            // Somebody was faster: what the choice was made from is gone, as with a card that is moved on the board
            if (seen.current.status !== task.status) setSaid(`Somebody moved the task to ${laneTitle(task.status)} meanwhile, so it stays there. Pick again to move it.`);
            else onMove(status);
          }} />
          {moveNote && <span className="type-small min-w-0">{moveNote}</span>}
        </Fact>
        <Fact name="Assigned to">
          {canReassign ? (
            <AssigneeCombobox
              inline
              ariaLabel="Assigned to"
              value={task.assignee ?? ''}
              options={people}
              disabled={cut}
              onOpen={look}
              onChange={(next) => {
                if (next === (task.assignee ?? '')) return;
                const { assignee } = seen.current;
                void save('assignee', { assignee: next || null }, (latest) => latest.assignee !== assignee);
              }}
            />
          ) : personName}
        </Fact>
        <Fact name="Priority">
          <SentenceSetting
            label="Priority"
            value={priority}
            options={PRIORITIES}
            disabled={cut}
            onOpen={look}
            onChange={(next) => {
              if (next === priority) return;
              const { priority: before } = seen.current;
              void save('priority', { priority: getTaskPriority(next) }, (latest) => latest.priority !== before);
            }}
          />
        </Fact>
        <Fact name="Labels">
          <SentenceSetting
            typed
            label="Labels, separated by commas"
            placeholder="none yet"
            value={labels?.text ?? task.labels.join(', ')}
            disabled={cut}
            onChange={(text) => setLabels((now) => ({ text, base: now?.base ?? task.labels }))}
            onDone={() => void saveLabels()}
            onCancel={() => {
              givenUp.current = labels !== null;
              setLabels(null);
              setSaid('');
              if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
            }}
          />
        </Fact>
        {due && (
          <Fact name="Due">
            <span className={due.past ? 'text-red-text' : undefined}>{formatDate(task.dueAt ?? 0, now)}{due.past && ', which has passed'}</span>
          </Fact>
        )}
        {task.model && <Fact name="Model"><span className="type-mono text-heading [overflow-wrap:anywhere]">{task.model}</span></Fact>}
        <Fact name="Added">{added}</Fact>
      </dl>
      {said && <p role="alert" className="type-small mt-[0.5333rem] text-red-text">{said}</p>}
    </PanelPart>
  );
}
