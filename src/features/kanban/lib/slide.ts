/**
 * Whatever changes its place in a stack of lanes goes there: lanes as blocks, and the cards in them
 * make up the rest. The places are read before and after a change; what lies between is only drawn.
 */
import { isStill, MOTION, MOTION_EASE } from '@/lib/motion';
import { fieldInUse } from './steadyField';

/** Tops inside the board, by lane and by card. */
export type Places = ReadonlyMap<string, number>;

const running = new WeakMap<Element, Animation>();

const lanesOf = (board: HTMLElement) => Array.from(board.querySelectorAll<HTMLElement>('[data-lane]'));
const cardsOf = (lane: HTMLElement) => Array.from(lane.querySelectorAll<HTMLElement>('[data-card]'));
const laneKey = (lane: HTMLElement) => `lane ${lane.dataset.lane}`;
const cardKey = (card: HTMLElement) => `card ${card.dataset.card}`;

function placesIn(board: HTMLElement): Places {
  const origin = board.getBoundingClientRect().top;
  const places = new Map<string, number>();
  for (const lane of lanesOf(board)) {
    // While a card is carried a lane is drawn this far below its own element (see carry.ts)
    const drawn = Number.parseFloat(lane.style.getPropertyValue('--lane-by')) || 0;
    places.set(laneKey(lane), lane.getBoundingClientRect().top - origin + drawn);
    for (const card of cardsOf(lane)) places.set(cardKey(card), card.getBoundingClientRect().top - origin);
  }
  return places;
}

/** Where everything is on screen now, for slideFrom. Null when nothing may move, or somebody types there. */
export function slidingFrom(board: HTMLElement | null): Places | null {
  return board && !isStill() && !fieldInUse(board) ? placesIn(board) : null;
}

function run(element: HTMLElement, by: number) {
  if (Math.abs(by) < 0.5 || typeof element.animate !== 'function') return;
  running.set(element, element.animate(
    [{ transform: `translateY(${by}px)` }, { transform: 'none' }],
    { duration: MOTION.settle, easing: MOTION_EASE },
  ));
}

/** Draws the way from where everything was to where it is now. */
export function slideFrom(board: HTMLElement | null, before: Places | null): void {
  if (!board || !before) return;
  const lanes = lanesOf(board);
  for (const lane of lanes) for (const element of [lane, ...cardsOf(lane)]) running.get(element)?.cancel();
  const now = placesIn(board);
  const way = (key: string) => (before.get(key) ?? NaN) - (now.get(key) ?? NaN);
  for (const lane of lanes) {
    const by = way(laneKey(lane)) || 0;
    run(lane, by);
    for (const card of cardsOf(lane)) run(card, way(cardKey(card)) - by || 0);
  }
}
