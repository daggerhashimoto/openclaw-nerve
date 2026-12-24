import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { Button } from './button';

describe('Button', () => {
  it('is an outlined button of 36 that does not submit a form unless it says so', () => {
    render(<Button>Skip</Button>);
    const button = screen.getByRole('button', { name: 'Skip' });
    expect(button).toHaveAttribute('data-variant', 'outline');
    expect(button).toHaveAttribute('data-size', 'default');
    expect(button).toHaveAttribute('type', 'button');
  });

  it('draws a keycap that is not part of its name', () => {
    render(<Button variant="main" keycap="↵">Submit answer</Button>);
    const button = screen.getByRole('button', { name: 'Submit answer' });
    expect(button).toHaveTextContent('↵');
  });

  it('keeps its name and its focus while busy, and does nothing when pressed', async () => {
    const onClick = vi.fn();
    const onSubmit = vi.fn((event: React.FormEvent) => event.preventDefault());
    render(<form onSubmit={onSubmit}><Button type="submit" busy onClick={onClick}>Save</Button></form>);
    const button = screen.getByRole('button', { name: 'Save' });
    expect(button).toHaveAttribute('aria-busy', 'true');
    expect(button).not.toBeDisabled();
    await userEvent.click(button);
    button.focus();
    await userEvent.keyboard('{Enter}');
    expect(button).toHaveFocus();
    expect(onClick).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('does nothing while it says it is disabled but can still be reached', async () => {
    const onClick = vi.fn();
    render(<Button aria-disabled onClick={onClick}>Allow once</Button>);
    await userEvent.click(screen.getByRole('button', { name: 'Allow once' }));
    expect(onClick).not.toHaveBeenCalled();
  });

  it('gives its look to a link', () => {
    render(<Button asChild variant="main"><a href="/x">Open</a></Button>);
    const link = screen.getByRole('link', { name: 'Open' });
    expect(link).toHaveClass('btn');
    expect(link).toHaveAttribute('data-variant', 'main');
  });
});
