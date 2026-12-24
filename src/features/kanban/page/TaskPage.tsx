import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Trash2 } from 'lucide-react';
import { AgentKey, PersonKey } from '@/components/ui/AgentKey';
import { Button } from '@/components/ui/button';
import { ToolButton } from '@/components/ui/ToolButton';
import { WordButton } from '@/components/ui/WordButton';
import { useChatApprovals } from '@/features/approvals/useChatApprovals';
import { useSessionContext } from '@/contexts/SessionContext';
import { useFreshPress } from '@/hooks/useFreshPress';
import { useLeave } from '@/hooks/useLeave';
import { useMinute } from '@/hooks/useMinute';
import { getSessionKey } from '@/types';
import { RowClock } from '@/features/sessions/RowClock';
import { PanelBack, PanelBar, PanelBarEnd, PanelPart, PanelScroll, PanelTitle, useChanges } from '@/features/workspace/panel';
import { cn } from '@/lib/utils';
import type { KanbanTask, TaskRunLink } from '../types';
import { useTaskDetails } from '../hooks/useTaskDetails';
import { useSteadyField } from '../hooks/useSteadyField';
import { useTaskEdit } from '../hooks/useTaskEdit';
import { runningChat, useTaskQuestions, useWaitsForOk } from '../hooks/useTaskQuestions';
import type { TaskBoard } from '../hooks/useTaskBoard';
import { WORK_LANE } from '../lib/moves';
import { readTaskDraft, writeTaskDraft, type TaskDraft } from '../lib/taskDrafts';
import { isFinished, lightOf, reasonOf, taskState, type ShownTask, type TaskState } from '../lib/taskState';
import { addedWords, dayWords, standingOf } from '../lib/taskWords';
import { AskedPart } from './AskedPart';
import { SoFar } from './SoFar';
import { TaskApproval } from './TaskApproval';
import { TaskFacts } from './TaskFacts';
import { TaskLinks } from './TaskLinks';
import { TaskQuestion } from './TaskQuestion';
import { TaskText } from './TaskText';
import { TaskTitle } from './TaskTitle';
import { YourCall } from './YourCall';
import './page.css';

const TONE = { live: 'text-live-text', operator: 'text-operator-text', failed: 'text-red-text' } as const;

export interface TaskPageProps {
  id: string;
  /** From useTaskBoard. */
  board: TaskBoard;
  /** Back to the list, or to the board alone. */
  onClose: () => void;
  onOpenTask: (task: KanbanTask) => void;
  /** Opens a chat. Without it the page offers none. */
  onOpenChat?: (sessionKey: string) => void;
  /** The chat that is open beside the page. What it asks is answered there too, so its button there is the blue one. */
  besideChat?: string;
}

/**
 * A task as a page: what was asked, how far it is, what came out, and what you can do about it.
 * Every part is there only while it applies. It stands beside the board and in the side panel, and
 * brings the bar and the part that scrolls; the frame around it gives it its width.
 */
export function TaskPage({ id, board, onClose, onOpenTask, onOpenChat, besideChat }: TaskPageProps) {
  const row = board.rows.find((task) => task.id === id);
  const { task: full, replaced, error, retry, keep } = useTaskDetails(id, row, board.moves.returned.get(id));

  // The screen is ahead of the server while a move is on its way
  const move = board.moves.underWay(id);
  const known = replaced ? null : full;
  const task: ShownTask | null = known && move?.to ? { ...known, status: move.to.status, pending: move.how } : known;
  const { moves } = board;
  // The bar is the same one before and after the task is here, so the focus on its way back stays
  return (
    <>
      <TaskBar
        key={id}
        task={task}
        onClose={onClose}
        onDelete={() => {
          if (task) moves.remove(task);
          onClose();
        }}
        onOpenChat={onOpenChat}
      />
      {task ? (
        <OpenTask
          key={`${task.id}:${task.creationId ?? ''}`}
          task={task}
          board={board}
          refreshError={error}
          onRetry={retry}
          keep={keep}
          onClose={onClose}
          onOpenTask={onOpenTask}
          onOpenChat={onOpenChat}
          besideChat={besideChat}
        />
      ) : (
        <PanelScroll className="motion-page-in">
          {/* What the board knows stands there at once, and the rest comes under it without a jump */}
          {row && <TaskHead task={row} board={board} />}
          {error && (
            <div className="task-waits" role="alert">
              <p className="type-title">The task did not load</p>
              <p className="type-small">{error}</p>
              <Button size="row" className="mt-[0.9333rem]" onClick={retry}>Try again</Button>
            </div>
          )}
          {!row && !error && <p role="status" className="task-waits type-small">Loading the task</p>}
        </PanelScroll>
      )}
    </>
  );
}

/** The agent's key, the title, and one sentence on where the task stands. */
function TaskHead({ task, board, title, action, asksOk = false }: {
  task: ShownTask;
  board: TaskBoard;
  title?: ReactNode;
  action?: ReactNode;
  /** What waits for an OK stands on this page. */
  asksOk?: boolean;
}) {
  const now = useMinute();
  const asks = useTaskQuestions(task).length > 0;
  const command = useWaitsForOk(task) || asksOk;
  const person = board.people.of(task);
  const state = taskState(task, asks || command);
  const { text, tone } = standingOf(task, state, person, now, command);
  const reason = state === 'missing' ? null : reasonOf(task);
  return (
    <PanelTitle
      agentKey={person.kind === 'agent'
        ? <AgentKey size={36} name={person.name} letters={person.letters} agentId={person.id} state={lightOf(state)} decorative={text.includes(person.name)} />
        : <PersonKey size={36} who={person.kind} state={lightOf(state)} />}
      title={title ?? task.title}
      action={action}
    >
      <span className={cn(tone && TONE[tone])}>{text}</span>
      {reason && <span className="block text-red-text [overflow-wrap:anywhere]" role="alert">{reason}</span>}
    </PanelTitle>
  );
}

interface OpenTaskProps extends Omit<TaskPageProps, 'id'> {
  task: ShownTask;
  refreshError: string | null;
  onRetry: () => void;
  keep: (task: KanbanTask) => void;
}

function OpenTask({ task, board, refreshError, onRetry, keep, onClose, onOpenTask, onOpenChat, besideChat }: OpenTaskProps) {
  const { moves, laneTitle, people } = board;
  const questions = useTaskQuestions(task);
  const runKey = runningChat(task);
  const oks = useChatApprovals(runKey ?? '', runKey !== undefined);
  const asksOk = oks.approvals.length > 0;
  const command = useWaitsForOk(task) || asksOk;
  const beside = besideChat !== undefined && besideChat === task.run?.childSessionKey;
  const chat = useRunChat(task.run);
  const person = people.of(task);
  const state = taskState(task, questions.length > 0 || command);
  const now = useMinute();
  const agentName = person.kind === 'agent' ? person.name : null;
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  useSteadyField(scroller, content);
  useFreshPress(scroller);
  // What was answered goes away with the button that had the focus
  const stay = useCallback(() => scroller.current?.focus({ preventScroll: true }), []);

  const [draft, setDraft] = useState<TaskDraft>(() => readTaskDraft(task));
  const write = useCallback((change: TaskDraft) => setDraft(writeTaskDraft({ id: task.id, creationId: task.creationId }, change)), [task.id, task.creationId]);
  const save = useTaskEdit(board.updateTask, keep);
  // Enter in a field comes here past the buttons, which are dimmed then
  const cut = Boolean(useChanges()['aria-disabled']);
  const edit = useCallback<typeof save>(
    (...change) => (cut ? Promise.resolve({ result: 'failed', words: 'Not connected, so nothing was changed.' }) : save(...change)),
    [cut, save],
  );

  const working = state === 'working' || state === 'asks';
  const waits = !working && (task.status === 'backlog' || task.status === 'todo');
  const notes = task.feedback.filter((one) => one.note.trim());
  const effect = moves.effectOf(task, WORK_LANE);
  const moveNote = working ? `Moving it stops ${agentName ?? 'the agent'}`
    : effect === 'cannot-start' ? 'This gateway cannot start agents from here'
    : effect === 'starts' && !isFinished(task) && task.status !== 'review' ? `${laneTitle(WORK_LANE)} starts ${agentName}`
    : null;

  return (
    <PanelScroll ref={scroller} tabIndex={-1} className="motion-page-in task-scroll">
      <div ref={content} className="steady">
        <TaskHead
          task={task}
          board={board}
          asksOk={asksOk}
          title={waits ? <TaskTitle task={task} onSave={(title, base) => edit(task, () => ({ title }), (latest) => latest.title !== base)} /> : undefined}
          action={command && !asksOk && questions.length === 0 && chat && onOpenChat
            // It waits for an OK that can only be given in its chat
            ? <Button variant="main" onClick={() => onOpenChat(chat)}>Open the chat</Button>
            : (
              <Leaving key={`${state} ${task.pending ?? ''}`} onLeave={stay}>
                <TitleAction task={task} state={state} agentName={agentName} canStart={effect !== 'cannot-start'} moves={moves} />
              </Leaving>
            )}
        />
        {refreshError && (
          <p role="alert" className="type-small task-note text-red-text">
            Could not refresh the task. {refreshError} <WordButton onClick={onRetry}>Retry</WordButton>
          </p>
        )}
        <AskedPart
          task={task}
          open={waits}
          draft={draft.asked}
          onDraft={(asked) => write({ asked })}
          onSave={(text, base) => edit(task, () => ({ description: text || null }), (latest) => (latest.description ?? '') !== base)}
        />
        {notes.length > 0 && (
          <PanelPart name="You said">
            <ol className="flex flex-col gap-[0.6667rem]">
              {notes.map((one) => (
                <li key={`${one.at}:${one.note}`}>
                  <p className="type-reading whitespace-pre-wrap [overflow-wrap:anywhere]">{one.note}</p>
                  <p className="type-small">
                    {one.by !== 'operator' && `${people.agent(one.by.replace(/^agent:/, '')).name}, `}{dayWords(one.at, now)}
                  </p>
                </li>
              ))}
            </ol>
          </PanelPart>
        )}
        {state === 'working' && task.run?.status === 'running' && <SoFar run={task.run} agentName={agentName ?? 'the agent'} />}
        {asksOk && <TaskApproval waits={oks} main={!beside} onLeave={stay} />}
        {questions.length > 0 && (
          <PanelPart name="Question"><TaskQuestion prompts={questions} main={!beside && !asksOk} onLeave={stay} /></PanelPart>
        )}
        {task.result?.trim() && !working && (
          <PanelPart name="Result"><TaskText text={task.result} className="type-reading" /></PanelPart>
        )}
        {state === 'review' && (
          <YourCall
            agentName={agentName}
            note={draft.call ?? ''}
            main={!beside}
            onNote={(call) => write({ call })}
            onApprove={() => { moves.approve(task); onClose(); }}
            onSendBack={(note) => {
              // Until the note has reached the task it stays here
              void moves.sendBack(task, note).then((sent) => { if (sent) writeTaskDraft(task, { call: '' }); });
              onClose();
            }}
          />
        )}
        <TaskLinks
          task={task}
          rows={board.filtered || board.loading || board.error ? undefined : board.rows}
          laneTitle={laneTitle}
          open={waits}
          onOpenTask={onOpenTask}
          onAdd={async (added) => linkWords(await edit(task, (latest) => ({
            prerequisiteIds: [...(latest.prerequisiteIds ?? []).filter((one) => one !== added.id), added.id],
            prerequisiteCreations: [{ id: added.id, creationId: added.creationId ?? null }],
          })))}
          onRemove={async (removed) => linkWords(await edit(task, (latest) => ({
            prerequisiteIds: (latest.prerequisiteIds ?? []).filter((one) => one !== removed),
          })))}
        />
        <TaskFacts
          task={task}
          agents={board.agents}
          columns={board.boardConfig?.columns}
          laneTitle={laneTitle}
          moveNote={moveNote}
          onMove={(status) => moves.move(task, status, 0)}
          canReassign={!working && state !== 'review' && !task.pending}
          personName={person.kind === 'nobody' ? 'Nobody' : person.name}
          added={addedWords(task, now, (agent) => people.agent(agent).name)}
          onSave={(change, clashes) => edit(task, () => change, clashes)}
        />
        <div className="h-[2.6667rem]" />
      </div>
    </PanelScroll>
  );
}

/** A button that goes away as it is pressed, such as Start. The page keeps the focus, so that its keys go on working. */
function Leaving({ onLeave, children }: { onLeave: () => void; children: ReactNode }) {
  const root = useRef<HTMLDivElement>(null);
  useLeave(root, onLeave);
  return <div ref={root} className="contents">{children}</div>;
}

function linkWords(saved: Awaited<ReturnType<ReturnType<typeof useTaskEdit>>>): string | null {
  return saved.result === 'failed' ? `The link was not saved. ${saved.words}` : null;
}

/** The one thing to do at the top: start, try again, read the result again, or a clock with Stop. */
function TitleAction({ task, state, agentName, canStart, moves }: {
  task: ShownTask; state: TaskState; agentName: string | null; canStart: boolean; moves: TaskBoard['moves'];
}) {
  const changes = useChanges();
  if (task.pending) return null;
  if (state === 'working' && task.run) {
    return (
      <div className="flex shrink-0 items-center gap-[1.0667rem]">
        <span className="type-mono text-live-text"><RowClock since={task.run.startedAt} /></span>
        <Button {...changes} data-stands="stop" onClick={() => moves.stop(task)}>Stop</Button>
      </div>
    );
  }
  if (state === 'missing') return <Button {...changes} variant="main" data-stands="read" onClick={() => void moves.readAgain(task)}>Read it again</Button>;
  if (!canStart) return null;
  if (state === 'failed') return <Button {...changes} variant="main" data-stands="again" onClick={() => moves.start(task)}>Try again</Button>;
  if (agentName && task.assignee && (state === 'waiting' || state === 'stopped')) {
    return <Button {...changes} variant="main" data-stands="start" onClick={() => moves.start(task)}>Start {agentName}</Button>;
  }
  return null;
}

/** The chat of a run: the first of its three that is in the list. */
function useRunChat(run: TaskRunLink | undefined): string | undefined {
  const { sessions } = useSessionContext();
  return useMemo(() => {
    if (!run) return undefined;
    const known = new Set(sessions.map(getSessionKey));
    return [run.childSessionKey, run.sessionKey, run.parentSessionKey].find((key) => key && known.has(key));
  }, [sessions, run]);
}

/** The bar of the page. Delete asks in place, and what it asks is gone with the next task. */
function TaskBar({ task, onClose, onDelete, onOpenChat }: {
  task: ShownTask | null; onClose: () => void; onDelete: () => void; onOpenChat?: (sessionKey: string) => void;
}) {
  const changes = useChanges();
  const [asking, setAsking] = useState(false);
  const keepIt = useRef<HTMLButtonElement>(null);
  const trash = useRef<HTMLButtonElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  useFreshPress(bar);
  const wasAsking = useRef(false);
  useEffect(() => {
    if (asking) keepIt.current?.focus();
    else if (wasAsking.current) trash.current?.focus();
    wasAsking.current = asking;
  }, [asking]);

  // A task somebody works on is stopped first
  const canDelete = task !== null && task.run?.status !== 'running' && !task.pending;
  if (asking && !canDelete) setAsking(false);

  const chat = useRunChat(task?.run);

  if (asking) {
    return (
      <PanelBar
        ref={bar}
        className="task-bar"
        role="group"
        aria-label={`Delete ${task?.title}`}
        // Delete stands where the button that asks for it was
        data-stands="delete"
        data-owns-escape=""
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          event.stopPropagation();
          setAsking(false);
        }}
      >
        <p className="type-text flex-1 text-heading">Delete this task?</p>
        <Button ref={keepIt} size="row" onClick={() => setAsking(false)}>Keep it</Button>
        <Button {...changes} size="row" variant="danger" onClick={onDelete}>Delete</Button>
      </PanelBar>
    );
  }
  return (
    <PanelBar ref={bar} className="task-bar">
      <PanelBack onClick={onClose}>All tasks</PanelBack>
      <PanelBarEnd>
        {canDelete && <ToolButton {...changes} ref={trash} icon={Trash2} label="Delete this task" onClick={() => setAsking(true)} />}
        {chat && onOpenChat && <ToolButton label="Open the chat" word onClick={() => onOpenChat(chat)} />}
      </PanelBarEnd>
    </PanelBar>
  );
}
