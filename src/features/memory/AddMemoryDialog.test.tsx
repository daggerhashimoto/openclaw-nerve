import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { AddMemoryDialog } from './AddMemoryDialog';

it('keeps the memory and section on failure and retries the original entry', async () => {
  const user = userEvent.setup();
  const onOpenChange = vi.fn();
  const onAdd = vi.fn().mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce(true);
  render(<AddMemoryDialog open onAdd={onAdd} onOpenChange={onOpenChange} />);
  await user.type(screen.getByLabelText('Memory section'), 'Notes');
  await user.type(screen.getByLabelText('Memory text'), 'Keep this');
  await user.click(screen.getByRole('button', { name: 'Store memory' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not store');
  expect(screen.getByLabelText('Memory text')).toHaveValue('Keep this');
  expect(onOpenChange).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'Retry' }));
  expect(onAdd).toHaveBeenNthCalledWith(2, 'Keep this', 'Notes');
  expect(onOpenChange).toHaveBeenCalledWith(false);
});
