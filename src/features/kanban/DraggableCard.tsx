import { memo, useMemo } from 'react';
import { useDraggable } from '@dnd-kit/core';
import { usePanel } from '@/features/workspace/panel';
import { KanbanCard, type CardGrip, type KanbanCardProps } from './KanbanCard';

interface DraggableCardProps extends Omit<KanbanCardProps, 'grip'> {
  /** The id of the words that say how a card is moved by keys. */
  helpId?: string;
}

/** A card that can be picked up, inside the DndContext of a list that uses useKanbanDragDrop. */
export const DraggableCard = memo(function DraggableCard({ helpId, ...card }: DraggableCardProps) {
  // Without a connection nothing is carried. The grip says why when it is pressed (useChanges)
  const disabled = usePanel().lost.since !== null;
  const { setNodeRef, setActivatorNodeRef, listeners } = useDraggable({ id: card.task.id, disabled });
  const grip = useMemo<CardGrip>(() => ({ holdCard: setNodeRef, holdGrip: setActivatorNodeRef, listeners: listeners as CardGrip['listeners'], helpId }), [setNodeRef, setActivatorNodeRef, listeners, helpId]);
  return <KanbanCard {...card} grip={grip} />;
});
