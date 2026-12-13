import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ObsidianSignal } from './ObsidianSignal';

describe('Desk signal', () => {
  it('prioritizes failures, handles plurals and only animates active work', () => {
    const { container, rerender } = render(<ObsidianSignal live failing={1} waiting={2} working={3} />);
    const signal = container.firstElementChild!;
    expect(signal.getAttribute('aria-hidden')).toBe('true');
    expect(signal.querySelector('.signal-title')?.textContent).toBe('One failure needs attention.');
    expect(signal.textContent).toContain('2 waiting on you');
    expect(signal.textContent).toContain('3 working');
    expect(signal.getAttribute('data-running')).toBe('true');
    rerender(<ObsidianSignal live failing={0} waiting={2} working={0} />);
    expect(signal.textContent).toBe('Two decisions need you.');
    expect(signal.getAttribute('data-running')).toBe('false');
    rerender(<ObsidianSignal live failing={0} waiting={11} working={0} />);
    expect(signal.textContent).toBe('11 decisions need you.');
  });

  it('never reports stale activity or implies that an empty queue is complete', () => {
    const { container, rerender } = render(<ObsidianSignal live={false} failing={0} waiting={2} working={1} />);
    expect(container.querySelector('.signal-title')).toBeNull();
    expect(container.querySelector('[data-running="true"]')).toBeNull();
    rerender(<ObsidianSignal live failing={0} waiting={0} working={0} date="Friday, 27 Nov" />);
    expect(container.textContent).toBe('Friday, 27 Nov');
  });
});
