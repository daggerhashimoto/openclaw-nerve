/**
 * A press belongs to what stood there when somebody decided to press.
 *
 * What waits for an answer comes and goes by itself: the next command slides under the pointer, a row
 * opens and its Open turns into Allow once, a run ends and Stop turns into Send. A second press, a held
 * key or a hand that was already on its way would then answer something nobody has read. So whatever can
 * be answered names itself with `data-stands`, and a press counts only once the same name has stood under
 * it for a moment.
 */

/**
 * For how long something is new: longer than a hand needs for a second press, and no longer than one needs to
 * read the shortest command. The tests that are not about it set it to 0.
 */
export const FRESH = { ms: 800 };

/**
 * The attribute with the name: what a press in here answers, and in which state it stands. Empty on a button
 * that only shows something: it answers nothing, so it takes every press, also inside of what is new.
 */
export const STANDS = 'data-stands';

/** Shifts below this are no other place. */
const SLACK = 4;
/** How long earlier places are remembered, for a hold or a series of presses that began before a change. */
const MEMORY_MS = 5000;

interface Place { left: number; top: number; right: number; bottom: number }

interface Standing {
  name: string;
  since: number;
  /** When the page itself put the keys here, which says nothing about the pointer. */
  keysSince: number;
  place: Place;
  /** Where it stood before, and until when. */
  before: { place: Place; until: number }[];
}

const standings = new WeakMap<Element, Standing>();

const now = () => performance.now();

function placeOf(element: Element): Place {
  const { left, top, right, bottom } = element.getBoundingClientRect();
  return { left, top, right, bottom };
}

const near = (a: number, b: number) => Math.abs(a - b) <= SLACK;
/** It moved when neither edge stayed. A part that only grows or shrinks stays where it is. */
const moved = (a: Place, b: Place) => (!near(a.top, b.top) && !near(a.bottom, b.bottom)) || (!near(a.left, b.left) && !near(a.right, b.right));
const holds = ({ left, top, right, bottom }: Place, x: number, y: number) => x >= left && x <= right && y >= top && y <= bottom;

/**
 * Notes what stands where. `quietly` when it was the reader who moved the page, or when nobody can say
 * when it moved: then only what is new counts.
 */
function look(root: HTMLElement, quietly = false): void {
  const at = now();
  const all = root.querySelectorAll(`[${STANDS}]`);
  for (const element of root.hasAttribute(STANDS) ? [root, ...all] : all) {
    const name = element.getAttribute(STANDS) ?? '';
    const place = placeOf(element);
    const known = standings.get(element);
    if (!known || known.name !== name) {
      standings.set(element, { name, since: at, keysSince: 0, place, before: [] });
      continue;
    }
    if (!quietly && moved(known.place, place)) {
      known.before = [...known.before.filter(({ until }) => at - until < MEMORY_MS), { place: known.place, until: at }];
    }
    known.place = place;
  }
}

/**
 * Whether the same thing has not stood here long enough for a press that `began` then. Without a point it
 * is about the keys.
 */
function isNew(element: Element, began: number, point?: { x: number; y: number }): boolean {
  const standing = standings.get(element);
  if (!standing) return false;
  const at = now();
  const isLate = (when: number) => when > at - FRESH.ms || (began < at && when >= began);
  if (isLate(standing.since)) return true;
  if (!point) return isLate(standing.keysSince);
  return standing.before.some(({ place, until }) => isLate(until) && !holds(place, point.x, point.y));
}

/** For keys that are heard elsewhere: whether what they would answer has only just come up. */
export function isFresh(element: Element | null | undefined): boolean {
  const region = element?.closest(`[${STANDS}]`);
  if (!region || FRESH.ms === 0) return false;
  const standing = standings.get(region);
  // Changed in this very moment, before the page could be looked at again
  return standing !== undefined && standing.name !== region.getAttribute(STANDS) ? true : isNew(region, now());
}

/** The page moved the focus here by itself, so for the keys this is as good as new. The pointer is where it was. */
export function giveKeys(element: Element | null | undefined): void {
  const region = element?.closest(`[${STANDS}]`);
  const standing = region && standings.get(region);
  if (standing) standing.keysSince = now();
}

/** A held key is one press, however often it repeats. In a text it writes. */
function isHeldPress(event: KeyboardEvent): boolean {
  if (!event.repeat || (event.key !== 'Enter' && event.key !== ' ')) return false;
  const target = event.target instanceof Element ? event.target : null;
  return Boolean(target?.closest('button, a, summary, [role="button"], [role="radio"], [role="checkbox"]'));
}

/** Watches one part of the page and lets no press through that was meant for what stood there before. It can be a `ref`. */
export function watchPresses(root: HTMLElement | null): (() => void) | undefined {
  if (!root) return;
  let pressedAt = 0;
  let seriesAt = 0;
  const change = () => look(root);
  const move = () => look(root, true);

  const scroll = ({ target }: Event) => {
    if (target instanceof Node && (target.contains(root) || root.contains(target))) move();
  };
  function press() {
    pressedAt = now();
  }
  function click(event: MouseEvent) {
    // What came up since the last look is new now; what moved since then moved at an unknown time
    move();
    const at = now();
    const byPointer = event.detail > 0;
    const began = byPointer && pressedAt ? pressedAt : at;
    pressedAt = 0;
    if (event.detail < 2) seriesAt = began;
    const region = event.target instanceof Element ? event.target.closest(`[${STANDS}]`) : null;
    if (!region?.getAttribute(STANDS)) return;
    // A press counts from when it began, and in a double press that is the first one
    if (!isNew(region, event.detail > 1 ? seriesAt : began, byPointer ? { x: event.clientX, y: event.clientY } : undefined)) return;
    event.preventDefault();
    event.stopPropagation();
  }
  function key(event: KeyboardEvent) {
    if (!isHeldPress(event)) return;
    event.preventDefault();
    event.stopPropagation();
  }

  look(root);
  const mutations = new MutationObserver(change);
  // The height that a part keeps or gives up is written on it as a style
  mutations.observe(root, { subtree: true, childList: true, characterData: true, attributeFilter: [STANDS, 'style'] });
  const sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(change);
  sizes?.observe(root);
  root.addEventListener('pointerdown', press, true);
  root.addEventListener('click', click, true);
  root.addEventListener('keydown', key, true);
  // Folding and sliding end after the change that started them
  root.addEventListener('transitionend', change);
  root.addEventListener('animationend', change);
  window.addEventListener('scroll', scroll, { capture: true, passive: true });
  window.addEventListener('resize', move);
  return () => {
    mutations.disconnect();
    sizes?.disconnect();
    root.removeEventListener('pointerdown', press, true);
    root.removeEventListener('click', click, true);
    root.removeEventListener('keydown', key, true);
    root.removeEventListener('transitionend', change);
    root.removeEventListener('animationend', change);
    window.removeEventListener('scroll', scroll, { capture: true });
    window.removeEventListener('resize', move);
  };
}
