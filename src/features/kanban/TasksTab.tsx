/**
 * The Tasks panel: the board in one column beside the chat, what needs you on top, and the page of a
 * task in place of the list or beside it. What a move does is the same as on the board (useTaskBoard).
 */
import './tasks.css';
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { DndContext } from '@dnd-kit/core';
import { Plus, SquareKanban } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ToolButton } from '@/components/ui/ToolButton';
import { useSessionContext } from '@/contexts/SessionContext';
import { getRootAgentId } from '@/features/sessions/sessionKeys';
import {
  AgentKeys, needOf, needsOnBoard, PanelBar, PanelBarEnd, PanelLead, PanelPages, PanelScroll, PANEL_WORDS, publishSignals, taskSignals,
  useChanges, usePanel, usePanelLoad, usePanelPage, usePanelSignals,
} from '@/features/workspace/panel';
import { useSidePanelState } from '@/features/workspace/sidePanelState';
import { useFreshPress } from '@/hooks/useFreshPress';
import type { KanbanCardProps } from './KanbanCard';
import { NewTaskCard } from './NewTaskCard';
import { Proposals } from './Proposals';
import { Slides } from './Slides';
import { TaskLane } from './TaskLane';
import { WorkboardView } from './WorkboardView';
import { SILENT, useKanbanDragDrop } from './hooks/useKanbanDragDrop';
import { useProposals } from './hooks/useProposals';
import { useStandingPage } from './hooks/useStandingPage';
import { useSteadyField } from './hooks/useSteadyField';
import { useTaskBoard } from './hooks/useTaskBoard';
import { useAskingChats } from './hooks/useTaskQuestions';
import { placeAmong } from './lib/boardRows';
import { emptyLane, headlineOf, stackOrder, startsFolded, waitsFor } from './lib/laneWords';
import { WORK_LANE } from './lib/moves';
import { assigneeValue, canHoldTasks } from './lib/people';
import { STACKED } from './lib/stack';
import { taskAgentId, type ShownTask } from './lib/taskState';
import { TaskPage } from './page/TaskPage';
import type { TaskStatus } from './types';

const HELP_ID = 'task-lane-help';

/** Stands beside the list while there is no task to show there, so the list keeps its width. */
const NO_TASK = 'none';

interface TasksTabProps {
  /** The workspace stays mounted while the full board is in front. */
  inView?: boolean;
  onOpenBoard?: () => void;
  /** Opens the chat of a task's run. */
  onOpenSession?: (sessionKey: string) => void;
}

export function TasksTab({ inView = true, ...props }: TasksTabProps) {
  const { active } = usePanel();
  return (
    <WorkboardView stacked active={active && inView} onOpenBoard={props.onOpenBoard}>
      {(source) => <NerveTasks {...props} source={source} />}
    </WorkboardView>
  );
}

function NerveTasks({ onOpenBoard, onOpenSession, source }: TasksTabProps & { source: ReactNode }) {
  const { active, tell, wide, compact } = usePanel();
  const board = useTaskBoard({ active, tell });
  const { rows, cardsIn, laneTitle, people, agents, moves, boardColumns, newIn, addTask, known } = board;
  const { proposals, loading: proposalsLoading, error: proposalError, refetch, approveProposal, rejectProposal } = useProposals({ active });
  const { currentSession } = useSessionContext();
  const { whole } = useSidePanelState();
  const besideChat = compact || whole ? undefined : currentSession;
  const { approvals, aside } = usePanelSignals();
  const asking = useAskingChats();
  const changes = useChanges();

  /* ── What shows: one agent's tasks or all, lane by lane ── */
  const [who, setWho] = useState<string | null>(null);
  const [unfolded, setUnfolded] = useState<ReadonlySet<TaskStatus>>(() => new Set());
  const isFolded = useCallback((status: TaskStatus) => startsFolded(status) && !unfolded.has(status), [unfolded]);
  const toggleFold = useCallback((status: TaskStatus) => setUnfolded((open) => {
    const next = new Set(open);
    if (!next.delete(status)) next.add(status);
    return next;
  }), []);
  const lanes = useMemo(() => stackOrder(boardColumns), [boardColumns]);
  const shown = useMemo(
    () => new Map(lanes.map((status) => [status, who === null ? cardsIn(status) : cardsIn(status).filter((task) => taskAgentId(task) === who)])),
    [lanes, cardsIn, who],
  );
  const ordered = useMemo(() => lanes.flatMap((status) => shown.get(status) ?? []), [lanes, shown]);
  const byId = useMemo(() => new Map(rows.map((task) => [task.id, task])), [rows]);
  // On a board with nothing on it the keys say who could do something
  const keys = useMemo(() => {
    const busy = new Set(rows.filter((task) => boardColumns.includes(task.status)).map(taskAgentId));
    return agents.filter((agent) => (rows.length === 0 ? canHoldTasks(agent) : busy.has(agent.id) || agent.id === who));
  }, [agents, rows, boardColumns, who]);

  /* ── What needs you: one rule for the headline, the lamp and the count in the top bar ── */
  const signals = useMemo(() => taskSignals(rows), [rows]);
  const waiting = proposalError ? null : proposals.length;
  useEffect(() => {
    if (known) publishSignals({ tasks: signals });
  }, [known, signals]);
  useEffect(() => {
    if (!proposalsLoading && waiting !== null) publishSignals({ proposals: waiting });
  }, [proposalsLoading, waiting]);
  const needs = needsOnBoard({ tasks: signals, approvals, proposals: waiting, aside }, asking);
  const headline = headlineOf(needs ?? { review: 0, answer: 0, approve: 0, proposals: 0 }, {
    tasks: rows.length, working: cardsIn(WORK_LANE).length, workLane: laneTitle(WORK_LANE), canStart: moves.canStart,
  });
  const needy = useMemo(() => {
    const wants = new Set(signals.filter((signal) => needOf(signal, approvals, asking)).map((signal) => signal.id));
    return ordered.find((task) => wants.has(task.id));
  }, [ordered, signals, approvals, asking]);

  /* ── The page ── */
  const standing = useStandingPage(ordered, needy);
  const page = usePanelPage(standing.id ?? NO_TASK);
  const { open: openPage, close: closePage } = page;
  const open = useCallback<KanbanCardProps['onOpen']>((task, event) => openPage(task.id, event), [openPage]);
  const leaveStanding = standing.leave;
  const close = useCallback(() => {
    leaveStanding();
    closePage();
  }, [leaveStanding, closePage]);
  // A task that is gone has no page. One that was on screen when somebody deleted it is spoken of.
  const seen = useRef<string | null>(null);
  const isHere = page.id !== null && byId.has(page.id);
  useEffect(() => {
    if (isHere) {
      seen.current = page.id;
      return;
    }
    if (page.id === null || !known || board.loading || board.error) return;
    if (seen.current === page.id) tell({ text: 'This task is gone from the board.' });
    closePage();
  }, [isHere, page.id, known, board.loading, board.error, closePage, tell]);
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing || wide || page.id === null) return;
    if (!(event.target instanceof Element) || !event.target.closest('.panel-view') || event.target.closest('[data-owns-escape]')) return;
    // Used up here, so it does not also stop a reply in the chat
    event.preventDefault();
    event.stopPropagation();
    close();
  };

  /* ── A new task ── */
  const [creating, setCreating] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  const startCreating = useCallback(() => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setCreating(true);
  }, []);
  const stopCreating = useCallback(() => {
    setCreating(false);
    opener.current?.focus({ preventScroll: true });
  }, []);
  const add = useCallback<typeof addTask>(async (task) => {
    await addTask(task);
    // Nobody adds a task to not see it
    setWho((picked) => (picked === null || task.assignee === assigneeValue(picked) ? picked : null));
  }, [addTask]);

  /* ── Carrying cards ── */
  const stack = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  useFreshPress(scroller);
  const slot = useRef<HTMLDivElement>(null);
  // A new task is written while cards come and go above it
  useSteadyField(scroller, stack);
  const carrying = useMemo(() => ({
    effectOf: moves.effectOf,
    dropWords: moves.dropWords,
    // The place among the cards on show, as a place in the whole lane
    move: (task: ShownTask, status: TaskStatus, index: number) => moves.move(task, status, placeAmong(cardsIn(status), shown.get(status) ?? [], task.id, index)),
  }), [moves, cardsIn, shown]);
  // What can change the place of a lane or a card. Drawings for anything else are not measured.
  const { title: headlineTitle } = headline;
  const places = useMemo(() => ({ shown, unfolded, creating, headlineTitle }), [shown, unfolded, creating, headlineTitle]);
  const { sensors, carried, hand, said, onDragStart, onDragEnd, onDragCancel } = useKanbanDragDrop({
    board: stack, scroller, slot, rows, moves: carrying, laneTitle, layout: STACKED,
  });

  const load = usePanelLoad({ words: PANEL_WORDS.tasks, known, error: board.error, retry: () => void board.fetchTasks() });
  const waitsOf = useCallback((task: ShownTask) => waitsFor(task, (id) => byId.get(id)), [byId]);
  const taskTitles = useMemo(() => Object.fromEntries(rows.map((task) => [task.id, task.title])), [rows]);
  const bare = rows.length === 0;
  const noteFor = (status: TaskStatus) => {
    if (who !== null && cardsIn(status).length > 0) return `${people.agent(who).name} has nothing here.`;
    if (!bare || status !== newIn) return emptyLane(status, { bare, canStart: moves.canStart });
    return <button type="button" className="first-task" {...changes} onClick={startCreating}><Plus aria-hidden="true" />Add the first task</button>;
  };

  const openBoard = onOpenBoard && <ToolButton icon={SquareKanban} label="Open board" word className="open-board" onClick={onOpenBoard} />;
  const list = (
    <>
      {source && <PanelBar>{source}<PanelBarEnd>{openBoard}</PanelBarEnd></PanelBar>}
      <PanelBar>
        <AgentKeys all label="Whose tasks to show" agents={keys} picked={who} onPick={setWho} />
        <PanelBarEnd>
          {!source && openBoard}
          <Button size="row" {...changes} className="open-new-task" onClick={startCreating}><Plus aria-hidden="true" />New task</Button>
        </PanelBarEnd>
      </PanelBar>
      <DndContext sensors={sensors} autoScroll={false} accessibility={SILENT} onDragStart={onDragStart} onDragEnd={onDragEnd} onDragCancel={onDragCancel}>
        <PanelScroll ref={scroller} data-owns-escape={carried ? '' : undefined}>
          <div ref={stack} className="task-stack">
            <PanelLead
              load={load}
              title={headline.title}
              note={headline.note}
              action={proposals.length > 0 && (
                <Proposals
                  size="row"
                  proposals={proposals}
                  loading={proposalsLoading}
                  error={proposalError}
                  onRetry={() => void refetch()}
                  onApprove={async (id) => {
                    await approveProposal(id);
                    await Promise.all([board.fetchTasks({ silent: true }), refetch({ silent: true })]);
                  }}
                  onReject={async (id) => {
                    await rejectProposal(id);
                    await refetch({ silent: true });
                  }}
                  taskTitles={taskTitles}
                />
              )}
            />
            {load.readable && (
              <Slides board={stack} places={places} carrying={carried !== null}>
                {lanes.map((status) => {
                  const cards = shown.get(status) ?? [];
                  return (
                    <TaskLane
                      key={status}
                      status={status}
                      title={laneTitle(status)}
                      cards={cards}
                      people={people}
                      onOpen={open}
                      moves={moves}
                      waitsFor={waitsOf}
                      pickedId={wide ? page.shown ?? undefined : undefined}
                      folded={startsFolded(status) ? isFolded(status) : undefined}
                      onFold={toggleFold}
                      note={noteFor(status)}
                      first={creating && status === newIn
                        ? <NewTaskCard agents={agents} agentId={who ?? getRootAgentId(currentSession)} onAdd={add} onClose={stopCreating} />
                        : undefined}
                      over={carried?.status === status}
                      carriedId={carried && cards.some((task) => task.id === carried.id) ? carried.id : undefined}
                      hand={hand}
                      helpId={HELP_ID}
                    />
                  );
                })}
              </Slides>
            )}
            <div ref={slot} className="board-slot paper-hatch" aria-hidden="true" />
          </div>
        </PanelScroll>
        <p id={HELP_ID} className="sr-only">Press Space to pick the card up, the up and down arrow keys to move it through the lanes, Space to drop it and Escape to put it back.</p>
        <p className="sr-only" aria-live="assertive">{said}</p>
      </DndContext>
    </>
  );

  return (
    <div className="contents" onKeyDown={onKeyDown}>
      <PanelPages page={page} list={list}>
        {(id) => (id === NO_TASK
          ? <><PanelBar />{known && <p className="type-title no-task">{bare ? 'Tasks open here' : 'Pick a task to see it here'}</p>}</>
          : <TaskPage id={id} board={board} onClose={close} onOpenTask={(task) => openPage(task.id)} onOpenChat={onOpenSession} besideChat={besideChat} />)}
      </PanelPages>
    </div>
  );
}
