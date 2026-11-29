import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { Session } from '@/types';
import { SessionList } from './SessionList';

const SESSIONS: Session[] = [
  { sessionKey: 'agent:main:main', label: 'Main' },
  { sessionKey: 'agent:ops:main', label: 'Ops' },
  { sessionKey: 'agent:dev:main', label: 'Dev' },
];

function rowButton(label: string): HTMLElement {
  const button = screen.getByText(label).closest<HTMLElement>('button');
  if (!button) throw new Error(`No row button for ${label}`);
  return button;
}

describe('SessionList: loading a room before it is chosen', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  function renderList() {
    const onPrefetch = vi.fn();
    render(
      <SessionList sessions={SESSIONS} currentSession="agent:main:main" busyState={{}} onSelect={() => {}} onPrefetch={onPrefetch} onRefresh={() => {}} />,
    );
    return onPrefetch;
  }

  it('starts loading a room once the pointer rests on its row', () => {
    const onPrefetch = renderList();
    fireEvent.pointerEnter(rowButton('Ops'));
    expect(onPrefetch).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(100); });
    expect(onPrefetch).toHaveBeenCalledWith('agent:ops:main');
  });

  it('loads nothing for a row the pointer only passes over', () => {
    const onPrefetch = renderList();
    fireEvent.pointerEnter(rowButton('Ops'));
    fireEvent.pointerLeave(rowButton('Ops'));
    act(() => { vi.advanceTimersByTime(500); });
    expect(onPrefetch).not.toHaveBeenCalled();
  });

  it('starts loading at once when a row is pressed', () => {
    const onPrefetch = renderList();
    fireEvent.pointerDown(rowButton('Ops'));
    expect(onPrefetch).toHaveBeenCalledWith('agent:ops:main');
  });

  it('starts loading a room once focus rests on its row, not for rows tabbed past', () => {
    const onPrefetch = renderList();
    fireEvent.focus(rowButton('Dev'));
    fireEvent.blur(rowButton('Dev'));
    fireEvent.focus(rowButton('Ops'));
    act(() => { vi.advanceTimersByTime(100); });
    expect(onPrefetch.mock.calls).toEqual([['agent:ops:main']]);
  });
});
