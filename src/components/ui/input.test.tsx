import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Search } from 'lucide-react';
import { describe, expect, it } from 'vitest';
import { Input, TextBox } from './input';

describe('Input', () => {
  it('is the bare field without an icon, and passes its attributes on', () => {
    render(<Input id="name" aria-label="Name" size={36} maxLength={5} />);
    const field = screen.getByRole('textbox', { name: 'Name' });
    expect(field).toHaveClass('field');
    expect(field).toHaveAttribute('data-size', '36');
    expect(field).toHaveAttribute('maxlength', '5');
  });

  it('puts the cursor in the field when its icon is pressed, and leaves a tool in it alone', async () => {
    const { container } = render(<Input icon={Search} aria-label="Search" end={<button type="button">Clear</button>} />);
    await userEvent.click(container.querySelector('svg')!);
    expect(screen.getByRole('textbox', { name: 'Search' })).toHaveFocus();
    await userEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(screen.getByRole('button', { name: 'Clear' })).toHaveFocus();
  });

  it('says when something is wrong, with and without an icon', () => {
    render(<><Input invalid aria-label="A" /><Input invalid icon={Search} aria-label="B" /><TextBox invalid aria-label="C" /><Input aria-label="D" /></>);
    for (const name of ['A', 'B', 'C']) expect(screen.getByRole('textbox', { name })).toBeInvalid();
    expect(screen.getByRole('textbox', { name: 'D' })).not.toHaveAttribute('aria-invalid');
    expect(screen.getByRole('textbox', { name: 'B' }).parentElement).toHaveAttribute('data-invalid');
  });
});
