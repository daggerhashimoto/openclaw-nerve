import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ConfirmDialog } from './ConfirmDialog';

function renderDialog(props: Partial<React.ComponentProps<typeof ConfirmDialog>> = {}) {
  const handlers = { onConfirm: vi.fn(), onCancel: vi.fn(), onAlternate: vi.fn() };
  render(
    <ConfirmDialog
      open
      title="Unsaved changes"
      message="notes.md has unsaved changes."
      confirmLabel="Save"
      {...handlers}
      {...props}
    />,
  );
  return handlers;
}

describe('ConfirmDialog', () => {
  it('shows two buttons unless a third is given', () => {
    renderDialog();

    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(['Cancel', 'Save']);
  });

  it('puts the third button between Cancel and the confirm button, each with its own handler', () => {
    const handlers = renderDialog({ alternateLabel: 'Discard' });

    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(['Cancel', 'Discard', 'Save']);

    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(handlers.onAlternate).toHaveBeenCalledTimes(1);
    expect(handlers.onConfirm).not.toHaveBeenCalled();
    expect(handlers.onCancel).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(handlers.onConfirm).toHaveBeenCalledTimes(1);
  });

  it('disables every button while busy', () => {
    renderDialog({ alternateLabel: 'Discard', busy: true });

    for (const button of screen.getAllByRole('button')) expect(button).toBeDisabled();
  });
});
