import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { holdRows, useDeskColumns, useHeldHeights, useHeldRows, type HeldRow } from './heldRows';

const rows = (...keys: string[]) => keys.map((key) => ({ key }));
const shape = (held: readonly HeldRow<{ key: string }>[]) => held.map(({ key, gone }) => (gone ? `(${key})` : key));
const drawn = (...keys: string[]): HeldRow<{ key: string }>[] => rows(...keys).map((row) => ({ key: row.key, row, gone: false }));

describe('the rows under a pointer', () => {
  it('keep their places: what is gone stays as a line, and what is new stands at the end', () => {
    expect(shape(holdRows(drawn('a', 'b', 'c'), rows('new', 'c', 'a'), true))).toEqual(['a', '(b)', 'c', 'new']);
    // What comes back while it is still held takes its place again
    const held = holdRows(drawn('a', 'b', 'c'), rows('a', 'c'), true);
    expect(shape(holdRows(held, rows('a', 'b', 'c'), true))).toEqual(['a', 'b', 'c']);
  });

  it('take their own order once it has left, and what is gone stands where it stood until it leaves', () => {
    expect(shape(holdRows(drawn('a', 'b', 'c'), rows('c', 'a'), false))).toEqual(['c', 'a', '(b)']);
    expect(shape(holdRows(drawn('a', 'b'), rows('b'), false))).toEqual(['(a)', 'b']);
  });
});

describe('a list over time', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const list = (keys: string[], held: boolean, fresh = 0) => ({ list: rows(...keys), held, fresh });

  it('lets what is gone leave only after the pointer has', () => {
    const { result, rerender } = renderHook((p: ReturnType<typeof list>) => useHeldRows(p.list, p.held, p.fresh), { initialProps: list(['a', 'b', 'c'], true) });
    rerender(list(['a', 'c'], true));
    act(() => { vi.advanceTimersByTime(10_000); });
    expect(shape(result.current)).toEqual(['a', '(b)', 'c']);
    rerender(list(['a', 'c'], false));
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(shape(result.current)).toEqual(['a', 'c']);
  });

  it('starts over with a new order, and carries no line along', () => {
    const { result, rerender } = renderHook((p: ReturnType<typeof list>) => useHeldRows(p.list, p.held, p.fresh), { initialProps: list(['a', 'b'], false) });
    rerender(list(['b'], false, 1));
    expect(shape(result.current)).toEqual(['b']);
  });
});

describe('the height of a row that is gone', () => {
  function List({ held, gone }: { held: boolean; gone: boolean }) {
    const root = useRef<HTMLDivElement>(null);
    const heightOf = useHeldHeights(root, held);
    const height = gone ? heightOf('a') : undefined;
    return <div ref={root}><div data-testid="row" data-held-key="a" data-line={gone || undefined} style={height ? { minHeight: height } : undefined} /></div>;
  }

  it('is the one the row had, to the last part of a pixel, for as long as somebody points at the list', () => {
    const size = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ height: 115.42 } as DOMRect);
    const { rerender } = render(<List held gone={false} />);
    size.mockReturnValue({ height: 69 } as DOMRect);
    rerender(<List held gone />);
    rerender(<List held gone />);
    expect(screen.getByTestId('row').style.minHeight).toBe('115.42px');
    rerender(<List held={false} gone />);
    expect(screen.getByTestId('row').style.minHeight).toBe('');
    size.mockRestore();
  });
});

describe('the column of the pointer and of the focus', () => {
  function Desk() {
    const { column, focused, area } = useDeskColumns();
    return (
      <div {...area}>
        <div data-column="left"><button type="button">Allow</button></div>
        <div data-column="right"><button type="button">Stop</button></div>
        <p>{`${column} ${focused}`}</p>
      </div>
    );
  }

  it('are known apart, and a finger holds nothing', () => {
    render(<Desk />);
    fireEvent.pointerOver(screen.getByText('Allow'), { pointerType: 'touch' });
    expect(screen.getByText('null null')).toBeInTheDocument();
    fireEvent.pointerOver(screen.getByText('Allow'), { pointerType: 'mouse' });
    act(() => screen.getByText('Stop').focus());
    expect(screen.getByText('left right')).toBeInTheDocument();
    act(() => screen.getByText('Stop').blur());
    expect(screen.getByText('left null')).toBeInTheDocument();
  });
});
