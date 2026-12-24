/** What is read stays where it is, to the pixel, when the work above it folds away. */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ChatMsg } from '../types';
import { useReadingPlace } from './useReadingPlace';

const VIEW = 400;
const MESSAGES: ChatMsg[] = [{ msgId: 'h-1', role: 'user', rawText: 'go', html: '', timestamp: new Date(0) }];
const IDLE = { state: 'idle' as const, error: null, start: false, reloaded: false, hidden: false };

let scrollTop = 0;
let sized: (() => void)[] = [];

/** Everything on the page that has a height, from top to bottom. */
const leaves = () => [...document.querySelectorAll<HTMLElement>('[data-high]')];
const heightOf = (element: Element) => leaves().filter((leaf) => element === leaf || element.contains(leaf)).reduce((sum, leaf) => sum + Number(leaf.dataset.high), 0);
function topOf(element: Element): number {
  const all = leaves();
  const first = all.findIndex((leaf) => element === leaf || element.contains(leaf));
  return all.slice(0, first < 0 ? all.length : first).reduce((sum, leaf) => sum + Number(leaf.dataset.high), 0) - scrollTop;
}

beforeEach(() => {
  scrollTop = 0;
  sized = [];
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { sized.push(callback); }
    observe() {}
    disconnect() {}
  });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function rect(this: Element) {
    const isScroller = this.getAttribute('role') === 'log';
    const top = isScroller ? 0 : topOf(this);
    const height = isScroller ? VIEW : heightOf(this);
    return { top, bottom: top + height, left: 0, right: 0, width: 0, height, x: 0, y: top, toJSON: () => ({}) };
  });
  const total = () => leaves().reduce((sum, leaf) => sum + Number(leaf.dataset.high), 0);
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(total);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(VIEW);
  vi.spyOn(Element.prototype, 'scrollTop', 'get').mockImplementation(() => scrollTop);
  vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation((to) => { scrollTop = Math.max(0, Math.min(to, total() - VIEW)); });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

interface PageProps {
  /** The work goes on, or folds: how high each of its steps still is. */
  phase: { run: true } | { run: false; step: number };
}

/** Another turn, then one with eight steps of 30 and ten paragraphs of 80. */
function Page({ phase }: PageProps) {
  const { scrollRef, contentRef, onScroll } = useReadingPlace({ roomKey: 'room', messages: MESSAGES, text: '', olderHistory: IDLE, hasMore: false });
  const steps = Array.from({ length: 8 }, (_, i) => <div key={i} data-row-key={`step-${i}`} data-high={phase.run ? 30 : phase.step} />);
  return (
    <div role="log" ref={scrollRef} onScroll={onScroll}>
      <div ref={contentRef}>
        <div className="turn-group">
          <article data-turn="one"><div data-row-key="ask-1" data-high={300} /></article>
          <article data-turn="two">
            <div data-row-key="ask-2" data-high={60} />
            <div className="turn-work" data-work="two/work-0" data-live={phase.run ? '' : undefined}>
              {!phase.run && <div data-row-key="two/work-0" data-high={28} />}
              {phase.run ? <div className="work-steps">{steps}</div> : <div className="work-steps" data-folding="">{steps}</div>}
            </div>
            <div className="turn-body" data-row-key={phase.run ? 'arriving' : 'h-2'}>
              <div className="markdown-content">{Array.from({ length: 10 }, (_, i) => <p key={i} data-high={80}>{`Paragraph ${i}`}</p>)}</div>
            </div>
          </article>
        </div>
      </div>
    </div>
  );
}

const at = (words: string) => topOf(screen.getByText(words));
const scrolled = () => fireEvent.scroll(screen.getByRole('log'));
const resized = () => act(() => { for (const callback of sized) callback(); });
/** The reader moves the view up to here. */
function readFrom(top: number) {
  scrollTop = top;
  scrolled();
}

it.each([
  ['in the middle of the answer', 900, 'Paragraph 4'],
  ['with the last steps still in view', 500, 'Paragraph 0'],
  ['with the prompt and all of the steps in view', 310, 'Paragraph 0'],
])('keeps the text when the steps fold, %s', (_, top, words) => {
  const { rerender } = render(<Page phase={{ run: true }} />);
  readFrom(top);
  const before = at(words);
  expect(before).toBeGreaterThanOrEqual(0);
  expect(before).toBeLessThan(VIEW);
  for (const step of [30, 21, 9.3, 4.7, 0]) {
    rerender(<Page phase={{ run: false, step }} />);
    expect(at(words)).toBeCloseTo(before, 0);
    // The scroll the panel made itself is told a frame later, when the steps have folded on
    scrolled();
    resized();
    expect(at(words)).toBeCloseTo(before, 0);
  }
});

it('puts the line of the work at the top when nothing but its steps was in view', () => {
  const { rerender } = render(<Page phase={{ run: true }} />);
  // Between the fourth step and the end of a view that is all steps: the answer begins below it
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(100);
  readFrom(450);
  rerender(<Page phase={{ run: false, step: 0 }} />);
  expect(topOf(document.querySelector('[data-row-key="two/work-0"]')!)).toBe(0);
});

it('takes a new place as soon as the reader moves', () => {
  const { rerender } = render(<Page phase={{ run: true }} />);
  readFrom(900);
  readFrom(700);
  const before = at('Paragraph 2');
  rerender(<Page phase={{ run: false, step: 0 }} />);
  expect(at('Paragraph 2')).toBeCloseTo(before, 0);
});
