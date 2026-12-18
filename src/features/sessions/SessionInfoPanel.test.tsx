import { render, screen, fireEvent, act } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { SessionInfoPanel } from './SessionInfoPanel';
import type { Session } from '@/types';

const baseSession: Session = {
  id: '123e4567-e89b-12d3-a456-426614174000',
  title: 'Test Session',
  model: 'gpt-test',
  totalTokens: 1200,
  contextTokens: 10000,
  updatedAt: Date.now(),
} as Session;

describe('SessionInfoPanel hover delay', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function hoverSession() {
    vi.useFakeTimers();
    render(
      <>
        <SessionInfoPanel session={baseSession}>
          <span>Hover target</span>
        </SessionInfoPanel>
        <div>Chat</div>
      </>
    );
    const target = screen.getByText('Hover target');
    fireEvent.mouseEnter(target);
    return target;
  }

  it('dismisses the details immediately when the pointer leaves for chat', () => {
    const target = hoverSession();
    act(() => { vi.advanceTimersByTime(500); });
    expect(screen.getByText('Model')).toBeInTheDocument();

    fireEvent.mouseLeave(target, { relatedTarget: screen.getByText('Chat') });
    expect(screen.queryByText('Model')).not.toBeInTheDocument();
  });

  it('cannot reopen after repeated enter events followed by one exit', () => {
    const target = hoverSession();
    act(() => { vi.advanceTimersByTime(100); });
    fireEvent.mouseEnter(target);
    act(() => { vi.advanceTimersByTime(100); });
    fireEvent.mouseLeave(target);
    act(() => { vi.advanceTimersByTime(600); });
    expect(screen.queryByText('Model')).not.toBeInTheDocument();
  });

  it.each([200, 500])('recovers from a missed leave when the pointer moves to chat after %i ms', (delay) => {
    const target = hoverSession();
    act(() => { vi.advanceTimersByTime(delay); });
    fireEvent.pointerMove(target);
    if (delay === 500) expect(screen.getByText('Model')).toBeInTheDocument();

    fireEvent.pointerMove(screen.getByText('Chat'));
    expect(screen.queryByText('Model')).not.toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(600); });
    expect(screen.queryByText('Model')).not.toBeInTheDocument();
  });

  it('cancels the pending hover on window blur and allows a fresh hover', () => {
    const target = hoverSession();
    act(() => { vi.advanceTimersByTime(300); });
    fireEvent.blur(window);
    act(() => { vi.advanceTimersByTime(500); });
    expect(screen.queryByText('Model')).not.toBeInTheDocument();

    fireEvent.mouseEnter(target);
    act(() => { vi.advanceTimersByTime(500); });
    expect(screen.getByText('Model')).toBeInTheDocument();
    fireEvent.blur(window);
    expect(screen.queryByText('Model')).not.toBeInTheDocument();
  });

  it('reopens after a leave and a re-enter delivered in one batch', () => {
    const target = hoverSession();
    act(() => { vi.advanceTimersByTime(500); });
    expect(screen.getByText('Model')).toBeInTheDocument();
    act(() => {
      fireEvent.mouseLeave(target);
      fireEvent.mouseEnter(target);
    });
    act(() => { vi.advanceTimersByTime(500); });
    expect(screen.getByText('Model')).toBeInTheDocument();
  });

  it('blur dismisses, and a real leave and re-enter opens the details again', () => {
    const target = hoverSession();
    act(() => { vi.advanceTimersByTime(500); });
    fireEvent.blur(window);
    expect(screen.queryByText('Model')).not.toBeInTheDocument();
    fireEvent.mouseLeave(target);
    fireEvent.mouseEnter(target);
    act(() => { vi.advanceTimersByTime(500); });
    expect(screen.getByText('Model')).toBeInTheDocument();
  });

  it('clears the pending timer and its listeners on unmount', () => {
    vi.useFakeTimers();
    const { unmount } = render(
      <SessionInfoPanel session={baseSession}>
        <span>Hover target</span>
      </SessionInfoPanel>,
    );
    fireEvent.mouseEnter(screen.getByText('Hover target'));
    const removeDoc = vi.spyOn(document, 'removeEventListener');
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    expect(removeDoc).toHaveBeenCalledWith('pointermove', expect.any(Function), true);
    removeDoc.mockRestore();
  });

  it('dismisses the details on pointer cancellation', () => {
    const target = hoverSession();
    act(() => { vi.advanceTimersByTime(500); });
    expect(screen.getByText('Model')).toBeInTheDocument();
    fireEvent.pointerCancel(target);
    expect(screen.queryByText('Model')).not.toBeInTheDocument();
  });

  it('lets Escape dismiss the details without requiring a click', () => {
    hoverSession();
    act(() => { vi.advanceTimersByTime(500); });
    expect(screen.getByText('Model')).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByText('Model')).not.toBeInTheDocument();
  });

  it('omits the context row without a total and keeps zero distinct from positive usage', () => {
    vi.useFakeTimers();
    const panel = (session: Session) => <SessionInfoPanel session={session}><span>Hover target</span></SessionInfoPanel>;
    const { rerender } = render(panel({ contextTokens: 10_000, inputTokens: 5 }));
    fireEvent.mouseEnter(screen.getByText('Hover target'));
    act(() => { vi.advanceTimersByTime(500); });
    expect(screen.getByText('Model')).toBeInTheDocument();
    expect(screen.queryByText('Tokens')).not.toBeInTheDocument();
    expect(screen.queryByText(/%/)).not.toBeInTheDocument();

    rerender(panel({ ...baseSession, totalTokens: 0 }));
    expect(screen.getByText('0 / 10k (0%)')).toBeInTheDocument();
    rerender(panel(baseSession));
    expect(screen.getByText('1k / 10k (12%)')).toBeInTheDocument();
  });

  it('does not open the popup immediately on hover', () => {
    hoverSession();
    expect(screen.queryByText('Model')).not.toBeInTheDocument();

    act(() => { vi.advanceTimersByTime(499); });
    expect(screen.queryByText('Model')).not.toBeInTheDocument();
  });

  it('opens the popup after the delay', () => {
    hoverSession();
    act(() => { vi.advanceTimersByTime(500); });
    expect(screen.getByText('Model')).toBeInTheDocument();
  });

  it('cancels the popup if the cursor leaves before the delay', () => {
    const target = hoverSession();
    act(() => { vi.advanceTimersByTime(300); });
    fireEvent.mouseLeave(target);
    act(() => { vi.advanceTimersByTime(500); });

    expect(screen.queryByText('Model')).not.toBeInTheDocument();
  });
});
