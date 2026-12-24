/**
 * Lanes on top of each other, as in the side panel: where a card in the hand would land there. The
 * middle of the card shows at a lane. That lane grows with it and the ones below move down as blocks,
 * while the lane the card came from keeps its height, so nothing below it moves under the pointer.
 */
import { lastIndex, others, type Arrangement, type LaneBox, type LaneLayout, type Spot } from './places';

interface Held { id: string; height: number }

const isHome = (lane: LaneBox, { id }: Held) => lane.cards.some((card) => card.id === id);

/** What the cards of a lane take up with the held one among them, beyond the room it has at rest. */
function growthOf(lane: LaneBox, held: Held, gap: number): number {
  if (isHome(lane, held)) return 0;
  const rest = lane.cards.reduce((sum, card) => sum + card.height + gap, 0);
  return Math.max(0, lane.y + rest + held.height + lane.under - lane.floor);
}

function spotAt(lanes: readonly LaneBox[], { y }: { y: number }, held: Held, now: Spot, gap: number): Spot {
  const grown = growthOf(lanes[now.lane], held, gap);
  const downBy = (at: number) => (at > now.lane ? grown : 0);
  let at = 0;
  while (at < lanes.length - 1 && lanes[at + 1].top + downBy(at + 1) <= y) at += 1;
  const lane = lanes[at];
  if (lane.folded) return { lane: at, index: 0 };
  const rest = others(lane, held.id);
  let top = lane.y + downBy(at);
  for (let index = 0; index < rest.length; index += 1) {
    const shown = at === now.lane && index >= now.index ? top + held.height + gap : top;
    if (y < shown + rest[index].height / 2) return { lane: at, index };
    top += rest[index].height + gap;
  }
  return { lane: at, index: rest.length };
}

function arrange(lanes: readonly LaneBox[], held: Held, spot: Spot, gap: number): Arrangement {
  const shifts = new Map<string, number>();
  const target = lanes[spot.lane];
  const grown = growthOf(target, held, gap);
  let place = target.y;
  const feet: number[] = [];
  const downs = lanes.map((_, at) => (at > spot.lane ? grown : 0));
  lanes.forEach((lane, at) => {
    const rest = others(lane, held.id);
    let y = lane.y;
    rest.forEach((card, index) => {
      if (at === spot.lane && index === spot.index) {
        place = y;
        y += held.height + gap;
      }
      const by = y - card.y + downs[at];
      if (by !== 0) shifts.set(card.id, by);
      y += card.height + gap;
    });
    if (at === spot.lane && spot.index >= rest.length) {
      place = y;
      y += held.height + gap;
    }
    const last = lane.cards.at(-1);
    feet.push(y - (last ? last.y + last.height + gap : lane.y) + downs[at]);
  });
  return { x: target.x, y: place, shifts, feet, lanes: downs, grown, end: lanes[lanes.length - 1].bottom + grown };
}

/** Up and Down walk through every lane, from its last place to the first one of the next. */
function stepFrom(lanes: readonly LaneBox[], id: string, now: Spot, key: string): Spot | null {
  if (key !== 'ArrowUp' && key !== 'ArrowDown') return null;
  const lastOf = (at: number) => (lanes[at].folded ? 0 : lastIndex(lanes[at], id));
  if (key === 'ArrowUp') {
    if (now.index > 0) return { lane: now.lane, index: now.index - 1 };
    return now.lane > 0 ? { lane: now.lane - 1, index: lastOf(now.lane - 1) } : now;
  }
  if (now.index < lastOf(now.lane)) return { lane: now.lane, index: now.index + 1 };
  return now.lane < lanes.length - 1 ? { lane: now.lane + 1, index: 0 } : now;
}

export const STACKED: LaneLayout = {
  spotAt,
  arrange,
  stepFrom,
  points: 'card',
  lean: { least: 0.9, more: 4, perPixel: 0.1 },
  outside: { x: 30, y: 60 },
  inset: { side: 4, above: 6, below: 44 },
  floats: { x: 6, y: -4, lean: 0 },
};
