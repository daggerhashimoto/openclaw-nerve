import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { StreamingMessage } from './StreamingMessage';

describe('StreamingMessage', () => {
  it('keeps the selected text when the clock advances without new words', () => {
    const html = 'Run <code>npm test</code> next.';
    const { rerender } = render(<StreamingMessage html={html} elapsedMs={750} />);
    const selection = window.getSelection()!;
    selection.selectAllChildren(screen.getByText('npm test'));
    expect(selection.toString()).toBe('npm test');

    rerender(<StreamingMessage html={html} elapsedMs={1000} />);

    expect(screen.getByText('00:01')).toBeInTheDocument();
    expect(selection.toString()).toBe('npm test');
  });

  it('keeps keyboard focus on a link between updates to the reply', () => {
    const html = '<a href="https://example.com">Reference</a>';
    const { rerender } = render(<StreamingMessage html={html} elapsedMs={1000} />);
    const link = screen.getByRole('link', { name: 'Reference' });
    link.focus();

    rerender(<StreamingMessage html={html} elapsedMs={1250} />);

    expect(link).toHaveFocus();
  });

  it('renders and sanitizes new content even when the clock stays still', () => {
    const { rerender } = render(<StreamingMessage html="Draft" elapsedMs={1000} />);

    rerender(<StreamingMessage html='<strong onclick="bad()">Updated</strong>' elapsedMs={1000} />);

    expect(screen.queryByText('Draft')).not.toBeInTheDocument();
    expect(screen.getByText('Updated', { selector: 'strong' })).not.toHaveAttribute('onclick');
  });
});
