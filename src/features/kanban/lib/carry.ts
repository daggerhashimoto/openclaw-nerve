/**
 * A card in the hand. It moves the card's own element and those around it directly, frame by frame,
 * so nothing is drawn again while a card travels over a board of hundreds. React hears of it only
 * when the place changes that a drop would take.
 *
 * The board marks its parts: data-lane (with data-folded while its cards are put away), data-list,
 * data-first (what stands above the cards), data-card, data-foot (what stands under them), and
 * `slot`, the hatched mark. The lanes scroll together in `scroller`. A lane that moves as a whole or
 * grows learns by how much from --lane-by and --lane-grown: its own element stays, for it can hold
 * the card in the hand.
 */
import { isStill, MOTION } from '@/lib/motion';
import type { LaneBox, LaneLayout, Spot } from './places';

/** In design pixels, as the rest of the screen is measured: see --u in parts.css. */
const SIDE_ZONE = 44;
const FOOT_ZONE = 48;
const SIDE_SPEED = 540;
const FOOT_SPEED = 480;
const FRAME = 1000 / 60;

export interface CarryHost {
  board: HTMLElement;
  scroller: HTMLElement;
  slot: HTMLElement;
}

export interface CarriedTo {
  status: string;
  /** The place among the lane's cards, without the one in the hand. */
  index: number;
  /** How many cards the lane has with it. */
  of: number;
}

const cardsIn = (root: ParentNode) => Array.from(root.querySelectorAll<HTMLElement>('[data-card]'));

function setLength(element: HTMLElement, name: string, pixels: number) {
  if (pixels) element.style.setProperty(name, `${pixels}px`);
  else element.style.removeProperty(name);
}

function measure({ board }: CarryHost): { lanes: LaneBox[]; gap: number; head: number } {
  // A card under the pointer has risen, and a card that still slides is not where it belongs
  board.dataset.measuring = '';
  const origin = board.getBoundingClientRect();
  let gap = 0;
  let head = 0;
  const lanes = Array.from(board.querySelectorAll<HTMLElement>('[data-lane]')).map((element) => {
    const list = element.querySelector<HTMLElement>('[data-list]') ?? element;
    const box = element.getBoundingClientRect();
    const inner = list.getBoundingClientRect();
    const style = getComputedStyle(list);
    const left = Number.parseFloat(style.paddingLeft) || 0;
    const right = Number.parseFloat(style.paddingRight) || 0;
    const first = list.querySelector<HTMLElement>('[data-first]')?.getBoundingClientRect();
    const foot = list.querySelector<HTMLElement>('[data-foot]')?.getBoundingClientRect();
    gap = Number.parseFloat(style.rowGap) || 0;
    head = inner.top - box.top;
    const cards = cardsIn(list).map((card) => {
      const at = card.getBoundingClientRect();
      return { id: card.dataset.card ?? '', y: at.top - origin.top, height: at.height };
    });
    return {
      status: element.dataset.lane ?? '',
      left: box.left - origin.left,
      right: box.right - origin.left,
      top: box.top - origin.top,
      bottom: box.bottom - origin.top,
      x: inner.left - origin.left + left,
      y: cards[0]?.y ?? (first ? first.bottom + gap : inner.top + (Number.parseFloat(style.paddingTop) || 0)) - origin.top,
      width: inner.width - left - right,
      cards,
      floor: inner.bottom - origin.top,
      under: foot ? foot.height + gap : 0,
      folded: element.dataset.folded !== undefined,
      before: Number(list.dataset.before) || 0,
      count: Number(list.dataset.count) || cards.length,
    };
  });
  delete board.dataset.measuring;
  return { lanes, gap, head };
}

export class Carry {
  readonly id: string;
  readonly byKey: boolean;
  private host: CarryHost;
  private layout: LaneLayout;
  private onPlace: (place: CarriedTo) => void;
  private element: HTMLElement;
  private lanes: LaneBox[];
  private gap: number;
  private head: number;
  private home: Spot;
  private spot: Spot;
  private rest: { x: number; y: number; height: number; width: number };
  private grab: { x: number; y: number };
  private place = { x: 0, y: 0 };
  private x: number;
  private y: number;
  private tilt = 0;
  private want = 0;
  private pointer: { x: number; y: number } | null = null;
  /** What was last acted on: the pointer and how far the board was scrolled. */
  private seen = '';
  /** Every card by its id, and how far each one is moved now. */
  private elements: Map<string, HTMLElement>;
  private slid = new Map<string, number>();
  private shifts: ReadonlyMap<string, number> = new Map();
  private slidAt = 0;
  private view: DOMRect;
  /** The page of an open task lies over this much of the board's right side. */
  private covered: number;
  private frame = 0;
  private last = 0;
  private tall: number;
  /** The room the board keeps under its lanes. */
  private tail: number;
  private wide: number;
  private unit: number;
  private ended = false;

  /** Picks a card up. `point` is where it was grabbed; without one it is moved by keys. */
  static lift(host: CarryHost, layout: LaneLayout, id: string, point: { x: number; y: number } | null, onPlace: (place: CarriedTo) => void): Carry | null {
    const element = cardsIn(host.board).find((card) => card.dataset.card === id);
    return element ? new Carry(host, layout, element, point, onPlace) : null;
  }

  private constructor(host: CarryHost, layout: LaneLayout, element: HTMLElement, point: { x: number; y: number } | null, onPlace: (place: CarriedTo) => void) {
    this.host = host;
    this.layout = layout;
    this.element = element;
    this.id = element.dataset.card ?? '';
    this.byKey = point === null;
    this.onPlace = onPlace;
    this.unit = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) / 15 || 1;
    const { lanes, gap, head } = measure(host);
    this.lanes = lanes;
    this.gap = gap;
    this.head = head;
    this.elements = new Map(cardsIn(host.board).map((card) => [card.dataset.card ?? '', card]));
    this.view = host.scroller.getBoundingClientRect();
    this.covered = Number.parseFloat(getComputedStyle(host.scroller).scrollPaddingRight) || 0;
    this.home = this.find();
    this.spot = this.home;
    this.rest = this.boxOf(this.home);
    this.x = this.rest.x;
    this.y = this.rest.y;
    const origin = host.board.getBoundingClientRect();
    this.grab = point
      ? { x: point.x - origin.left - this.rest.x, y: point.y - origin.top - this.rest.y }
      : { x: 0, y: 0 };
    this.tall = host.board.offsetHeight;
    this.wide = host.board.offsetWidth;
    this.tail = Number.parseFloat(getComputedStyle(host.board).paddingBottom) || 0;
    host.board.dataset.carrying = this.byKey ? 'keys' : 'hand';
    this.aim(this.home, true);
    if (point) {
      this.pointer = point;
      this.frame = requestAnimationFrame(this.tick);
    } else {
      this.float();
    }
  }

  private find(): Spot {
    const lane = this.lanes.findIndex((one) => one.cards.some((card) => card.id === this.id));
    return { lane, index: this.lanes[lane].cards.findIndex((card) => card.id === this.id) };
  }

  private boxOf({ lane, index }: Spot) {
    const { x, width, cards } = this.lanes[lane];
    return { x, width, y: cards[index].y, height: cards[index].height };
  }

  /** Where a drop would put the card. */
  get to(): CarriedTo {
    const lane = this.lanes[this.spot.lane];
    const own = lane === this.lanes[this.home.lane] ? 1 : 0;
    return { status: lane.status, index: lane.before + this.spot.index, of: lane.count - own + 1 };
  }

  get moved(): boolean {
    return this.spot.lane !== this.home.lane || this.spot.index !== this.home.index;
  }

  /** Points at a place: the other cards slide to make room and the hatched mark shows it. */
  private aim(spot: Spot, first = false, again = false) {
    if (!first && spot.lane === this.spot.lane && spot.index === this.spot.index && !again) return;
    const { board, slot } = this.host;
    const jumped = first || spot.lane !== this.spot.lane;
    this.spot = spot;
    const { x, y, shifts, feet, lanes, grown, end } = this.layout.arrange(this.lanes, { id: this.id, height: this.rest.height }, spot, this.gap);
    this.place = { x, y };
    this.shifts = shifts;
    this.slide();
    board.querySelectorAll<HTMLElement>('[data-foot]').forEach((foot) => {
      const lane = this.lanes.findIndex(({ status }) => status === foot.closest<HTMLElement>('[data-lane]')?.dataset.lane);
      foot.style.transform = feet[lane] ? `translateY(${feet[lane]}px)` : '';
    });
    board.querySelectorAll<HTMLElement>('[data-lane]').forEach((element) => {
      const lane = this.lanes.findIndex(({ status }) => status === element.dataset.lane);
      setLength(element, '--lane-by', lanes[lane]);
      setLength(element, '--lane-grown', lane === spot.lane ? grown : 0);
    });
    // To another lane the mark jumps; within one it goes along with the cards
    slot.style.transition = jumped ? 'none' : '';
    slot.style.width = `${this.lanes[spot.lane].width}px`;
    slot.style.height = `${this.rest.height}px`;
    slot.style.transform = `translate(${x}px, ${y}px)`;
    // A lane that got longer pushes the board down, so the card is never over its end
    const height = `${Math.max(this.tall, end + Math.max(2 * this.gap, this.tail))}px`;
    if (board.style.minHeight !== height) {
      board.style.minHeight = height;
      // That can bring in a scrollbar and narrow every lane, so the places are read again
      if (!again && board.offsetWidth !== this.wide) this.measureAgain(spot);
    }
    this.onPlace(this.to);
  }

  /** Moves the cards that are in sight, or about to be. The others are not worth a frame until the board is scrolled to them. */
  private slide() {
    const { scrollTop, clientHeight } = this.host.scroller;
    const near = clientHeight / 2;
    for (const lane of this.lanes) {
      for (const { id, y, height } of lane.cards) {
        if (id === this.id) continue;
        const by = this.shifts.get(id) ?? 0;
        if (by === (this.slid.get(id) ?? 0)) continue;
        if (Math.max(y, y + by) + height < scrollTop - near || Math.min(y, y + by) > scrollTop + clientHeight + near) continue;
        const card = this.elements.get(id);
        if (card) card.style.transform = by === 0 ? '' : `translateY(${by}px)`;
        this.slid.set(id, by);
      }
    }
  }

  private measureAgain(spot: Spot) {
    const { lanes, gap, head } = measure(this.host);
    this.wide = this.host.board.offsetWidth;
    this.lanes = lanes;
    this.gap = gap;
    this.head = head;
    this.rest = this.boxOf(this.home);
    this.aim(spot, false, true);
  }

  private draw() {
    this.element.style.transform = `translate3d(${this.x - this.rest.x}px, ${this.y - this.rest.y}px, 0) rotate(${this.tilt.toFixed(2)}deg)`;
  }

  /** The pointer went somewhere, in window coordinates. */
  follow(x: number, y: number) {
    if (this.ended || this.byKey) return;
    const { more, perPixel } = this.layout.lean;
    if (this.pointer) this.want = Math.max(-more, Math.min(more, this.want + ((x - this.pointer.x) / this.unit) * perPixel));
    // The next frame takes it from here, however many moves come before it
    this.pointer = { x, y };
  }

  private reach() {
    const { pointer } = this;
    if (!pointer) return;
    const { board, scroller } = this.host;
    const { view } = this;
    const at = { x: pointer.x - view.left + scroller.scrollLeft, y: pointer.y - view.top + scroller.scrollTop };
    const { layout, unit } = this;
    const side = layout.inset.side * unit;
    const above = layout.inset.above * unit;
    const below = layout.inset.below * unit;
    const byCard = layout.points === 'card';
    // The card stays whole in sight at the top, where the board ends under the strip above it. A card
    // that shows its place by itself stays in sight at the foot too, with its label
    const lowest = byCard ? scroller.scrollTop + scroller.clientHeight : board.offsetHeight;
    this.x = Math.max(side, Math.min(board.offsetWidth - this.rest.width - side, at.x - this.grab.x));
    this.y = Math.max(scroller.scrollTop + above, Math.min(lowest - this.rest.height - below, at.y - this.grab.y));
    const outX = layout.outside.x * unit;
    const outY = layout.outside.y * unit;
    if (pointer.x < view.left - outX || pointer.x > view.right + outX || pointer.y < view.top - outY || pointer.y > view.bottom + outY) {
      this.aim(this.home);
      return;
    }
    const y = byCard ? this.y + this.rest.height / 2 : at.y;
    this.aim(layout.spotAt(this.lanes, { x: at.x, y, head: scroller.scrollTop + this.head }, { id: this.id, height: this.rest.height }, this.spot, this.gap));
  }

  private tick = (now: number) => {
    if (this.ended) return;
    const passed = this.last === 0 ? FRAME : Math.min(100, now - this.last);
    this.last = now;
    const beats = passed / FRAME;
    const lean = isStill() ? 0 : this.layout.lean.least + this.want;
    this.tilt += (lean - this.tilt) * (1 - 0.8 ** beats);
    this.want *= 0.85 ** beats;
    this.scrollNearEdges(passed / 1000);
    this.draw();
    this.frame = requestAnimationFrame(this.tick);
  };

  private scrollNearEdges(seconds: number) {
    const { scroller } = this.host;
    const { pointer, view } = this;
    if (!pointer) return;
    const side = SIDE_ZONE * this.unit;
    const foot = FOOT_ZONE * this.unit;
    if (scroller.scrollWidth > scroller.clientWidth) {
      if (pointer.x > view.right - this.covered - side) scroller.scrollLeft += SIDE_SPEED * this.unit * seconds;
      else if (pointer.x < view.left + side) scroller.scrollLeft -= SIDE_SPEED * this.unit * seconds;
    }
    if (scroller.scrollHeight > scroller.clientHeight) {
      if (pointer.y > view.bottom - foot) scroller.scrollTop += FOOT_SPEED * this.unit * seconds;
      else if (pointer.y < view.top + foot) scroller.scrollTop -= FOOT_SPEED * this.unit * seconds;
    }
    const top = scroller.scrollTop;
    const seen = `${pointer.x}:${pointer.y}:${scroller.scrollLeft}:${top}`;
    if (seen === this.seen) return;
    this.seen = seen;
    this.reach();
    if (top !== this.slidAt) this.slide();
    this.slidAt = top;
  }

  /** An arrow key. Returns whether the key was one. */
  step(key: string): boolean {
    const next = this.ended ? null : this.layout.stepFrom(this.lanes, this.id, this.spot, key);
    if (!next) return false;
    this.aim(next);
    this.float();
    return true;
  }

  /** Moved by keys, the card floats just off its place, and the board follows it. */
  private float() {
    const { scroller } = this.host;
    const { floats } = this.layout;
    this.x = this.place.x + floats.x * this.unit;
    this.y = this.place.y + floats.y * this.unit;
    this.tilt = isStill() ? 0 : floats.lean;
    this.draw();
    const room = this.gap;
    const top = this.place.y - room - this.head;
    const bottom = this.place.y + this.rest.height + 5 * room - scroller.clientHeight;
    if (scroller.scrollTop > top) scroller.scrollTop = top;
    else if (scroller.scrollTop < bottom) scroller.scrollTop = Math.min(bottom, top);
    const left = this.place.x - room;
    const right = this.place.x + this.rest.width + 2 * room - scroller.clientWidth + this.covered;
    if (scroller.scrollLeft > left) scroller.scrollLeft = left;
    else if (scroller.scrollLeft < right) scroller.scrollLeft = Math.min(right, left);
    this.slide();
  }

  /**
   * Lets the card go where it is held. Resolves when it has glided into its place; then clear() has to
   * follow in the same moment as the new rows.
   */
  drop(): Promise<void> {
    // The last move of the pointer can be newer than the last frame
    if (!this.byKey) this.reach();
    return this.glide();
  }

  putBack(): Promise<void> {
    this.aim(this.home);
    return this.glide();
  }

  private glide(): Promise<void> {
    this.ended = true;
    cancelAnimationFrame(this.frame);
    if (isStill()) return Promise.resolve();
    this.element.dataset.landing = '';
    this.element.style.transform = `translate3d(${this.place.x - this.rest.x}px, ${this.place.y - this.rest.y}px, 0)`;
    return new Promise((done) => { setTimeout(done, MOTION.settle + 5); });
  }

  /** Takes every trace of the move off the board at once, without a card sliding back. */
  clear() {
    this.ended = true;
    cancelAnimationFrame(this.frame);
    const { board, slot } = this.host;
    const touched = [this.element, ...cardsIn(board), ...board.querySelectorAll<HTMLElement>('[data-foot]')];
    for (const element of touched) {
      element.style.transition = 'none';
      element.style.transform = '';
      delete element.dataset.landing;
    }
    board.querySelectorAll<HTMLElement>('[data-lane]').forEach((element) => {
      setLength(element, '--lane-by', 0);
      setLength(element, '--lane-grown', 0);
    });
    delete board.dataset.carrying;
    board.style.minHeight = '';
    slot.style.transform = '';
    void board.offsetHeight;
    for (const element of touched) element.style.transition = '';
  }
}

