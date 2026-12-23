import { act, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSteadyField } from './useSteadyField';

const VIEW = 300;
/** What the browser would know: how tall the text above the field is, and how far the area is scrolled. */
const page = { above: 0, below: 0, scrolled: 0 };
let resized: () => void = () => {};

const room = (which: 'above' | 'below') => Number.parseFloat(document.querySelector<HTMLElement>('.steady')?.style.getPropertyValue(`--room-${which}`) ?? '') || 0;
const height = () => room('above') + page.above + 50 + page.below + room('below');
const clamp = (to: number) => Math.max(0, Math.min(to, Math.max(0, height() - VIEW)));
const top = () => room('above') + page.above - clamp(page.scrolled);

function Page({ round }: { round: number }) {
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  useSteadyField(scroller, content);
  return <div ref={scroller} data-testid="area"><div ref={content} className="steady"><textarea aria-label="Words" data-round={round} /></div></div>;
}

beforeEach(() => {
  Object.assign(page, { above: 100, below: 400, scrolled: 0 });
  vi.stubGlobal('ResizeObserver', class { constructor(tell: () => void) { resized = tell; } observe() {} disconnect() {} });
  vi.spyOn(HTMLTextAreaElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({ top: top() }) as DOMRect);
  HTMLElement.prototype.scrollBy = function by(_x?: unknown, y?: unknown) { page.scrolled = clamp(clamp(page.scrolled) + Number(y)); } as HTMLElement['scrollBy'];
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (HTMLElement.prototype as Partial<HTMLElement>).scrollBy;
});

describe('a field somebody types in', () => {
  const draw = () => {
    const view = render(<Page round={0} />);
    screen.getByRole('textbox').focus();
    view.rerender(<Page round={1} />);
    let round = 1;
    return (change: Partial<typeof page>) => {
      Object.assign(page, change);
      round += 1;
      view.rerender(<Page round={round} />);
      return top();
    };
  };

  it('stays where it is while what stands above it gets longer', () => {
    const change = draw();
    expect(change({ above: 250 })).toBe(100);
    expect(change({ above: 180 })).toBe(100);
    expect([room('above'), room('below')]).toEqual([0, 0]);
  });

  it('gets room below where the area cannot scroll that far', () => {
    page.below = 0;
    const change = draw();
    expect(change({ above: 400 })).toBe(100);
    expect(room('below')).toBeGreaterThan(0);
  });

  it('gets room above when what stands there becomes too short, and gives it back first', () => {
    const change = draw();
    expect(change({ above: 20 })).toBe(100);
    expect(room('above')).toBe(80);
    page.below = 0;
    expect(change({ above: 300 })).toBe(100);
  });

  it('stays when only a part of the page was drawn anew', () => {
    draw();
    page.above = 220;
    act(() => resized());
    expect(top()).toBe(100);
  });

  it('stays from the first change after somebody went into it', () => {
    render(<Page round={0} />);
    screen.getByRole('textbox').focus();
    page.above = 220;
    act(() => resized());
    expect(top()).toBe(100);
  });

  it('is left alone while nobody is in it', () => {
    const change = draw();
    screen.getByRole('textbox').blur();
    expect(change({ above: 250 })).toBe(250);
  });
});
