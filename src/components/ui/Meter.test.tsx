import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Meter } from './Meter';

describe('Meter', () => {
  it('says its number and stays between empty and full', () => {
    const { container, rerender } = render(<Meter percent={61.6} label="Weekly used" />);
    expect(screen.getByRole('meter', { name: 'Weekly used' })).toHaveAttribute('aria-valuenow', '62');
    rerender(<Meter percent={140} label="Weekly used" tone="red" />);
    expect(screen.getByRole('meter')).toHaveAttribute('aria-valuenow', '100');
    expect(container.querySelector('.meter > span')).toHaveStyle({ width: '100%' });
    expect(container.querySelector('.meter > span')).toHaveClass('bg-red');
  });

  it('is only a drawing beside words that say the number', () => {
    const { container } = render(<Meter percent={20} />);
    expect(screen.queryByRole('meter')).toBeNull();
    expect(container.firstElementChild).toHaveAttribute('aria-hidden', 'true');
  });
});
