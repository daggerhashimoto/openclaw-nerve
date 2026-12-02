import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { MorphPane } from './MorphPane';
import { RATE_FLOOR } from '@/lib/tokenRate';

type Props = React.ComponentProps<typeof MorphPane>;

function pane(props: Partial<Props> = {}) {
  const all: Props = { state: 'live', activity: 'thinking', tokens: 1000, ...props };
  return <MorphPane {...all} />;
}

const slot = (container: HTMLElement) => container.querySelector<HTMLElement>('.pane-morph')!;
const popper = (container: HTMLElement) => container.querySelector<HTMLElement>('.pane-pop')!;
const rate = (container: HTMLElement) => slot(container).style.getPropertyValue('--pane-rate');

afterEach(() => {
  vi.useRealTimers();
});

describe('MorphPane shape', () => {
  it('takes its shape from the activity while live, and names it', () => {
    const { container, rerender } = render(pane({ label: 'Thinking' }));

    expect(slot(container)).toHaveAttribute('data-state', 'live');
    expect(slot(container)).toHaveAttribute('data-activity', 'thinking');
    expect(screen.getByRole('img', { name: 'Thinking' })).toBe(slot(container));

    rerender(pane({ activity: 'streaming', label: 'Writing' }));
    expect(slot(container)).toHaveAttribute('data-activity', 'streaming');

    rerender(pane({ activity: 'tool', toolSeq: 1, label: 'Running read' }));
    expect(slot(container)).toHaveAttribute('data-activity', 'tool');
    expect(screen.getByRole('img', { name: 'Running read' })).toBe(slot(container));
  });

  it('is one element that stays mounted through every change of shape', () => {
    const { container, rerender } = render(pane());
    const body = container.querySelector('.pane-body');
    const sx = container.querySelector('.pane-sx');

    for (const next of [
      pane({ activity: 'streaming' }),
      pane({ activity: 'tool', toolSeq: 1 }),
      pane({ state: 'operator', activity: null }),
      pane({ state: 'off', activity: null }),
    ]) {
      rerender(next);
      expect(container.querySelector('.pane-body')).toBe(body);
      expect(container.querySelector('.pane-sx')).toBe(sx);
    }
  });

  it('keeps the plain pane for waiting on you, failed, off and a live row without granular status', () => {
    const { container, rerender } = render(pane({ state: 'operator', activity: 'thinking' }));
    expect(slot(container)).not.toHaveAttribute('data-activity');
    expect(container.querySelector('.pane-body')).toHaveAttribute('data-state', 'operator');

    rerender(pane({ state: 'error', activity: 'tool', toolSeq: 3 }));
    expect(slot(container)).not.toHaveAttribute('data-activity');

    rerender(pane({ state: 'off', activity: null, hue: '#ffa567' }));
    expect(slot(container)).not.toHaveAttribute('data-activity');
    expect(container.querySelector('.pane-body')).toHaveClass('pane-hued');
    expect(container.querySelector<HTMLElement>('.pane-body')!.style.getPropertyValue('--pane-hue')).toBe('#ffa567');

    rerender(pane({ state: 'live', activity: null }));
    expect(slot(container)).not.toHaveAttribute('data-activity');
    expect(container.querySelector('.pane-body')).toHaveAttribute('data-state', 'live');
  });

  it('hides from assistive tech when nothing names it', () => {
    const { container } = render(pane());
    expect(slot(container)).toHaveAttribute('aria-hidden', 'true');
    expect(slot(container)).not.toHaveAttribute('role');
  });
});

describe('MorphPane gauge', () => {
  it('restarts the gauge on every call, also a second call to the same tool, and pops only a call that follows another', () => {
    const { container, rerender } = render(pane({ activity: 'thinking' }));

    rerender(pane({ activity: 'tool', toolSeq: 1 }));
    const firstFill = container.querySelector('.pane-fill');
    // The first call of a run is a morph, not a pop
    expect(popper(container)).not.toHaveAttribute('data-pop');

    rerender(pane({ activity: 'tool', toolSeq: 1 }));
    expect(container.querySelector('.pane-fill')).toBe(firstFill);
    expect(popper(container)).not.toHaveAttribute('data-pop');

    rerender(pane({ activity: 'tool', toolSeq: 2 }));
    const secondFill = container.querySelector('.pane-fill');
    expect(secondFill).not.toBe(firstFill);
    expect(popper(container)).toHaveAttribute('data-pop', 'a');

    rerender(pane({ activity: 'tool', toolSeq: 3 }));
    expect(container.querySelector('.pane-fill')).not.toBe(secondFill);
    expect(popper(container)).toHaveAttribute('data-pop', 'b');
  });

  it('pops a call that starts after a tool result, which shows as thinking between two calls', () => {
    const { container, rerender } = render(pane({ activity: 'thinking' }));

    rerender(pane({ activity: 'tool', toolSeq: 1 }));
    const firstFill = container.querySelector('.pane-fill');
    expect(popper(container)).not.toHaveAttribute('data-pop');

    // The result of the first call: the count is carried, the tool is not
    rerender(pane({ activity: 'thinking', toolSeq: 1 }));
    expect(popper(container)).not.toHaveAttribute('data-pop');
    expect(container.querySelector('.pane-fill')).toBe(firstFill);

    rerender(pane({ activity: 'tool', toolSeq: 2 }));
    expect(container.querySelector('.pane-fill')).not.toBe(firstFill);
    expect(popper(container)).toHaveAttribute('data-pop', 'a');

    // Result, then the next call again: the pop is there again for each call
    rerender(pane({ activity: 'thinking', toolSeq: 2 }));
    expect(popper(container)).not.toHaveAttribute('data-pop');
    rerender(pane({ activity: 'tool', toolSeq: 3 }));
    expect(popper(container)).toHaveAttribute('data-pop', 'a');
  });

  it('pops a call that follows text written after an earlier call', () => {
    const { container, rerender } = render(pane({ activity: 'tool', toolSeq: 1 }));
    expect(popper(container)).not.toHaveAttribute('data-pop');

    rerender(pane({ activity: 'streaming', toolSeq: 1 }));
    expect(popper(container)).not.toHaveAttribute('data-pop');

    rerender(pane({ activity: 'tool', toolSeq: 2 }));
    expect(popper(container)).toHaveAttribute('data-pop', 'a');
  });

  it('does not pop the first call of a new run, whether a terminal state or a run start dropped the count', () => {
    const { container, rerender } = render(pane({ activity: 'tool', toolSeq: 1 }));
    rerender(pane({ activity: 'thinking', toolSeq: 1 }));
    rerender(pane({ activity: 'tool', toolSeq: 2 }));
    expect(popper(container)).toHaveAttribute('data-pop', 'a');

    // The run ends and the next one starts: the terminal state drops the count
    rerender(pane({ state: 'off', activity: null }));
    rerender(pane({ activity: 'thinking' }));
    rerender(pane({ activity: 'tool', toolSeq: 1 }));
    expect(popper(container)).not.toHaveAttribute('data-pop');

    // A run that starts while the last one still shows: the run start resets the count
    rerender(pane({ activity: 'thinking', toolSeq: 1 }));
    rerender(pane({ activity: 'tool', toolSeq: 2 }));
    expect(popper(container)).toHaveAttribute('data-pop', 'a');
    rerender(pane({ activity: 'thinking' }));
    expect(popper(container)).not.toHaveAttribute('data-pop');
    rerender(pane({ activity: 'tool', toolSeq: 1 }));
    expect(popper(container)).not.toHaveAttribute('data-pop');
  });
});

describe('MorphPane token rate', () => {
  it('writes the rate as one CSS variable per report and eases it back, with no timer left running', () => {
    vi.useFakeTimers();
    const { container, rerender } = render(pane({ activity: 'streaming', tokens: 1000 }));
    // Nothing yet: the pill rests at its floor from the stylesheet
    expect(rate(container)).toBe('');

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    vi.setSystemTime(Date.now() + 1000);
    rerender(pane({ activity: 'streaming', tokens: 1600 }));
    const lifted = Number(rate(container));
    expect(lifted).toBeGreaterThan(RATE_FLOOR);
    expect(lifted).toBeLessThanOrEqual(1);

    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(Number(rate(container))).toBe(RATE_FLOOR);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('lifts the pill for a stream reported twice a second, 30 tokens at a time (60 a second)', () => {
    vi.useFakeTimers();
    const { container, rerender } = render(pane({ activity: 'streaming', tokens: 1000 }));
    expect(rate(container)).toBe('');

    let tokens = 1000;
    for (let report = 0; report < 4; report += 1) {
      act(() => {
        vi.advanceTimersByTime(500);
      });
      tokens += 30;
      rerender(pane({ activity: 'streaming', tokens }));
    }

    expect(Number(rate(container))).toBeGreaterThan(0.85);
  });

  it('lets go of the rate when the agent stops writing', () => {
    vi.useFakeTimers();
    const { container, rerender } = render(pane({ activity: 'streaming', tokens: 1000 }));
    rerender(pane({ activity: 'streaming', tokens: 1900 }));
    expect(rate(container)).not.toBe('');

    rerender(pane({ activity: 'thinking', tokens: 1900 }));

    expect(rate(container)).toBe('');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears its timer when the row goes away', () => {
    vi.useFakeTimers();
    const { rerender, unmount } = render(pane({ activity: 'streaming', tokens: 1000 }));
    rerender(pane({ activity: 'streaming', tokens: 1900 }));
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    unmount();

    expect(vi.getTimerCount()).toBe(0);
  });
});
