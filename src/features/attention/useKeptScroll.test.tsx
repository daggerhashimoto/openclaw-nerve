import { useRef } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useKeptScroll } from './useKeptScroll';

function Board({ active }: { active: boolean }) {
  const root = useRef<HTMLDivElement>(null);
  useKeptScroll(root, active, 'desktop');
  return <div ref={root} data-testid="board" />;
}

describe('the place on the Desk', () => {
  it('is back when the Desk is, whatever the browser made of it meanwhile', () => {
    const { rerender } = render(<Board active />);
    const board = screen.getByTestId('board');
    const height = (value: number) => Object.defineProperty(board, 'clientHeight', { configurable: true, value });
    board.scrollTo = (options?: ScrollToOptions | number) => { board.scrollTop = (options as ScrollToOptions).top!; };
    height(600);
    board.scrollTop = 420;
    fireEvent.scroll(board);

    rerender(<Board active={false} />);
    height(0);
    board.scrollTop = 0;
    fireEvent.scroll(board);
    height(600);
    rerender(<Board active />);
    expect(board.scrollTop).toBe(420);
  });
});
