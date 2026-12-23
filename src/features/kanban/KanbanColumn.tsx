import { memo, useMemo, useState, type ReactNode } from 'react';
import { RuleNode } from '@/components/ui/Diamond';
import { WordButton } from '@/components/ui/WordButton';
import type { TaskStatus } from './types';
import type { CardInHand, KanbanCardProps } from './KanbanCard';
import { DraggableCard } from './DraggableCard';
import type { People } from './lib/people';
import type { ShownTask } from './lib/taskState';

const CARDS_PER_PAGE = 50;

interface KanbanColumnProps {
  status: TaskStatus;
  title: string;
  cards: readonly ShownTask[];
  people: People;
  onOpen: KanbanCardProps['onOpen'];
  moves: KanbanCardProps['moves'];
  /** The task whose page is open. The lane goes to the page of cards it is on. */
  selectedId?: string;
  /** What an empty lane says. */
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
 * A lane: its name and count, which stay in view, and its cards on graph paper, 50 at a time.
 * The attributes named data- tell Carry where things are.
 */
export const KanbanColumn = memo(function KanbanColumn({
  status, title, cards, people, onOpen, moves, selectedId, note, first, over, carriedId, hand, helpId,
}: KanbanColumnProps) {
  const [start, setStart] = useState(0);
  const [limit, setLimit] = useState(CARDS_PER_PAGE);
  // Straight to the page of the open task: drawing every card before it would make the last one slow
  const [followed, setFollowed] = useState<string>();
  const at = selectedId && selectedId !== followed ? cards.findIndex((task) => task.id === selectedId) : -1;
  if (selectedId !== followed && (at >= 0 || !selectedId)) {
    setFollowed(selectedId);
    if (at >= 0 && (at < start || at >= limit)) {
      const page = Math.floor(at / CARDS_PER_PAGE) * CARDS_PER_PAGE;
      setStart(page);
      setLimit(page + CARDS_PER_PAGE);
    }
  } else if (start > 0 && start >= cards.length) {
    setStart(0);
    setLimit(CARDS_PER_PAGE);
  }
  const drawn = useMemo(() => cards.slice(start, limit), [cards, start, limit]);
  const more = cards.length - limit;

  return (
    <section className="board-lane" data-lane={status} data-over={over ? '' : undefined} aria-label={title}>
      <div className="lane-head" data-column-head="">
        <RuleNode className="left-[-0.5px] top-full [.board-lane:first-child_&]:hidden" />
        <h2 className="type-card min-w-0 flex-1 truncate" title={title}>{title}</h2>
        <span className="type-mono shrink-0" aria-hidden="true">{cards.length}</span>
        <span className="sr-only">{cards.length} {cards.length === 1 ? 'task' : 'tasks'}</span>
      </div>
      <div className="lane-cards paper-graph" data-list="" data-before={start} data-count={cards.length}>
        {first}
        {start > 0 && (
          <p className="lane-note type-small">
            <WordButton onClick={() => setStart((from) => Math.max(0, from - CARDS_PER_PAGE))}>Show {Math.min(CARDS_PER_PAGE, start)} earlier</WordButton>, {start} before these
          </p>
        )}
        {drawn.map((task) => (
          <DraggableCard
            key={task.id}
            task={task}
            person={people.of(task)}
            onOpen={onOpen}
            moves={moves}
            helpId={helpId}
            picked={task.id === selectedId}
            hand={task.id === carriedId ? hand : null}
          />
        ))}
        {cards.length === 0 && !first && note && <div className="lane-note type-small">{note}</div>}
        {more > 0 && (
          <p className="lane-note type-small" data-foot="">
            <WordButton onClick={() => setLimit((to) => to + CARDS_PER_PAGE)}>Show {Math.min(CARDS_PER_PAGE, more)} more</WordButton>, {more} to go
          </p>
        )}
      </div>
    </section>
  );
});
