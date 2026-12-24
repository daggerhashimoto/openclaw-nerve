/**
 * Whether something can be read right now: laid out, in a page that is shown, inside everything that cuts it
 * off, and under nothing else. `of` is what it belongs to, for a mark that is too thin to be hit itself.
 */
export function isOnScreen(element: Element, of: Element = element): boolean {
  if (document.visibilityState === 'hidden') return false;
  const { left, right, top, bottom, height } = element.getBoundingClientRect();
  if (height === 0) return false;
  const x = (left + right) / 2;
  // Most of its height, so that a line cut through its letters does not count
  return [0.2, 0.8].every((part) => {
    const there = document.elementFromPoint(x, top + (bottom - top) * part);
    return of.contains(there);
  });
}

/** Whether a line that is cut at its end shows all of its words. Hidden it shows none. */
export function showsWholeLine(line: HTMLElement): boolean {
  return line.clientWidth > 0 && line.scrollWidth <= line.clientWidth;
}

/** How often a covered place is looked at again: nothing says when a window over it closes. */
const COVERED_MS = 250;

/**
 * Calls back once the element has been on screen. Hidden, scrolled away or under a window it waits, for as
 * long as it takes.
 */
export function onceOnScreen(element: Element, seen: () => void, of?: Element): () => void {
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  const stop = () => {
    stopped = true;
    clearInterval(timer);
    observer.disconnect();
  };
  const look = () => {
    if (stopped || !isOnScreen(element, of)) return;
    stop();
    seen();
  };
  const observer = new IntersectionObserver((entries) => {
    clearInterval(timer);
    timer = undefined;
    if (!entries[entries.length - 1].isIntersecting) return;
    look();
    if (!stopped) timer = setInterval(look, COVERED_MS);
  });
  observer.observe(element);
  return stop;
}
