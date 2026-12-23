import { memo, useState, type ReactNode } from 'react';
import { WordButton } from '@/components/ui/WordButton';
import { numberWord } from '@/lib/text/lists';
import type { TaskStatus } from './types';
import type { CardInHand, KanbanCardProps } from './KanbanCard';
import { DraggableCard } from './DraggableCard';
import { foldedWords } from './lib/laneWords';
import type { People } from './lib/people';
import type { ShownTask } from './lib/taskState';

const CARDS_PER_PAGE = 50;

interface TaskLaneProps {
  status: TaskStatus;
  title: string;
  cards: readonly ShownTask[];
  people: People;
  onOpen: KanbanCardProps['onOpen'];
  moves: KanbanCardProps['moves'];
  /** What a card names after "Waits for". */
  waitsFor: (task: ShownTask) => string | undefined;
  /** The task whose page stands beside the list. */
  pickedId?: string;
  /** Left out for a lane that never folds. Folded, it names two of its tasks. */
  folded?: boolean;
  onFold?: (status: TaskStatus) => void;
  /** What the lane says without cards. */
  note?: ReactNode;
  /** What stands above the cards: the field for a new task. */
  first?: ReactNode;
  /** A card in the hand is over this lane. */
  over?: boolean;
  carriedId?: string;
  hand?: CardInHand | null;
  helpId?: string;
}

/**
 * A lane of the panel: its name in the margin and its cards beside it, 50 at a time. The attributes
 * named data- tell Carry where things are.
 */
export const TaskLane = memo(function TaskLane({
  status, title, cards, people, onOpen, moves, waitsFor, pickedId, folded, onFold, note, first, over, carriedId, hand, helpId,
}: TaskLaneProps) {
  const [limit, setLimit] = useState(CARDS_PER_PAGE);
  const drawn = folded ? [] : cards.slice(0, limit);
  const more = folded ? 0 : cards.length - drawn.length;
  const foldWord = folded ? `Show ${numberWord(cards.length)}` : 'Hide';
  return (
    <section className="task-lane panel-part" data-lane={status} data-folded={folded ? '' : undefined} data-over={over ? '' : undefined} aria-label={title}>
      <div className="task-lane-margin">
        <h3 className="type-card [overflow-wrap:anywhere]">{title}</h3>
        <span className="sr-only">{cards.length} {cards.length === 1 ? 'task' : 'tasks'}</span>
        {folded !== undefined && cards.length > 0 && (
          <WordButton data-fold="" className="task-lane-fold" aria-expanded={!folded} aria-label={`${foldWord} in ${title}`} onClick={() => onFold?.(status)}>{foldWord}</WordButton>
        )}
      </div>
      <div className="task-lane-cards" data-list="" data-before={0} data-count={cards.length}>
        {first && <div data-first="">{first}</div>}
        {drawn.map((task) => (
          <DraggableCard
            key={task.id}
            form="low"
            task={task}
            person={people.of(task)}
            onOpen={onOpen}
            moves={moves}
            waitsFor={waitsFor(task)}
            helpId={helpId}
            picked={task.id === pickedId}
            hand={task.id === carriedId ? hand : null}
          />
        ))}
        {folded && cards.length > 0 && <p className="lane-note type-small">{foldedWords(cards)}</p>}
        {cards.length === 0 && !first && (typeof note === 'string' ? <p className="lane-note type-small">{note}</p> : note)}
        {more > 0 && (
          <p className="lane-note type-small" data-foot="">
            <WordButton onClick={() => setLimit((to) => to + CARDS_PER_PAGE)}>Show {Math.min(CARDS_PER_PAGE, more)} more</WordButton>, {more} to go
          </p>
        )}
      </div>
    </section>
  );
});
