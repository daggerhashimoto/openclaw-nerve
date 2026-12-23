import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { isOnScreen, onceOnScreen, showsWholeLine } = await vi.importActual<typeof import('./onScreen')>('./onScreen');

let page: 'visible' | 'hidden';
/** What lies on top at a height of the page. */
let top: (y: number) => Element | null;
let enter: (isIntersecting: boolean) => void;
let line: HTMLElement;

function lay(element: Element, at: number, height: number) {
  element.getBoundingClientRect = () => ({ left: 10, right: 10, top: at, bottom: at + height, width: 0, height, x: 10, y: at, toJSON: () => ({}) });
}

beforeEach(() => {
  vi.useFakeTimers();
  page = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => page);
  line = document.createElement('p');
  document.body.append(line);
  lay(line, 100, 20);
  top = () => line;
  document.elementFromPoint = (_x, y) => top(y);
  vi.stubGlobal('IntersectionObserver', class {
    constructor(tell: (entries: { isIntersecting: boolean }[]) => void) { enter = (isIntersecting) => tell([{ isIntersecting }]); }
    observe() {}
    disconnect() {}
  });
});
afterEach(() => {
  line.remove();
  Reflect.deleteProperty(document, 'elementFromPoint');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('isOnScreen', () => {
  it('needs a height, a page that is shown, and nothing over it', () => {
    expect(isOnScreen(line)).toBe(true);
    page = 'hidden';
    expect(isOnScreen(line)).toBe(false);
    page = 'visible';
    top = () => document.body;
    expect(isOnScreen(line)).toBe(false);
    top = () => null;
    expect(isOnScreen(line)).toBe(false);
    top = () => line;
    lay(line, 0, 0);
    expect(isOnScreen(line)).toBe(false);
  });

  it('does not count a line that is cut through its letters', () => {
    top = (y) => (y < 112 ? line : document.body);
    expect(isOnScreen(line)).toBe(false);
  });

  it('takes a thin mark by what it stands in', () => {
    const mark = document.createElement('span');
    line.append(mark);
    lay(mark, 100, 20);
    expect(isOnScreen(mark)).toBe(false);
    expect(isOnScreen(mark, line)).toBe(true);
  });
});

describe('onceOnScreen', () => {
  it('waits for as long as it is hidden or scrolled away, and tells once', () => {
    const seen = vi.fn();
    onceOnScreen(line, seen);
    enter(false);
    vi.advanceTimersByTime(60_000);
    expect(seen).not.toHaveBeenCalled();
    enter(true);
    expect(seen).toHaveBeenCalledOnce();
    enter(true);
    vi.advanceTimersByTime(1000);
    expect(seen).toHaveBeenCalledOnce();
  });

  it('looks again while something lies over it', () => {
    const seen = vi.fn();
    top = () => document.body;
    onceOnScreen(line, seen);
    enter(true);
    vi.advanceTimersByTime(5000);
    expect(seen).not.toHaveBeenCalled();
    top = () => line;
    vi.advanceTimersByTime(300);
    expect(seen).toHaveBeenCalledOnce();
  });

  it('stops looking when nobody waits for it any more', () => {
    const seen = vi.fn();
    top = () => document.body;
    const stop = onceOnScreen(line, seen);
    enter(true);
    stop();
    top = () => line;
    vi.advanceTimersByTime(5000);
    expect(seen).not.toHaveBeenCalled();
  });
});

it('showsWholeLine needs a width, and room for every word', () => {
  const sized = (clientWidth: number, scrollWidth: number) => ({ clientWidth, scrollWidth }) as HTMLElement;
  expect(showsWholeLine(sized(200, 200))).toBe(true);
  expect(showsWholeLine(sized(200, 260))).toBe(false);
  expect(showsWholeLine(sized(0, 0))).toBe(false);
});
