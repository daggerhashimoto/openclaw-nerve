import { describe, expect, it } from 'vitest';
import type { LaneBox, Spot } from './places';
import { STACKED } from './stack';

const GAP = 8;
const HEIGHT = 50;
/** Above and below the cards of a lane, and the least room for them. */
const EDGE = 10;
const LEAST = 56;

/** Lanes on top of each other, starting at 100. A lane given as a number is folded and holds as many. */
function lanesOf(...lanes: (string[] | number)[]): LaneBox[] {
  let top = 100;
  return lanes.map((ids, i) => {
    const cards = (typeof ids === 'number' ? [] : ids).map((id, n) => ({ id, y: top + EDGE + n * (HEIGHT + GAP), height: HEIGHT }));
    const room = Math.max(LEAST, cards.length * (HEIGHT + GAP) - GAP);
    const lane: LaneBox = {
      status: `lane-${i}`, left: 0, right: 600, x: 160, y: top + EDGE, width: 420, top, bottom: top + room + 2 * EDGE, floor: top + EDGE + room, under: 0,
      cards, before: 0, folded: typeof ids === 'number', count: typeof ids === 'number' ? ids : ids.length,
    };
    top = lane.bottom;
    return lane;
  });
}
// Lane 0 at 100 to 228, lane 1 at 228 to 304, lane 2 at 304 to 432, lane 3 at 432 to 508
const lanes = lanesOf(['a', 'b'], [], ['c', 'd'], 3);
const held = { id: 'c', height: HEIGHT };
const home: Spot = { lane: 2, index: 0 };
const at = (y: number, now = home) => STACKED.spotAt(lanes, { x: 0, y, head: 0 }, held, now, GAP);
const around = (spot: Spot) => STACKED.arrange(lanes, held, spot, GAP);

describe('the lane under the middle of a card', () => {
  it('is the last one that begins above it', () => {
    expect(at(90)).toEqual({ lane: 0, index: 0 });
    expect(at(260)).toEqual({ lane: 1, index: 0 });
    expect(at(330)).toEqual({ lane: 2, index: 0 });
    expect(at(2000).lane).toBe(3);
  });

  it('gives the place by the middles of the cards in it', () => {
    expect(at(134)).toEqual({ lane: 0, index: 0 });
    expect(at(136)).toEqual({ lane: 0, index: 1 });
    expect(at(200)).toEqual({ lane: 0, index: 2 });
  });

  it('counts with the room that is held free now, there and below', () => {
    // The mark lies between a and b, so the middle of b is 58 lower
    expect(at(220, { lane: 0, index: 1 })).toEqual({ lane: 0, index: 1 });
    // Lane 1 begins 58 lower as long as lane 0 is that much taller
    expect(at(260, { lane: 0, index: 2 })).toEqual({ lane: 0, index: 2 });
    expect(at(290, { lane: 0, index: 2 })).toEqual({ lane: 1, index: 0 });
  });

  it('takes a card on top of a folded lane, wherever it is over it', () => {
    expect(at(440)).toEqual({ lane: 3, index: 0 });
    expect(at(500)).toEqual({ lane: 3, index: 0 });
  });
});

describe('what goes aside', () => {
  it('lets the lane grow by what the card needs, and the ones below move as blocks', () => {
    const { x, y, shifts, lanes: down, grown, end } = around({ lane: 0, index: 1 });
    expect([x, y]).toEqual([160, 168]);
    expect(grown).toBe(58);
    expect(down).toEqual([0, 58, 58, 58]);
    // b makes room. d closes up to where c was, and goes down with its lane
    expect(shifts).toEqual(new Map([['b', 58]]));
    expect(end).toBe(508 + 58);
  });

  it('uses the room of an empty and of a folded lane before it grows', () => {
    expect(around({ lane: 1, index: 0 }).grown).toBe(0);
    expect(around({ lane: 3, index: 0 }).grown).toBe(0);
    const tall = STACKED.arrange(lanes, { ...held, height: 90 }, { lane: 1, index: 0 }, GAP);
    expect(tall.grown).toBe(90 - LEAST);
  });

  it('keeps the height of the lane the card came from, so nothing below it moves', () => {
    const { lanes: down, shifts, grown } = around({ lane: 3, index: 0 });
    expect(grown).toBe(0);
    expect(down).toEqual([0, 0, 0, 0]);
    expect(shifts).toEqual(new Map([['d', -58]]));
    expect(around(home).shifts.size).toBe(0);
  });

  it('counts what stands under the cards into the room', () => {
    const long = lanesOf(['a'], ['c']);
    long[0].under = 30;
    long[0].floor = 160 + 30;
    expect(STACKED.arrange(long, held, { lane: 0, index: 1 }, GAP)).toMatchObject({ y: 168, grown: 58, feet: [58, 0] });
  });
});

describe('the arrow keys', () => {
  const step = (now: Spot, key: string) => STACKED.stepFrom(lanes, 'c', now, key);

  it('walk through every lane, from its last place to the first of the next', () => {
    const way: Spot[] = [{ lane: 0, index: 0 }];
    for (let i = 0; i < 7; i += 1) way.push(step(way[i], 'ArrowDown') ?? way[i]);
    expect(way.map(({ lane, index }) => `${lane}.${index}`)).toEqual(['0.0', '0.1', '0.2', '1.0', '2.0', '2.1', '3.0', '3.0']);
    const back: Spot[] = [{ lane: 3, index: 0 }];
    for (let i = 0; i < 6; i += 1) back.push(step(back[i], 'ArrowUp') ?? back[i]);
    expect(back.map(({ lane, index }) => `${lane}.${index}`)).toEqual(['3.0', '2.1', '2.0', '1.0', '0.2', '0.1', '0.0']);
    expect(step({ lane: 0, index: 0 }, 'ArrowUp')).toEqual({ lane: 0, index: 0 });
  });

  it('go up and down only', () => {
    expect(step(home, 'ArrowLeft')).toBeNull();
    expect(step(home, 'ArrowRight')).toBeNull();
    expect(step(home, 'KeyA')).toBeNull();
  });
});
