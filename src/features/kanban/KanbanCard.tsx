import { memo, useLayoutEffect, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { AgentKey, PersonKey } from '@/components/ui/AgentKey';
import { Button } from '@/components/ui/button';
import { useMinute } from '@/hooks/useMinute';
import { RowClock } from '@/features/sessions/RowClock';
import { useChanges } from '@/features/workspace/panel';
import type { PaneState } from '@/lib/paneState';
import { cn } from '@/lib/utils';
import { CardSteps } from './CardSteps';
import { useOnScreen } from './hooks/useOnScreen';
import { useReviewResult } from './hooks/useReviewResult';
import { useTaskQuestions, useWaitsForOk } from './hooks/useTaskQuestions';
import type { TaskMoves } from './hooks/useTaskMoves';
import type { TaskPerson } from './lib/people';
import {
  doneWhen, dueWords, firstSentence, lightOf, plainWords, reasonOf, taskState, waitsNote, type ShownTask, type TaskState,
} from './lib/taskState';
import { getTaskPriority, priorityWord } from './tone';
import './board.css';

/** What makes a card one that can be picked up. From useDraggable, by way of DraggableCard. */
export interface CardGrip {
  /** Take the card's own element, and its grip. */
  holdCard: (element: HTMLElement | null) => void;
  holdGrip: (element: HTMLElement | null) => void;
  listeners?: Record<string, (event: never) => void>;
  /** The id of the words that say how a card is moved by keys. */
  helpId?: string;
}

/** A card in the hand. */
export interface CardInHand {
  /** The label under it: what the drop will do. */
  words: string | null;
  /** The drop starts or stops its agent, so the card lights up or goes dark. */
  effect: 'starts' | 'stops' | null;
}

export interface KanbanCardProps {
  task: ShownTask;
  person: TaskPerson;
  /** tall: on the board. low: one row, for the panel, the Desk and the chat. */
  form?: 'tall' | 'low';
  /** Opens the task: a press on the card, Enter on its title, or Answer. */
  onOpen: (task: ShownTask, event: MouseEvent | KeyboardEvent) => void;
  /** What the buttons do. Without it the card only shows, and only Answer is left. */
  moves?: Pick<TaskMoves, 'approve' | 'start' | 'readAgain'>;
  /** The titles a low card names after "Waits for". */
  waitsFor?: string;
  /** The task whose page stands beside the list. */
  picked?: boolean;
  grip?: CardGrip;
  hand?: CardInHand | null;
  className?: string;
}

/** The dots a card is picked up by. */
function Grip({ title, hold, helpId }: { title: string; hold: CardGrip['holdGrip']; helpId?: string }) {
  const changes = useChanges();
  return (
    <button {...changes} ref={hold} type="button" className="card-grip" data-grip="" aria-label={`Move ${title}`} aria-describedby={helpId} title="Drag to move">
      <svg viewBox="0 0 14 14" aria-hidden="true" fill="currentColor">
        <path d="M4 2h2v2H4zM8 2h2v2H8zM4 6h2v2H4zM8 6h2v2H8zM4 10h2v2H4zM8 10h2v2H8z" />
      </svg>
    </button>
  );
}

function TaskKey({ person, state, size }: { person: TaskPerson; state: PaneState; size: 22 | 28 }) {
  if (person.kind === 'agent') return <AgentKey name={person.name} letters={person.letters} agentId={person.id} state={state} size={size} decorative={size === 22} />;
  return <PersonKey who={person.kind} state={state} size={size} />;
}

interface FaceProps extends KanbanCardProps {
  /** What the agent asks, when it does. */
  question?: Asked;
}

/** What an agent waits for, as its card says it. */
interface Asked {
  words: string;
  /** It wants an OK for a command. That is given in its chat, and the task's page leads there. */
  command: boolean;
}

/** The button that fits the state. At most one stands on a card. */
function CardAction({ state, question, task, moves, onOpen }: Pick<FaceProps, 'question' | 'task' | 'moves' | 'onOpen'> & { state: TaskState }) {
  const changes = useChanges();
  if (state === 'asks') return <Button size="row" onClick={(event) => onOpen(task, event)}>{question?.command ? 'Open' : 'Answer'}</Button>;
  if (!moves || task.pending) return null;
  if (state === 'review') return <Button {...changes} size="row" onClick={() => moves.approve(task)}>Approve</Button>;
  if (state === 'failed') return <Button {...changes} size="row" onClick={() => moves.start(task)}>Try again</Button>;
  if (state === 'missing') return <Button {...changes} size="row" onClick={() => void moves.readAgain(task)}>Read it again</Button>;
  return null;
}

function Priority({ task, face }: { task: ShownTask; face: 'type-mono' | 'type-small' }) {
  const word = priorityWord(task.priority);
  if (!word) return null;
  const low = getTaskPriority(task.priority) === 'low';
  return <span className={cn(face, 'shrink-0', !low && face === 'type-mono' && 'text-heading')}>{word}</span>;
}

function CardFace({ task, person, form = 'tall', onOpen, moves, waitsFor, picked, grip, hand, question, className }: FaceProps) {
  const now = useMinute();
  const state = taskState(task, question !== undefined);
  const effect = hand?.effect ?? null;
  const light = effect === 'starts' ? 'live' : effect === 'stops' ? 'off' : lightOf(state);
  const rests = state === 'done';
  const reason = reasonOf(task) ?? (state === 'failed' ? 'The run failed and gave no reason.' : null);
  const running = task.run?.status === 'running' && !task.pending ? task.run : null;
  const clock = running && state === 'working' && (
    <span className={cn('type-mono shrink-0', effect !== 'stops' && 'text-live-text')}><RowClock since={running.startedAt} /></span>
  );
  const steps = running && state === 'working' && <CardSteps run={running} stopping={effect === 'stops'} />;
  const title = (
    <button
      type="button"
      className={cn('card-open type-card', rests && 'text-foreground')}
      data-card-open=""
      onClick={(event) => onOpen(task, event)}
    >
      {task.title}
    </button>
  );
  const frame = {
    'data-card': task.id,
    'data-stands': `task ${task.id} ${state}`,
    'data-row': task.id,
    'data-form': form,
    'data-edge': light === 'off' ? undefined : light,
    'data-rest': rests ? '' : undefined,
    'data-lift': hand ? 'hand' : 'near',
    'data-hand': hand ? '' : undefined,
    'data-picked': picked ? '' : undefined,
    'aria-label': task.title,
  };
  const label = hand?.words && (
    <span
      className={cn('card-effect type-text', effect === 'starts' && 'text-live-text', effect === 'stops' && 'text-red-text')}
      data-effect={effect ?? undefined}
      aria-hidden="true"
    >
      {hand.words}
    </span>
  );

  if (form === 'low') {
    const line = lowLine({ state, reason, question: question?.words, waitsFor });
    return (
      <article ref={grip?.holdCard} className={cn('task-card surface-plate', className)} {...frame} {...grip?.listeners}>
        <div className="card-row">
          <TaskKey person={person} state={light} size={28} />
          <div className="card-words">
            <h4>{title}</h4>
            {steps}
            {line && <p className={cn('type-small truncate', line.failed && 'text-red-text')} title={line.text}>{line.text}</p>}
            {!line && state === 'review' && <ResultWords task={task} form="low" />}
          </div>
          {!rests && (state === 'waiting' || state === 'stopped' || getTaskPriority(task.priority) === 'low') && <Priority task={task} face="type-small" />}
          {rests && task.completedAt && <span className="type-small shrink-0">{doneWhen(task, now, true)}</span>}
          {clock}
          <CardAction state={state} question={question} task={task} moves={moves} onOpen={onOpen} />
          {grip && <Grip title={task.title} hold={grip.holdGrip} helpId={grip.helpId} />}
        </div>
        {label}
      </article>
    );
  }

  const words = reason ?? question?.words ?? plainWords(task.descriptionPreview ?? task.description);
  const labels = task.labels.join(', ');
  const due = rests ? null : dueWords(task, now);
  const note = rests ? doneWhen(task, now) : state === 'stopped' ? 'Stopped' : waitsNote(task);
  return (
    <article ref={grip?.holdCard} className={cn('task-card surface-plate', className)} {...frame} {...grip?.listeners}>
      <div className="card-top">
        <div className="card-meta">
          {labels && <span className="type-mono min-w-0 flex-1 truncate" title={task.labels.length > 1 ? labels : undefined}>{labels}</span>}
          {!rests && <Priority task={task} face="type-mono" />}
        </div>
        {grip && <Grip title={task.title} hold={grip.holdGrip} helpId={grip.helpId} />}
        <h3>{title}</h3>
      </div>
      {!reason && state === 'review' ? <ResultWords task={task} form="tall" /> : !rests && words && <p className={cn('card-about type-small', reason && 'text-red-text')} title={reason ?? undefined}>{words}</p>}
      {steps}
      <div className="card-foot">
        {person.kind === 'agent' && <TaskKey person={person} state={light} size={22} />}
        <span className="min-w-0 flex-1 truncate">
          <span className={cn(rests || person.kind === 'nobody' ? 'text-muted-foreground' : 'text-foreground')}>{person.name}</span>
          {state === 'asks' && <> <span className="card-asks type-small text-operator-text">{question?.command ? 'needs your OK' : 'asks you'}</span></>}
          {due && (
            <time className={cn('type-mono ms-[0.5333rem]', due.past && 'text-red-text')} dateTime={new Date(task.dueAt ?? 0).toISOString()} title={`Due ${due.text}`}>
              <span className="sr-only">{due.past ? 'was due ' : 'due '}</span>{due.text}
            </time>
          )}
        </span>
        {note && <span className="type-small shrink-0">{note}</span>}
        {clock}
        <CardAction state={state} question={question} task={task} moves={moves} onOpen={onOpen} />
      </div>
      {label}
    </article>
  );
}

/**
 * What came out of a task that waits for a review: two lines of it on a tall card, its first sentence
 * on a low one. The room for it is there before it is, so nothing moves when it comes.
 */
function ResultWords({ task, form }: { task: ShownTask; form: 'tall' | 'low' }) {
  const { element, seen } = useOnScreen<HTMLParagraphElement>();
  const result = useReviewResult(task, seen);
  const look = form === 'low' ? 'type-small truncate' : 'card-about type-small';
  if (result === null) return <p ref={element} className={look} data-waits="" aria-hidden="true">&nbsp;</p>;
  const words = form === 'low' ? firstSentence(result) : plainWords(result) || plainWords(task.descriptionPreview ?? task.description);
  return words ? <p className={look} title={form === 'low' ? words : undefined}>{words}</p> : null;
}

/** The line under a low card's title. */
function lowLine({ state, reason, question, waitsFor }: {
  state: TaskState; reason: string | null; question?: string; waitsFor?: string;
}): { text: string; failed?: boolean } | null {
  if (reason) return { text: reason, failed: true };
  if (question) return { text: question };
  if (state === 'stopped') return { text: 'Stopped' };
  if (state === 'waiting' && waitsFor) return { text: `Waits for ${waitsFor}` };
  return null;
}

/** Listens for what holds a run. Only cards whose agent works have that, so the others stay still. */
function QuestionReader({ task, onQuestion }: { task: ShownTask; onQuestion: (question: Asked | undefined) => void }) {
  const asked = useTaskQuestions(task)[0];
  const command = useWaitsForOk(task) && !asked;
  const words = asked ? asked.questions[0]?.question || asked.message || 'It has a question.' : command ? 'Waits for your OK on a command' : undefined;
  useLayoutEffect(() => {
    onQuestion(words === undefined ? undefined : { words, command });
    return () => onQuestion(undefined);
  }, [words, command, onQuestion]);
  return null;
}

/**
 * A task as a card: one form for the board, one low form for lists. Its lower edge and its key light
 * up with its state, and there is one button for what the state asks for.
 */
export const KanbanCard = memo(function KanbanCard(props: KanbanCardProps) {
  const [question, setQuestion] = useState<Asked>();
  const working = props.task.run?.status === 'running' && !props.task.pending;
  // The face stays the same element when its agent starts or stops, so the focus stays on it
  return (
    <>
      {working && <QuestionReader task={props.task} onQuestion={setQuestion} />}
      <CardFace {...props} question={working ? question : undefined} />
    </>
  );
});
