import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { publishBackgroundFleet, publishBoardFleet, resetBoardFleet, useBoardFleet } from './boardFleet';

const desk = { total: 5, running: 1, waiting: 6, failed: 2 };
const read = { total: 5, running: 1, waiting: 4, failed: 1 };

afterEach(() => act(() => resetBoardFleet()));

describe('board fleet store', () => {
  it('has nothing before the Desk or the background reader has answered', () => {
    const { result } = renderHook(() => useBoardFleet());
    expect(result.current).toBeNull();
  });

  it("shows the Desk's counts while it is on screen, whatever was read before", () => {
    const { result } = renderHook(() => useBoardFleet());
    act(() => publishBackgroundFleet(read));
    expect(result.current).toEqual(read);
    act(() => publishBoardFleet(desk));
    expect(result.current).toEqual(desk);
    act(() => publishBackgroundFleet(read));
    expect(result.current).toEqual(desk);
  });

  it("keeps the Desk's last counts when it leaves, until the board is read again", () => {
    const { result } = renderHook(() => useBoardFleet());
    act(() => publishBackgroundFleet(read));
    act(() => publishBoardFleet(desk));
    act(() => publishBoardFleet(null));
    expect(result.current).toEqual(desk);
    act(() => publishBackgroundFleet(read));
    expect(result.current).toEqual(read);
  });

  it('keeps the last read when the Desk leaves without having published', () => {
    const { result } = renderHook(() => useBoardFleet());
    act(() => publishBackgroundFleet(read));
    act(() => publishBoardFleet(null));
    expect(result.current).toEqual(read);
  });
});
