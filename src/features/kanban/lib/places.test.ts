import { describe, expect, it } from 'vitest';
import { arrange, spotAt, stepFrom, type LaneBox } from './places';

const GAP = 10;
const HEAD = 48;
const HEIGHT = 100;

/** Lanes of 200 side by side, each with cards of 100. */
function lanesOf(...ids: string[][]): LaneBox[] {
  return ids.map((cards, i) => ({
    status: `lane-${i}`, left: i * 200, right: (i + 1) * 200, x: i * 200 + 10, y: HEAD + 10, width: 180, before: 0, count: cards.length,
    top: 0, bottom: 600, floor: 600, under: 0, folded: false,
    cards: cards.map((id, n) => ({ id, y: HEAD + 10 + n * (HEIGHT + GAP), height: HEIGHT })),
  }));
}
const lanes = lanesOf(['a', 'b', 'c'], ['d', 'e'], []);
const held = { id: 'a', height: HEIGHT };
const home = { lane: 0, index: 0 };
const at = (x: number, y: number, now = home, head = HEAD) => spotAt(lanes, { x, y, head }, held, now, GAP);

describe('the place under a pointer', () => {
  it('belongs to the lane under it, also when that lane is empty', () => {
    expect(at(250, 700)).toEqual({ lane: 1, index: 2 });
    expect(at(450, 300)).toEqual({ lane: 2, index: 0 });
  });

  it('is the last lane for a pointer beside the board', () => {
    expect(at(900, 60).lane).toBe(2);
  });

  it('is above a card while the pointer is over its upper half, and in a gap between the two around it', () => {
    expect(at(250, HEAD + 10 + 49)).toEqual({ lane: 1, index: 0 });
    expect(at(250, HEAD + 10 + 51)).toEqual({ lane: 1, index: 1 });
    expect(at(250, HEAD + 10 + HEIGHT + 5)).toEqual({ lane: 1, index: 1 });
  });

  it('counts without the card in the hand', () => {
    expect(at(50, HEAD + 10 + 320)).toEqual({ lane: 0, index: 2 });
  });

  it('allows for the room that the place takes now, so a card does not flicker around the pointer', () => {
    // Between d and e there is a free place of 100: e has moved down by it
    const now = { lane: 1, index: 1 };
    expect(at(250, HEAD + 10 + 2 * (HEIGHT + GAP) + 40, now)).toEqual(now);
    expect(at(250, HEAD + 10 + 2 * (HEIGHT + GAP) + 60, now)).toEqual({ lane: 1, index: 2 });
  });

  it('is the top of the lane on its head, even with cards scrolled away under it', () => {
    expect(at(250, 330, home, 340)).toEqual({ lane: 1, index: 0 });
  });
});

describe('making room', () => {
  it('moves the cards below the place down, and closes the place that was left', () => {
    const { x, y, shifts } = arrange(lanes, held, { lane: 1, index: 1 }, GAP);
    expect({ x, y }).toEqual({ x: 210, y: HEAD + 10 + HEIGHT + GAP });
    expect(Object.fromEntries(shifts)).toEqual({ b: -110, c: -110, e: 110 });
  });

  it('moves nothing while the card is over its own place', () => {
    const { shifts, feet, y } = arrange(lanes, held, home, GAP);
    expect(shifts.size).toBe(0);
    expect(feet).toEqual([0, 0, 0]);
    expect(y).toBe(HEAD + 10);
  });

  it('takes the words under the cards along, and says how long the longest lane gets', () => {
    const { feet, end } = arrange(lanes, held, { lane: 1, index: 2 }, GAP);
    expect(feet).toEqual([-110, 110, 0]);
    expect(end).toBe(HEAD + 10 + 3 * (HEIGHT + GAP));
  });
});

describe('the arrow keys', () => {
  it('move within a lane and stop at its ends', () => {
    expect(stepFrom(lanes, 'a', home, 'ArrowDown')).toEqual({ lane: 0, index: 1 });
    expect(stepFrom(lanes, 'a', { lane: 0, index: 2 }, 'ArrowDown')).toEqual({ lane: 0, index: 2 });
    expect(stepFrom(lanes, 'a', home, 'ArrowUp')).toEqual(home);
  });

  it('move to the next lane at the same height, or at its end when it is shorter', () => {
    expect(stepFrom(lanes, 'a', { lane: 0, index: 1 }, 'ArrowRight')).toEqual({ lane: 1, index: 1 });
    expect(stepFrom(lanes, 'a', { lane: 1, index: 2 }, 'ArrowRight')).toEqual({ lane: 2, index: 0 });
    expect(stepFrom(lanes, 'a', home, 'ArrowLeft')).toEqual(home);
  });

  it('leave every other key alone', () => {
    expect(stepFrom(lanes, 'a', home, 'KeyA')).toBeNull();
  });
});
