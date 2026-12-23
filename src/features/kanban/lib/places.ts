/**
 * Where a card in the hand would land, and where every other card goes to make room. Only numbers:
 * the lanes are measured once at rest, so cards that still slide never change the answer.
 */
export interface CardBox {
  id: string;
  /** Its top at rest, in the board. */
  y: number;
  height: number;
}

export interface LaneBox {
  status: string;
  left: number;
  right: number;
  /** Where its cards start, and how wide they are. */
  x: number;
  y: number;
  width: number;
  cards: CardBox[];
  /** Cards above the first one that is drawn, when the lane shows a later page of them. */
  before: number;
  /** All of its cards, the hidden ones too. */
  count: number;
}

/** A lane and the place in it, counted among the cards that are drawn, without the one in the hand. */
export interface Spot {
  lane: number;
  index: number;
}

export interface Arrangement {
  /** The corner of the place the card will take. */
  x: number;
  y: number;
  /** How far each other card moves down from its place at rest. Cards that stay are left out. */
  shifts: Map<string, number>;
  /** How far what stands under the cards of a lane moves, by lane. */
  feet: number[];
  /** The lowest edge of all lanes, for a board that has to grow. */
  end: number;
}

function others(lane: LaneBox, id: string): CardBox[] {
  return lane.cards.filter((card) => card.id !== id);
}

export function lastIndex(lane: LaneBox, id: string): number {
  return others(lane, id).length;
}

/**
 * The place under a point, given the place the card holds now: that one is as high as the card.
 * `head` is the lower edge of the lane heads. They stay in view while cards scroll away under them,
 * so a point on a head means the top of the lane and never a card hidden behind it.
 */
export function spotAt(lanes: readonly LaneBox[], point: { x: number; y: number; head: number }, held: { id: string; height: number }, now: Spot, gap: number): Spot {
  const found = lanes.findIndex((lane) => point.x < lane.right);
  const at = found === -1 ? lanes.length - 1 : found;
  const lane = lanes[at];
  const rest = others(lane, held.id);
  if (point.y < point.head) return { lane: at, index: 0 };
  let y = lane.y;
  for (let index = 0; index < rest.length; index += 1) {
    const top = at === now.lane && index >= now.index ? y + held.height + gap : y;
    if (point.y < top + rest[index].height / 2) return { lane: at, index };
    y += rest[index].height + gap;
  }
  return { lane: at, index: rest.length };
}

/** All cards around a place held free for the one in the hand. */
export function arrange(lanes: readonly LaneBox[], held: { id: string; height: number }, spot: Spot, gap: number): Arrangement {
  const shifts = new Map<string, number>();
  const feet: number[] = [];
  let place = { x: lanes[spot.lane].x, y: lanes[spot.lane].y };
  let end = 0;
  lanes.forEach((lane, at) => {
    const rest = others(lane, held.id);
    const free = at === spot.lane;
    let y = lane.y;
    rest.forEach((card, index) => {
      if (free && index === spot.index) {
        place = { x: lane.x, y };
        y += held.height + gap;
      }
      if (y !== card.y) shifts.set(card.id, y - card.y);
      y += card.height + gap;
    });
    if (free && spot.index >= rest.length) {
      place = { x: lane.x, y };
      y += held.height + gap;
    }
    const last = lane.cards.at(-1);
    feet.push(y - (last ? last.y + last.height + gap : lane.y));
    end = Math.max(end, y);
  });
  return { ...place, shifts, feet, end };
}

const STEPS: Record<string, readonly [lane: number, index: number]> = {
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
};

/** The next place for an arrow key: up and down in a lane, left and right to the next one at the same height. */
export function stepFrom(lanes: readonly LaneBox[], id: string, now: Spot, key: string): Spot | null {
  const step = STEPS[key];
  if (!step) return null;
  const lane = Math.max(0, Math.min(lanes.length - 1, now.lane + step[0]));
  const index = Math.max(0, Math.min(lastIndex(lanes[lane], id), now.index + step[1]));
  return { lane, index };
}
