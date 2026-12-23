import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { slideFrom, slidingFrom } from './slide';

/** Where each lane and card stands on screen. */
let tops: Record<string, number>;
const ran = vi.fn();
let board: HTMLElement;

beforeEach(() => {
  document.body.innerHTML = '<div id="board"><section data-lane="todo"><article data-card="a"></article><article data-card="b"></article></section><section data-lane="done"><article data-card="c"></article></section><input></div>';
  board = document.querySelector('#board')!;
  tops = { todo: 100, a: 110, b: 170, done: 240, c: 250 };
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function rect(this: HTMLElement) {
    return { top: tops[this.dataset.lane ?? this.dataset.card ?? ''] ?? 0 } as DOMRect;
  });
  ran.mockReset();
  HTMLElement.prototype.animate = function animate(this: HTMLElement, frames: unknown) {
    ran(this.dataset.lane ?? this.dataset.card, (frames as { transform: string }[])[0].transform);
    return { cancel: vi.fn() } as unknown as Animation;
  } as HTMLElement['animate'];
});
afterEach(() => {
  vi.restoreAllMocks();
  delete (HTMLElement.prototype as Partial<HTMLElement>).animate;
  document.documentElement.removeAttribute('data-performance');
});

describe('a change of places', () => {
  it('moves lanes as blocks, and lets the cards in them make up the rest', () => {
    const before = slidingFrom(board);
    // a left the lane: b moves up in it, and the lane below comes up with its card
    document.querySelector('[data-card=a]')!.remove();
    tops = { todo: 100, b: 110, done: 180, c: 190 };
    slideFrom(board, before);
    expect(ran.mock.calls).toEqual([['b', 'translateY(60px)'], ['done', 'translateY(60px)']]);
  });

  it('carries a card on from where it was, also into another lane', () => {
    const before = slidingFrom(board);
    document.querySelector('[data-lane=done]')!.prepend(document.querySelector('[data-card=b]')!);
    tops = { todo: 100, a: 110, done: 180, b: 190, c: 250 };
    slideFrom(board, before);
    expect(ran.mock.calls).toEqual([['done', 'translateY(60px)'], ['b', 'translateY(-80px)'], ['c', 'translateY(-60px)']]);
  });

  it('counts how far a lane was drawn below its place while a card was carried', () => {
    document.querySelector<HTMLElement>('[data-lane=done]')!.style.setProperty('--lane-by', '58px');
    const before = slidingFrom(board);
    slideFrom(board, before);
    document.querySelector<HTMLElement>('[data-lane=done]')!.style.removeProperty('--lane-by');
    slideFrom(board, before);
    expect(ran.mock.calls.at(0)).toEqual(['done', 'translateY(58px)']);
  });

  it('happens at once while nothing may move, or somebody types there', () => {
    document.documentElement.setAttribute('data-performance', 'on');
    expect(slidingFrom(board)).toBeNull();
    document.documentElement.removeAttribute('data-performance');
    board.querySelector('input')!.focus();
    expect(slidingFrom(board)).toBeNull();
    slideFrom(board, null);
    expect(ran).not.toHaveBeenCalled();
  });
});
