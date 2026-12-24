import { useEffect, useRef, type CSSProperties, type ReactNode } from 'react';
import { DndContext } from '@dnd-kit/core';
import { Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useFreshPress } from '@/hooks/useFreshPress';
import type { TaskStatus } from './types';
import type { KanbanCardProps } from './KanbanCard';
import { KanbanColumn } from './KanbanColumn';
import { LaneNames } from './LaneNames';
import { SILENT, useKanbanDragDrop } from './hooks/useKanbanDragDrop';
import type { TaskBoard } from './hooks/useTaskBoard';
import { emptyLane } from './lib/laneWords';
import './board.css';

const HELP_ID = 'task-move-help';

interface KanbanBoardProps {
  board: TaskBoard;
  onOpen: KanbanCardProps['onOpen'];
  selectedId?: string;
  /** Bring the card of the open task into view: it was opened from somewhere else. */
  reveal?: boolean;
  onCreateTask: () => void;
  /** The field for a new task, on top of the lane it goes to. */
  newTask?: { status: TaskStatus; card: ReactNode } | null;
}

/** The lanes side by side, and the cards that are carried between them. */
export function KanbanBoard({ board, onOpen, selectedId, reveal, onCreateTask, newTask }: KanbanBoardProps) {
  const { boardColumns, cardsIn, laneTitle, people, moves, rows, filtered } = board;
  const lanes = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  useFreshPress(scroller);
  const slot = useRef<HTMLDivElement>(null);
  const { sensors, carried, hand, said, onDragStart, onDragEnd, onDragCancel } = useKanbanDragDrop({
    board: lanes, scroller, slot, rows, moves, laneTitle,
  });

  // Once per task, and again when it was opened from elsewhere after another one
  const revealed = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!selectedId || !reveal) {
      revealed.current = undefined;
      return;
    }
    if (revealed.current === selectedId) return;
    const card = Array.from(scroller.current?.querySelectorAll<HTMLElement>('[data-card]') ?? []).find((element) => element.dataset.card === selectedId);
    if (!card) return;
    revealed.current = selectedId;
    card.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [selectedId, reveal, rows]);

  const bare = rows.length === 0;
  const noteFor = (status: TaskStatus) => {
    if (filtered) return 'No task matches here.';
    if (!bare || status !== 'todo') return emptyLane(status, { bare, canStart: moves.canStart });
    return <Button className="w-full border-dashed bg-transparent shadow-none" onClick={onCreateTask}><Plus aria-hidden="true" />Add the first task</Button>;
  };

  return (
    <DndContext sensors={sensors} autoScroll={false} accessibility={SILENT} onDragStart={onDragStart} onDragEnd={onDragEnd} onDragCancel={onDragCancel}>
      <LaneNames scroller={scroller} lanes={boardColumns.map((status) => ({ status, title: laneTitle(status), count: cardsIn(status).length }))} />
      <div
        ref={scroller}
        className="board-scroll"
        // Escape puts the card back, and does nothing else
        data-owns-escape={carried ? '' : undefined}
        onFocus={(event) => {
          // Reached by keyboard, a card comes out from under the page of the open task. Under a pointer it stays.
          if (!selectedId || carried || !event.target.matches(':focus-visible')) return;
          event.target.closest('[data-card]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
        }}
      >
        <div ref={lanes} className="board-lanes" style={{ '--lanes': boardColumns.length } as CSSProperties}>
          {boardColumns.map((status) => (
            <KanbanColumn
              key={status}
              status={status}
              title={laneTitle(status)}
              cards={cardsIn(status)}
              people={people}
              onOpen={onOpen}
              moves={moves}
              selectedId={selectedId}
              note={noteFor(status)}
              first={newTask?.status === status ? newTask.card : undefined}
              over={carried?.status === status}
              carriedId={carried && cardsIn(status).some((task) => task.id === carried.id) ? carried.id : undefined}
              hand={hand}
              helpId={HELP_ID}
            />
          ))}
          <div ref={slot} className="board-slot paper-hatch" aria-hidden="true" />
        </div>
      </div>
      <p id={HELP_ID} className="sr-only">Press Space to pick the card up, the arrow keys to move it, Space to drop it and Escape to put it back.</p>
      <p className="sr-only" aria-live="assertive">{said}</p>
    </DndContext>
  );
}
