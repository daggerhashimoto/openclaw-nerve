import { Profiler } from 'react';
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TimeLeft } from './TimeLeft';

const NOW = Date.UTC(2026, 11, 7, 14, 30);

describe('the time left', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => { vi.useRealTimers(); });

  it('counts down, and is drawn again only when its words change', () => {
    let drawn = 0;
    const show = (until?: number) => <Profiler id="left" onRender={() => { drawn += 1; }}><TimeLeft until={until} /></Profiler>;
    const { rerender } = render(show(NOW + 11 * 60_000));
    expect(screen.getByText('11 min left')).toBeInTheDocument();
    drawn = 0;
    for (let i = 0; i < 30; i += 1) act(() => { vi.advanceTimersByTime(1_000); });
    expect(screen.getByText('10 min left')).toBeInTheDocument();
    // Once for the new words, and React looks once more before it rests
    expect(drawn).toBeLessThanOrEqual(2);

    rerender(show(NOW + 30_000 + 100_000));
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(screen.getByText('1:39 left')).toBeInTheDocument();
  });

  it('says nothing when nobody knows the end', () => {
    const { container } = render(<TimeLeft />);
    expect(container).toBeEmptyDOMElement();
  });
});
