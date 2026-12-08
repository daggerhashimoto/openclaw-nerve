import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { ScrollToBottomButton } from './ScrollToBottomButton';

describe('ScrollToBottomButton', () => {
  it('uses relative bottom-3 positioning and 44px mobile touch targets', () => {
    const onClick = vi.fn();
    render(<ScrollToBottomButton onClick={onClick} unreadCount={3} />);

    const btn = screen.getByRole('button', { name: /scroll to bottom, 3 unread messages/i });
    expect(btn).toHaveClass('bottom-3', 'min-h-[44px]', 'min-w-[44px]');
    expect(btn.className).not.toContain('bottom-[148px]');
    expect(btn.className).not.toContain('bottom-[120px]');

    fireEvent.click(btn);
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});
