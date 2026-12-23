import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { FleetCounts as Counts } from '@/lib/paneState';
import { FleetCounts } from './FleetCounts';

const show = (fleet: Partial<Counts>) => {
  const onWaiting = vi.fn();
  render(<FleetCounts fleet={{ total: 3, running: 0, waiting: 0, failed: 0, ...fleet }} onWaiting={onWaiting} onShowOnly={vi.fn()} />);
  return onWaiting;
};

describe('the counts in the top bar', () => {
  it('say that nothing waits only when that is known', () => {
    show({});
    expect(screen.getByRole('button', { name: 'Nothing waiting on you' })).toBeInTheDocument();
  });

  it('say that it is being looked up, or could not be, without a number', () => {
    show({ known: 'loading' });
    expect(screen.getByRole('button', { name: 'Checking what waits' })).not.toHaveTextContent('0');
    document.body.innerHTML = '';
    show({ known: 'failed', running: 2 });
    expect(screen.getByRole('button', { name: 'Not known what waits' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '2 working' })).toBeInTheDocument();
  });

  it('count what is known to wait, whatever else is not', () => {
    const onWaiting = show({ known: 'failed', waiting: 2, failed: 1 });
    fireEvent.click(screen.getByRole('button', { name: '2 waiting on you' }));
    expect(onWaiting).toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '1 failed' })).toBeInTheDocument();
  });
});
