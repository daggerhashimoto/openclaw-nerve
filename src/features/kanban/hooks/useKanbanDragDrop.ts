import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { KeyboardSensor, PointerSensor, useSensor, useSensors, type DragStartEvent, type KeyboardCoordinateGetter, type PointerSensorOptions, type PointerSensorProps } from '@dnd-kit/core';
import type { CardInHand } from '../KanbanCard';
import type { TaskStatus } from '../types';
import { Carry, type CarriedTo } from '../lib/carry';
import { EarlyKeys } from '../lib/earlyKeys';
import { SIDE_BY_SIDE, type LaneLayout } from '../lib/places';
import { slideFrom, slidingFrom } from '../lib/slide';
import type { ShownTask } from '../lib/taskState';
import type { TaskMoves } from './useTaskMoves';

/** A press that moves this far picks a card up; a shorter one opens it. */
const PICK_UP_AT = 5;

const CONTROLS = 'button, a, input, select, textarea';

/**
 * Where a press may pick a card up: with a mouse anywhere but on a button, with a finger only at the
 * grip, so that the lane still scrolls. The title is a button too, and covers the card.
 */
function mayPickUp(event: PointerEvent): boolean {
  if (!event.isPrimary || event.button !== 0 || !(event.target instanceof Element)) return false;
  if (event.target.closest('[data-grip]')) return true;
  if (event.pointerType === 'touch') return false;
  const control = event.target.closest(CONTROLS);
  return control === null || control.hasAttribute('data-card-open');
}

class CardPointerSensor extends PointerSensor {
  // Carry follows the pointer by itself. Told of every move, dnd-kit would draw its context each time.
  constructor(props: PointerSensorProps) {
    super({ ...props, onMove: () => undefined });
  }

  static activators = [{
    eventName: 'onPointerDown' as const,
    handler: ({ nativeEvent: event }: React.PointerEvent, { onActivation }: PointerSensorOptions) => {
      if (!mayPickUp(event)) return false;
      onActivation?.({ event });
      return true;
    },
  }];
}

/** Space or Enter drops the card. Escape puts it back, and so does Tab, which never means "drop". */
const KEYS = { start: ['Space', 'Enter'], cancel: ['Escape', 'Tab'], end: ['Space', 'Enter'] };

/** For DndContext: its own announcements name ids. The lists say every step in words. */
export const SILENT = {
  announcements: { onDragStart: () => undefined, onDragOver: () => undefined, onDragEnd: () => undefined, onDragCancel: () => undefined },
  screenReaderInstructions: { draggable: '' },
};

export interface CarriedCard extends CarriedTo {
  id: string;
  /** Moved by keys: the card floats beside its place instead of under a pointer. */
  byKey: boolean;
}

interface Options {
  board: RefObject<HTMLElement | null>;
  scroller: RefObject<HTMLElement | null>;
  slot: RefObject<HTMLElement | null>;
  rows: readonly ShownTask[];
  moves: Pick<TaskMoves, 'move' | 'effectOf' | 'dropWords'>;
  laneTitle: (status: TaskStatus) => string;
  /** How the lanes lie. Side by side when nothing is said. */
  layout?: LaneLayout;
}

/**
 * Picking cards up and putting them down, by mouse, touch and keyboard. dnd-kit knows when a drag
 * starts and ends and with what; Carry moves the card; a drop is a move of useTaskMoves.
 */
export function useKanbanDragDrop({ board, scroller, slot, rows, moves, laneTitle, layout = SIDE_BY_SIDE }: Options) {
  const [carried, setCarried] = useState<CarriedCard | null>(null);
  const [said, setSaid] = useState('');
  const carry = useRef<Carry | null>(null);
  const task = useRef<ShownTask | null>(null);
  /** The pointer that carries the card, and where any pointer was last. */
  const carrier = useRef<number | null>(null);
  const pointer = useRef<PointerEvent | null>(null);
  const early = useRef<EarlyKeys | null>(null);

  const placeWords = useCallback((to: CarriedTo) => {
    const effect = task.current && moves.dropWords(task.current, to.status);
    return `${laneTitle(to.status)}, ${to.index + 1} of ${to.of}${effect ? `. ${effect}` : ''}`;
  }, [laneTitle, moves]);

  const coordinateGetter = useCallback<KeyboardCoordinateGetter>((event) => {
    const held = carry.current;
    if (!held?.step(event.code)) return undefined;
    // The page must not scroll along. The card has moved already, so dnd-kit has nothing to do.
    event.preventDefault();
    setSaid(placeWords(held.to));
    return undefined;
  }, [placeWords]);

  const sensors = useSensors(
    useSensor(CardPointerSensor, { activationConstraint: { distance: PICK_UP_AT } }),
    useSensor(KeyboardSensor, { keyboardCodes: KEYS, coordinateGetter }),
  );

  /** Ends the move on screen. `then` changes the rows, in the same moment as the card is let go. */
  const finish = useCallback((held: Carry, words: string, then?: () => void) => {
    // Lanes on top of each other move when one of them gets shorter, and go there instead of jumping
    const before = layout === SIDE_BY_SIDE ? null : slidingFrom(board.current);
    flushSync(() => {
      then?.();
      setCarried(null);
      setSaid(words);
    });
    held.clear();
    carry.current = null;
    if (before) slideFrom(board.current, before);
    if (!held.byKey) return;
    // In another lane the card is a new element, and the focus stays with its grip. In a folded lane
    // it is out of sight, and the way to it takes the focus
    const card = Array.from(board.current?.querySelectorAll<HTMLElement>('[data-card]') ?? []).find((element) => element.dataset.card === held.id);
    const lane = Array.from(board.current?.querySelectorAll<HTMLElement>('[data-lane]') ?? []).find((element) => element.dataset.lane === held.to.status);
    (card?.querySelector<HTMLElement>('[data-grip]') ?? lane?.querySelector<HTMLElement>('[data-fold]'))?.focus({ preventScroll: true });
  }, [board, layout]);

  const onDragStart = useCallback(({ active, activatorEvent }: DragStartEvent) => {
    const held = rows.find((row) => row.id === active.id);
    if (!held || carry.current || !board.current || !scroller.current || !slot.current) return;
    const byPointer = activatorEvent instanceof PointerEvent ? activatorEvent : null;
    task.current = held;
    const lifted = Carry.lift(
      { board: board.current, scroller: scroller.current, slot: slot.current },
      layout,
      held.id,
      byPointer && { x: byPointer.clientX, y: byPointer.clientY },
      (to) => setCarried({ ...to, id: held.id, byKey: byPointer === null }),
    );
    if (!lifted) return;
    carry.current = lifted;
    if (!byPointer) {
      early.current = new EarlyKeys();
      setSaid(`Picked up. ${placeWords(lifted.to)}`);
      return;
    }
    carrier.current = byPointer.pointerId;
    // It has moved already, or this would not be a drag. After a quick flick no other move may follow.
    if (pointer.current?.pointerId === byPointer.pointerId) lifted.follow(pointer.current.clientX, pointer.current.clientY);
    // Focus on the grip keeps Escape with the card. A finger has no Escape.
    if (byPointer.pointerType !== 'touch' && byPointer.target instanceof Element) {
      byPointer.target.closest('[data-card]')?.querySelector<HTMLElement>('[data-grip]')?.focus({ preventScroll: true });
    }
  }, [board, layout, placeWords, rows, scroller, slot]);

  const onDragEnd = useCallback(() => {
    const held = carry.current;
    const moved = task.current;
    carrier.current = null;
    if (!held || !moved) return;
    void held.drop().then(() => {
      if (carry.current !== held) return;
      const { to } = held;
      finish(
        held,
        held.moved ? `Dropped in ${laneTitle(to.status)}, ${to.index + 1} of ${to.of}.` : 'Put back.',
        held.moved ? () => moves.move(moved, to.status, to.index) : undefined,
      );
    });
  }, [finish, laneTitle, moves]);

  const onDragCancel = useCallback(() => {
    const held = carry.current;
    carrier.current = null;
    if (!held) return;
    void held.putBack().then(() => {
      if (carry.current === held) finish(held, 'Put back.');
    });
  }, [finish]);

  // The drag is drawn now, and dnd-kit listens from the next turn on
  const byKey = carried?.byKey ?? false;
  useEffect(() => {
    if (!byKey) return;
    const release = () => {
      early.current?.release();
      early.current = null;
    };
    const timer = setTimeout(release);
    return () => {
      clearTimeout(timer);
      release();
    };
  }, [byKey]);

  useEffect(() => {
    const follow = (event: PointerEvent) => {
      pointer.current = event;
      if (event.pointerId === carrier.current) carry.current?.follow(event.clientX, event.clientY);
    };
    // Heard before dnd-kit hears of it, so a card that is picked up by this very move goes along
    document.addEventListener('pointermove', follow, { capture: true, passive: true });
    return () => {
      document.removeEventListener('pointermove', follow, { capture: true });
      carry.current?.clear();
      carry.current = null;
    };
  }, []);

  /* What the drop would do, for the card in the hand */
  const inHand = carried && rows.find((row) => row.id === carried.id);
  const effect = inHand ? moves.effectOf(inHand, carried.status) : null;
  const words = inHand ? moves.dropWords(inHand, carried.status) : null;
  const lights = effect === 'starts' || effect === 'stops' ? effect : null;
  const hand = useMemo<CardInHand>(() => ({ words, effect: lights }), [words, lights]);

  return { sensors, carried, hand, said, onDragStart, onDragEnd, onDragCancel };
}
