import { useEffect } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Toast } from '@/components/ui/Toast';
import { useToast, type ToastControl, type ToastMessage } from './useToast';

const held: { control?: ToastControl } = {};
function Place() {
  const control = useToast();
  useEffect(() => { held.control = control; }, [control]);
  return <div className="relative"><Toast control={control} /></div>;
}
const show = (message: ToastMessage) => act(() => held.control!.show(message));
const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
const shown = () => document.querySelector('.toast');

describe('useToast', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('stands for 6 seconds, then runs what was held back', () => {
    const onGone = vi.fn();
    const undo = vi.fn();
    render(<Place />);
    show({ text: 'Forgotten.', undo, onGone });
    wait(5999);
    expect(shown()).toHaveTextContent('Forgotten.');
    expect(onGone).not.toHaveBeenCalled();
    wait(1);
    expect(shown()).toBeNull();
    expect(onGone).toHaveBeenCalledOnce();
    expect(undo).not.toHaveBeenCalled();
  });

  it('undoes instead of running what was held back', () => {
    const onGone = vi.fn();
    const undo = vi.fn();
    render(<Place />);
    show({ text: 'Forgotten.', undo, onGone });
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    wait(10_000);
    expect(undo).toHaveBeenCalledOnce();
    expect(onGone).not.toHaveBeenCalled();
    expect(shown()).toBeNull();
  });

  it('waits while the pointer or the focus is on it, and then has the time it had left', () => {
    render(<Place />);
    show({ text: 'Moved.', undo: vi.fn() });
    wait(4000);
    fireEvent.pointerEnter(shown()!);
    wait(60_000);
    fireEvent.focus(screen.getByRole('button', { name: 'Undo' }));
    fireEvent.pointerLeave(shown()!);
    wait(60_000);
    expect(shown()).not.toBeNull();
    fireEvent.blur(screen.getByRole('button', { name: 'Undo' }));
    wait(1999);
    expect(shown()).not.toBeNull();
    wait(1);
    expect(shown()).toBeNull();
  });

  it('shows one at a time: the next one ends the one that stands', () => {
    const first = vi.fn();
    render(<Place />);
    show({ text: 'One.', onGone: first });
    wait(3000);
    show({ text: 'Two.' });
    expect(first).toHaveBeenCalledOnce();
    expect(document.querySelectorAll('.toast')).toHaveLength(1);
    wait(5999);
    expect(shown()).toHaveTextContent('Two.');
  });

  it('runs what was held back when its place goes away', () => {
    const onGone = vi.fn();
    const { unmount } = render(<Place />);
    show({ text: 'Deleted.', onGone });
    unmount();
    expect(onGone).toHaveBeenCalledOnce();
  });

  it('is announced from a region that was there before it', () => {
    render(<Place />);
    const region = screen.getByRole('status');
    expect(region).toBeEmptyDOMElement();
    show({ text: 'Moved to Backlog.', undo: vi.fn() });
    expect(region).toHaveTextContent('Moved to Backlog. Undo is offered for a few seconds.');
  });
});
